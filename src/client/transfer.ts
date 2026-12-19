// Moving a directory into a sandbox and files back out, through any SandboxHandle (local or
// remote). A tar.gz travels in parts no larger than one request may be (MAX_BODY_BYTES), so a
// checkout or an artifact can be bigger than the 32 MiB Cloud Run takes per request.
//
//   parts written (/tmp/sbr-xfer/<id>/part-NNNN) → joined and checked (sha256) → extracted → parts removed
//
// The scratch directory is removed on every outcome, not just success.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { SandboxHandle } from "../core/api.js";
import { SandboxRouterError } from "../core/errors.js";
import { shellQuote } from "../core/sandbox.js";
import { MAX_BODY_BYTES } from "./remote.js";

export interface PushOptions {
  /** Directory in the box, created if missing. Relative paths are under $HOME. Default "work". */
  to?: string;
  /** Refuse a tree whose archive is larger than this. Default 512 MiB. */
  maxBytes?: number;
  /** Bytes per part. Default MAX_BODY_BYTES. */
  partBytes?: number;
}

export interface PullOptions {
  /** Directory in the box the paths are relative to. Default "work" (under $HOME). */
  from?: string;
  maxBytes?: number;
  partBytes?: number;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Runs a local program; resolves with its stdout, rejects with its stderr. */
function local(cmd: string, args: string[], opts: { cwd?: string; input?: Uint8Array } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => (err += b.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} ${args[0] ?? ""} exited ${code}: ${err.trim()}`))));
    child.stdin.end(opts.input);
  });
}

/** The files of `dir` to send: git's tracked and untracked-but-not-ignored files inside a repository, else everything. */
async function filesOf(dir: string): Promise<Buffer | undefined> {
  try {
    return await local("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: dir });
  } catch {
    return undefined; // not a git checkout: tar takes the whole directory
  }
}

/** A box path as a shell word: relative paths under $HOME, so `~`-less input means the same thing on every provider. */
const boxPath = (p: string) => (p.startsWith("/") ? shellQuote(p) : `"$HOME"/${shellQuote(p)}`);

async function must(sbx: SandboxHandle, command: string, what: string): Promise<string> {
  const r = await sbx.commands.run(command);
  if (r.exitCode !== 0) throw new SandboxRouterError("transient", `${what} failed in ${sbx.id} (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-500)}`, sbx.provider);
  return r.stdout;
}

const SHA_CMD = `if command -v sha256sum >/dev/null 2>&1; then sha256sum; elif command -v shasum >/dev/null 2>&1; then shasum -a 256; else echo unchecked; fi`;

/** Sends `dir` (a git checkout's files, or all of it) into the box at `opts.to`. Returns the archive's size. */
export async function pushDir(sbx: SandboxHandle, dir: string, opts: PushOptions = {}): Promise<{ bytes: number; parts: number }> {
  const list = await filesOf(dir);
  const archive = list ? await local("tar", ["-czf", "-", "--null", "-T", "-"], { cwd: dir, input: list }) : await local("tar", ["-czf", "-", "."], { cwd: dir });
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  if (archive.byteLength > max) throw new SandboxRouterError("invalid", `${dir} packs to ${archive.byteLength} bytes, over the ${max}-byte limit`);
  return pushArchive(sbx, archive, opts);
}

/**
 * Sends a tar.gz already in memory into the box and unpacks it at `opts.to` (in parts, sha256
 * checked, as pushDir). `stripComponents` drops leading directories (a GitHub archive's
 * `<repo>-<sha>/`). Returns the archive's size.
 */
export async function pushArchive(sbx: SandboxHandle, archive: Uint8Array, opts: PushOptions & { stripComponents?: number } = {}): Promise<{ bytes: number; parts: number }> {
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  if (archive.byteLength > max) throw new SandboxRouterError("invalid", `the archive is ${archive.byteLength} bytes, over the ${max}-byte limit`);
  const size = opts.partBytes ?? MAX_BODY_BYTES;
  const scratch = `/tmp/sbr-xfer/${randomBytes(6).toString("hex")}`;
  const parts = Math.max(1, Math.ceil(archive.byteLength / size));
  const strip = opts.stripComponents ? ` --strip-components=${Math.floor(opts.stripComponents)}` : "";
  try {
    for (let i = 0; i < parts; i++) {
      await sbx.files.write(`${scratch}/part-${String(i).padStart(4, "0")}`, archive.subarray(i * size, (i + 1) * size));
    }
    const dest = boxPath(opts.to ?? "work");
    const sum = sha256(archive);
    await must(
      sbx,
      `set -e; cd ${shellQuote(scratch)}; cat part-* > all.tgz; got=$(${SHA_CMD} < all.tgz | cut -d' ' -f1); ` +
        `if [ "$got" != unchecked ] && [ "$got" != ${sum} ]; then echo "archive arrived corrupt (sha256 $got)" >&2; exit 1; fi; ` +
        `mkdir -p ${dest}; tar -xzf all.tgz -C ${dest}${strip}`,
      "unpacking the upload",
    );
  } finally {
    await sbx.commands.run(`rm -rf ${shellQuote(scratch)}`).catch(() => undefined);
  }
  return { bytes: archive.byteLength, parts };
}

/**
 * Fetches `paths` (shell globs, relative to `opts.from`) out of the box into `outDir`, keeping
 * their relative paths. Returns the archive's size; a pattern that matches nothing is skipped.
 */
export async function pullPaths(sbx: SandboxHandle, paths: string[], outDir: string, opts: PullOptions = {}): Promise<{ bytes: number; parts: number }> {
  if (!paths.length) throw new SandboxRouterError("invalid", "name at least one path to pull");
  const size = opts.partBytes ?? MAX_BODY_BYTES;
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  const scratch = `/tmp/sbr-xfer/${randomBytes(6).toString("hex")}`;
  // Globs expand in the box's shell (the patterns are the caller's own); what matches nothing drops out.
  const patterns = paths.map((p) => p.replace(/[^A-Za-z0-9_.\-/*?[\]]/g, (c) => `\\${c}`)).join(" ");
  try {
    const listing = await must(
      sbx,
      `set -e; mkdir -p ${shellQuote(scratch)}; cd ${boxPath(opts.from ?? "work")} 2>/dev/null || { echo none; exit 0; }; ` +
        `set -- ; for p in ${patterns}; do [ -e "$p" ] && set -- "$@" "$p"; done; ` +
        `if [ $# -eq 0 ]; then echo none; exit 0; fi; ` +
        `tar -czf ${shellQuote(`${scratch}/all.tgz`)} -- "$@"; cd ${shellQuote(scratch)}; ` +
        `wc -c < all.tgz; ${SHA_CMD} < all.tgz | cut -d' ' -f1; split -b ${size} -a 4 all.tgz part-; ls part-*`,
      "packing the files to pull",
    );
    const lines = listing.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines[0] === "none") return { bytes: 0, parts: 0 };
    const [bytesLine, sum, ...names] = lines;
    const bytes = Number(bytesLine);
    if (!(bytes <= max)) throw new SandboxRouterError("invalid", `the files to pull pack to ${bytesLine} bytes, over the ${max}-byte limit`);
    const chunks: Uint8Array[] = [];
    for (const name of names) chunks.push(await sbx.files.readBytes(`${scratch}/${name}`));
    const archive = Buffer.concat(chunks);
    if (sum !== "unchecked" && sha256(archive) !== sum) throw new SandboxRouterError("transient", `the files pulled from ${sbx.id} arrived corrupt`, sbx.provider);
    await mkdir(outDir, { recursive: true });
    await local("tar", ["-xzf", "-", "-C", outDir], { input: archive });
    return { bytes: archive.byteLength, parts: names.length };
  } finally {
    await sbx.commands.run(`rm -rf ${shellQuote(scratch)}`).catch(() => undefined);
  }
}
