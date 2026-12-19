// Importing a definition a repository commits (`.sandboxrouting/environment.json`), on purpose and
// only as a draft (docs/environments-plan.md, section 11): nothing from a repository runs or is
// usable by itself. A person runs `sbr environment create <name> --from repo:<path-or-url>`, sees
// what the draft would allow, reviews it and promotes it.
//
// From a local checkout, or from a GitHub repository through the same archive fetch bring-up uses
// (codeload.github.com). The definition's own paths (`setup.script: {file}`, `files: {path}`) are
// read relative to `.sandboxrouting/` and may not leave the repository.

import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxRouterError } from "../errors.js";
import { fetchRepoArchive } from "./bringup.js";
import { isGitHub } from "./plan.js";
import { loadEnvironment } from "./store.js";
import type { EnvironmentSpec } from "./types.js";

/** Where a repository keeps its definition. */
export const REPO_DEFINITION = ".sandboxrouting/environment.json";

const invalid = (msg: string) => new SandboxRouterError("invalid", msg);

function untar(archive: Uint8Array, into: string): Promise<void> {
  return new Promise((ok, fail) => {
    // Only the definition's directory: the rest of the repository isn't needed, or trusted.
    const p = spawn("tar", ["-xzf", "-", "-C", into, "--no-same-owner", "--no-same-permissions", "--wildcards", "*/.sandboxrouting/*"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(invalid(`unpacking the repository's archive failed: ${err.trim().slice(0, 300) || `tar exited ${code}`}`))));
    p.stdin.end(Buffer.from(archive));
  });
}

/**
 * The definition a repository commits, in the stored form, named `name`. `source` is what follows
 * `repo:`: a local checkout's path, or `https://github.com/<owner>/<repo>[#<ref>]`.
 */
export async function importFromRepo(source: string, o: { name: string; fetch?: typeof fetch }): Promise<{ spec: EnvironmentSpec; where: string }> {
  if (!source) throw invalid("repo: needs a checkout's path or a GitHub URL, e.g. repo:. or repo:https://github.com/acme/app#main");
  let root: string;
  let temp: string | undefined;
  let where: string;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
      const [url, ref] = source.split("#", 2) as [string, string | undefined];
      if (!isGitHub(url)) throw invalid(`repo:${source}: only GitHub repositories can be imported by URL (https://github.com/<owner>/<repo>); for another host, import from a checkout`);
      temp = await mkdtemp(join(tmpdir(), "sbr-env-import-"));
      const archive = await fetchRepoArchive({ url, ...(ref ? { ref } : {}) }, undefined, o.fetch ?? fetch).catch((err: Error) => {
        throw invalid(err.message);
      });
      await untar(archive, temp).catch((err: Error) => {
        throw invalid(/Not found in archive/i.test(err.message) ? `${url}${ref ? `#${ref}` : ""} has no ${REPO_DEFINITION}` : err.message);
      });
      // An archive holds one top directory, `<owner>-<repo>-<sha>`.
      const tops = await readdir(temp);
      if (tops.length !== 1) throw invalid(`${url}: unexpected archive layout`);
      root = join(temp, tops[0]!);
      where = `${url}${ref ? `#${ref}` : ""}:${REPO_DEFINITION}`;
    } else {
      root = source;
      where = join(source, REPO_DEFINITION);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(root, REPO_DEFINITION), "utf8"));
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      throw invalid(e.code === "ENOENT" ? `${where}: not found (a repository commits its definition there)` : `${where}: ${e.message}`);
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as { name?: unknown }).name === undefined) raw = { ...raw, name: o.name };
    const spec = await loadEnvironment(raw, { name: o.name, baseDir: join(root, ".sandboxrouting"), where, root });
    return { spec, where };
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}
