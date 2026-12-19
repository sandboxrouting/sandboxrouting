// Bring-up: what the router does to a box made from an environment after the provider made it and
// before anyone gets it. Through the same handle every caller uses, so no adapter grows a setup
// implementation. In order:
//
//   network lock set after create (confirmed) ─▶ $HOME ─▶ repos (archive fetched by the router and
//   pushed, or git clone in the box) ─▶ files ─▶ setup script (detached: setsid, log, exit file;
//   polled with short execs) ─▶ ready ─▶ the setup network narrowed to the runtime one (confirmed)
//
// A failure says whose fault it is (BringUpError.fault): the environment's (the script exited
// non-zero, ready never passed, a repository couldn't be fetched) or the infrastructure's (an exec
// failed, the box went away). The router acts on that (router.ts, create).

import { SandboxRouterError } from "../errors.js";
import { shellQuote } from "../sandbox.js";
import type { SandboxHandle } from "../api.js";
import type { ProviderInfo } from "../types.js";
import { pushArchive } from "../../client/transfer.js";
import { DEFAULT_READY_TIMEOUT_SEC, DEFAULT_SETUP_TIMEOUT_SEC, repoVia } from "./plan.js";
import { repoName } from "./schema.js";
import type { AppliedEnvironment, BringUpRecord, RepoSpec } from "./types.js";

/** What bring-up needs from the world, injectable for tests. */
export interface BringUpTransport {
  /** For repository archives. Default the global fetch. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** For durations and time limits (not the ledger's clock). Default Date.now. */
  now?: () => number;
  /** How often a detached setup is polled. Default 2000 ms. */
  pollMs?: number;
}

export type BringUpFault = "environment" | "infrastructure";

export class BringUpError extends Error {
  constructor(
    readonly fault: BringUpFault,
    message: string,
    /** The setup log's last 4 KiB (masked), when the setup ran. */
    readonly logTail?: string,
    readonly detail: { setupMs?: number; asRoot?: BringUpRecord["asRoot"] } = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "BringUpError";
  }
}

export interface BringUpOutcome {
  setupMs?: number;
  readyMs?: number;
  logTail?: string;
  asRoot?: BringUpRecord["asRoot"];
}

/**
 * The network steps of a bring-up (docs/environments-plan.md 6.6), each resolving once the
 * provider confirms the policy (router.ts makes them from `ProviderAdapter.setNetwork`).
 */
export interface BringUpNetwork {
  /** A provider that sets egress after create: locked before anything else runs in the box. */
  afterCreate?: () => Promise<void>;
  /** Right after the lock: the router's proxy's CA put in the box (`installProxyCa`). */
  bootstrap?: (sbx: SandboxHandle) => Promise<void>;
  /** A setup network wider than the runtime one: narrowed after setup and the ready check. */
  afterSetup?: () => Promise<void>;
}

export interface BringUpInput {
  sbx: SandboxHandle;
  /** The router id, for the scratch directory (/tmp/sbr-env/<id>). */
  id: string;
  info: ProviderInfo;
  applied: AppliedEnvironment;
  /** A repository's archive, fetched by the router (memoized per create). Throws BringUpError. */
  archive: (repo: RepoSpec) => Promise<Uint8Array>;
  /** Masks resolved secret values in text (the setup log). */
  mask: (text: string) => string;
  transport?: BringUpTransport;
  /**
   * The box started from a prepared artifact, which may hold an older checkout of these
   * repositories: each one's directory is emptied before it is fetched again.
   */
  replaceRepos?: boolean;
  network?: BringUpNetwork;
}

/** What each repository adds to a bring-up's time limit: a clone may take up to 600 s (one exec), an archive a fetch and a push. */
export const REPO_BRING_UP_SEC = 600;

/** How long a bring-up may take after the box is created: room for files, each repository, the setup and the readiness check. */
export function bringUpTimeoutSec(applied: AppliedEnvironment): number {
  const s = applied.setup;
  const setup = s?.script !== undefined ? (s.timeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC) : 0;
  const ready = s?.ready ? (s.ready.timeoutSec ?? DEFAULT_READY_TIMEOUT_SEC) : 0;
  return 300 + (applied.repos?.length ?? 0) * REPO_BRING_UP_SEC + setup + ready;
}

/** Whether an environment has anything to bring up. */
export function needsBringUp(applied: AppliedEnvironment | undefined): applied is AppliedEnvironment {
  if (!applied) return false;
  return Boolean(applied.repos?.length || (applied.files && Object.keys(applied.files).length) || applied.setup?.script !== undefined || applied.setup?.ready);
}

const LOG_TAIL_BYTES = 4096;
/** Consecutive failed polls (an exec that threw) before the box counts as broken. */
const POLL_FAILURES = 3;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

const tail = (s: string, n = 500) => (s.length > n ? `…${s.slice(-n)}` : s);

/** A failure of the box or the provider (not the environment's), unless it says the request is wrong. */
function asFault(err: unknown): BringUpError {
  if (err instanceof BringUpError) return err;
  const kind = err instanceof SandboxRouterError ? err.kind : "transient";
  const msg = err instanceof Error ? err.message : String(err);
  return new BringUpError(kind === "invalid" ? "environment" : "infrastructure", msg, undefined, {}, { cause: err });
}

/** Brings a box up. Resolves with its timings; throws a BringUpError saying whose fault a failure is. */
export async function bringUp(input: BringUpInput): Promise<BringUpOutcome> {
  try {
    return await steps(input);
  } catch (err) {
    throw asFault(err);
  }
}

async function steps(input: BringUpInput): Promise<BringUpOutcome> {
  const { sbx, info, applied } = input;
  const t = input.transport ?? {};
  const now = t.now ?? Date.now;
  const sleep = t.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const shortSec = Math.max(1, Math.min(30, info.maxExecSec ?? 30));
  // First: nothing runs in the box until a lock set after create is in force, and the proxy's CA
  // is trusted there (a box behind the router's proxy reaches nothing without it).
  await input.network?.afterCreate?.();
  await input.network?.bootstrap?.(sbx);

  const homeR = await sbx.commands.run(`printf '%s' "$HOME"`, { timeoutSec: shortSec });
  const home = homeR.stdout.trim();
  if (homeR.exitCode !== 0 || !home.startsWith("/")) throw new BringUpError("infrastructure", `couldn't read the box's $HOME (exit ${homeR.exitCode}): ${tail(homeR.stderr)}`);
  const abs = (p: string) => (p.startsWith("/") ? p : `${home}/${p}`);

  // Repositories, then files, then the setup script (whose default cwd is the first repository).
  for (const repo of applied.repos ?? []) {
    const dest = abs(repo.path ?? repoName(repo.url));
    if (input.replaceRepos) {
      const r = await sbx.commands.run(`rm -rf ${shellQuote(dest)}`, { timeoutSec: shortSec });
      if (r.exitCode !== 0) throw new BringUpError("infrastructure", `emptying ${dest} for a fresh ${repo.url} failed (exit ${r.exitCode}): ${tail(r.stderr.trim())}`);
    }
    if (repoVia(repo) === "archive") {
      await pushArchive(sbx, await input.archive(repo), { to: dest, stripComponents: 1 });
      continue;
    }
    const q = shellQuote(dest);
    const depth = repo.depth ?? 1;
    const d = depth > 0 ? ` --depth ${depth}` : "";
    const url = shellQuote(repo.url);
    const cmd = repo.ref
      ? `set -e; mkdir -p ${q}; cd ${q}; git init -q; git remote add origin ${url}; git fetch -q${d} origin ${shellQuote(repo.ref)}; git checkout -q FETCH_HEAD`
      : `git clone -q${d} ${url} ${q}`;
    const r = await sbx.commands.run(cmd, { timeoutSec: Math.max(1, Math.min(600, info.maxExecSec ?? 600)) });
    if (r.exitCode !== 0) throw new BringUpError("environment", `cloning ${repo.url}${repo.ref ? `@${repo.ref}` : ""} failed (exit ${r.exitCode}): ${tail((r.stderr || r.stdout).trim())}`);
  }

  const chmods: string[] = [];
  for (const [to, f] of Object.entries(applied.files ?? {})) {
    if (!("content" in f)) throw new BringUpError("environment", `files[${JSON.stringify(to)}]: a path that was never read in (load the environment first)`);
    const path = abs(to);
    await sbx.files.write(path, f.encoding === "base64" ? Buffer.from(f.content, "base64") : new TextEncoder().encode(f.content));
    if (f.mode !== undefined) chmods.push(`chmod ${f.mode.toString(8)} ${shellQuote(path)}`);
  }
  if (chmods.length) {
    const r = await sbx.commands.run(chmods.join(" && "), { timeoutSec: shortSec });
    if (r.exitCode !== 0) throw new BringUpError("environment", `setting file modes failed: ${tail(r.stderr.trim())}`);
  }

  const out: BringUpOutcome = {};
  const setup = applied.setup;
  const firstRepo = applied.repos?.[0];
  const cwd = setup?.cwd ? abs(setup.cwd) : firstRepo ? abs(firstRepo.path ?? repoName(firstRepo.url)) : home;

  if (setup?.script !== undefined) {
    const dir = `/tmp/sbr-env/${input.id}`;
    const qd = shellQuote(dir);
    const timeoutSec = setup.timeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC;
    let sudo = "";
    if (setup.asRoot !== false) {
      const who = await sbx.commands.run(`if [ "$(id -u 2>/dev/null)" = 0 ]; then echo root; elif sudo -n true >/dev/null 2>&1; then echo sudo; else echo user; fi`, { timeoutSec: shortSec });
      const w = who.stdout.trim();
      out.asRoot = w === "root" ? "root" : w === "sudo" ? "sudo" : "user";
      // Through sudo, the box's variables go along explicitly: sudo resets the environment, and
      // -E is refused or ignored by many policies (sudo-rs ignores it). The shell that runs setup
      // as root reads back `export -p` from the one that started it (the same sh, so the same
      // quoting), passed as an argument: nothing is written to disk.
      if (w === "sudo") sudo = `sudo -n sh -c 'eval "$1"; shift; exec "$@"' sbr-setup "$(export -p)" `;
    }
    await sbx.files.write(`${dir}/setup.sh`, new TextEncoder().encode(setup.script));
    const run = [
      "#!/bin/sh",
      "# sandboxrouting: runs an environment's setup script; its output goes to setup.log, its exit code to setup.exit.",
      `d=${qd}`,
      `echo $$ > "$d/setup.pid"`,
      `if cd ${shellQuote(cwd)} 2>>"$d/setup.log"; then`,
      `  if command -v bash >/dev/null 2>&1; then ${sudo}bash -euo pipefail "$d/setup.sh"; else ${sudo}sh -eu "$d/setup.sh"; fi >>"$d/setup.log" 2>&1`,
      "  code=$?",
      "else",
      "  code=97",
      "fi",
      `echo "$code" > "$d/setup.exit.tmp" && mv "$d/setup.exit.tmp" "$d/setup.exit"`,
      "",
    ].join("\n");
    await sbx.files.write(`${dir}/run.sh`, new TextEncoder().encode(run));
    const started = now();
    const readTail = async () => {
      const r = await sbx.commands.run(`tail -c ${LOG_TAIL_BYTES} ${qd}/setup.log 2>/dev/null || true`, { timeoutSec: shortSec }).catch(() => undefined);
      return r ? input.mask(r.stdout) : undefined;
    };
    const exitCode = async (): Promise<number | undefined> => {
      const r = await sbx.commands.run(`cat ${qd}/setup.exit 2>/dev/null || true`, { timeoutSec: shortSec });
      const s = r.stdout.trim();
      return /^\d+$/.test(s) ? Number(s) : undefined;
    };

    let code: number | undefined;
    if (info.detached === false) {
      // The provider ends what an exec leaves behind: run it in the foreground (routing already
      // skipped this provider when the script may outlast one command).
      await sbx.commands.run(`rm -f ${qd}/setup.exit; sh ${qd}/run.sh`, { timeoutSec });
      code = await exitCode();
    } else {
      const start = await sbx.commands.run(
        `rm -f ${qd}/setup.exit ${qd}/setup.log; if command -v setsid >/dev/null 2>&1; then setsid sh ${qd}/run.sh </dev/null >/dev/null 2>&1 & else nohup sh ${qd}/run.sh </dev/null >/dev/null 2>&1 & fi; echo started`,
        { timeoutSec: shortSec },
      );
      if (start.exitCode !== 0 || !start.stdout.includes("started")) throw new BringUpError("infrastructure", `starting the setup failed (exit ${start.exitCode}): ${tail(start.stderr.trim())}`);
      const deadline = started + timeoutSec * 1000;
      let failures = 0;
      for (;;) {
        await sleep(Math.min(t.pollMs ?? 2000, Math.max(0, deadline - now())));
        try {
          code = await exitCode();
          failures = 0;
        } catch (err) {
          if (++failures >= POLL_FAILURES) throw err;
        }
        if (code !== undefined || now() >= deadline) break;
      }
    }
    out.setupMs = Math.max(0, now() - started);
    const logTail = await readTail();
    if (logTail !== undefined) out.logTail = logTail;
    if (code === undefined) {
      await sbx.commands.run(`kill -TERM -"$(cat ${qd}/setup.pid)" 2>/dev/null || true`, { timeoutSec: shortSec }).catch(() => undefined);
      throw new BringUpError("environment", `setup didn't finish in ${timeoutSec}s`, out.logTail, { setupMs: out.setupMs, ...(out.asRoot ? { asRoot: out.asRoot } : {}) });
    }
    if (code !== 0) {
      const why = code === 97 ? `its working directory ${cwd} doesn't exist` : `exited ${code}`;
      throw new BringUpError("environment", `setup ${why}`, out.logTail, { setupMs: out.setupMs, ...(out.asRoot ? { asRoot: out.asRoot } : {}) });
    }
  }

  const ready = setup?.ready;
  if (ready) {
    const started = now();
    const timeoutSec = ready.timeoutSec ?? DEFAULT_READY_TIMEOUT_SEC;
    const deadline = started + timeoutSec * 1000;
    const interval = (ready.intervalSec ?? 2) * 1000;
    let last = "";
    let failures = 0;
    for (;;) {
      try {
        const r = await sbx.commands.run(`cd ${shellQuote(cwd)} && ${ready.command}`, { timeoutSec: Math.max(1, Math.min(shortSec, Math.ceil(timeoutSec))) });
        failures = 0;
        if (r.exitCode === 0) break;
        last = `exit ${r.exitCode}: ${(r.stderr || r.stdout).trim()}`;
      } catch (err) {
        if (++failures >= POLL_FAILURES) throw err;
      }
      if (now() >= deadline) {
        throw new BringUpError("environment", `ready check didn't pass in ${timeoutSec}s${last ? ` (last: ${tail(input.mask(last))})` : ""}`, out.logTail, {
          ...(out.setupMs === undefined ? {} : { setupMs: out.setupMs }),
          ...(out.asRoot ? { asRoot: out.asRoot } : {}),
        });
      }
      await sleep(Math.min(interval, Math.max(0, deadline - now())));
    }
    out.readyMs = Math.max(0, now() - started);
  }
  // Last: the box is handed over with the runtime network, never the setup one.
  await input.network?.afterSetup?.();
  return out;
}

/** Where the router's proxy's CA goes in a box, alone and appended to the system's bundle. */
export const PROXY_CA_FILE = "/tmp/sbr-ca.crt";
export const PROXY_CA_BUNDLE = "/tmp/sbr-ca-bundle.pem";

/**
 * The variables that send a box's clients through the router's proxy and make them trust its CA
 * (docs/brokered-secrets-plan.md 3.5). `proxyUrl` carries the grant as its password.
 */
export function proxyVariables(proxyUrl: string): Record<string, string> {
  const noProxy = "localhost,127.0.0.1,::1";
  return {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Node 24 and later honour the proxy variables only with this.
    NODE_USE_ENV_PROXY: "1",
    SSL_CERT_FILE: PROXY_CA_BUNDLE,
    REQUESTS_CA_BUNDLE: PROXY_CA_BUNDLE,
    CURL_CA_BUNDLE: PROXY_CA_BUNDLE,
    GIT_SSL_CAINFO: PROXY_CA_BUNDLE,
    PIP_CERT: PROXY_CA_BUNDLE,
    AWS_CA_BUNDLE: PROXY_CA_BUNDLE,
    DENO_CERT: PROXY_CA_BUNDLE,
    // Added to Node's own roots, so the CA alone.
    NODE_EXTRA_CA_CERTS: PROXY_CA_FILE,
  };
}

/**
 * Puts the router's proxy's CA certificate in a box: the file, a bundle of the system's roots plus
 * it (what the variables above name), and, as root (or through `sudo -n`), the system store
 * (`update-ca-certificates` on Debian, Ubuntu and Alpine, `update-ca-trust` on the RHEL family).
 * Only the certificate: the CA's key stays in the broker. Throws (the infrastructure's fault) when
 * the bundle can't be written; the system store is best effort.
 */
export async function installProxyCa(sbx: SandboxHandle, ca: string, timeoutSec = 30): Promise<"system" | "bundle"> {
  await sbx.files.write(PROXY_CA_FILE, new TextEncoder().encode(ca));
  const script = [
    `ca=${PROXY_CA_FILE}; bundle=${PROXY_CA_BUNDLE}; sys=""`,
    `run() { if [ "$(id -u 2>/dev/null)" = 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo -n "$@"; else return 126; fi; }`,
    `store=bundle`,
    `if command -v update-ca-certificates >/dev/null 2>&1; then run sh -c "mkdir -p /usr/local/share/ca-certificates && cp $ca /usr/local/share/ca-certificates/sandboxrouting.crt && update-ca-certificates >/dev/null 2>&1" && store=system;`,
    `elif command -v update-ca-trust >/dev/null 2>&1; then run sh -c "cp $ca /etc/pki/ca-trust/source/anchors/sandboxrouting.crt && update-ca-trust extract" && store=system; fi`,
    `for f in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/ca-bundle.pem /etc/ssl/cert.pem; do if [ -s "$f" ]; then sys=$f; break; fi; done`,
    `{ if [ -n "$sys" ]; then cat "$sys"; echo; fi; cat "$ca"; } > "$bundle.tmp" && mv "$bundle.tmp" "$bundle" && chmod 644 "$bundle" "$ca" && echo "ca:$store"`,
  ].join("\n");
  const r = await sbx.commands.run(script, { timeoutSec });
  const m = /ca:(system|bundle)/.exec(r.stdout);
  if (r.exitCode !== 0 || !m) throw new BringUpError("infrastructure", `putting the router's proxy CA in the box failed (exit ${r.exitCode}): ${tail((r.stderr || r.stdout).trim())}`);
  return m[1] as "system" | "bundle";
}

/**
 * Fetches a GitHub repository's archive (tar.gz). Public: codeload. With a token: the API's
 * tarball endpoint, which takes a bearer token and answers with a short-lived codeload URL. The
 * token stays in the router; the box gets only the archive.
 */
export async function fetchRepoArchive(repo: RepoSpec, token: string | undefined, fetchFn: typeof fetch = fetch): Promise<Uint8Array> {
  const u = new URL(repo.url);
  const [owner, nameRaw] = u.pathname.split("/").filter(Boolean);
  const name = (nameRaw ?? "").replace(/\.git$/, "");
  const ref = repo.ref;
  const url = token
    ? `https://api.github.com/repos/${owner}/${name}/tarball${ref ? `/${ref}` : ""}`
    : `https://codeload.github.com/${owner}/${name}/tar.gz/${ref ?? "HEAD"}`;
  const headers: Record<string, string> = { "user-agent": "sandboxrouting" };
  if (token) {
    headers["authorization"] = `Bearer ${token}`;
    headers["accept"] = "application/vnd.github+json";
  }
  const what = `${repo.url}${ref ? `@${ref}` : ""}`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers, redirect: "follow" });
  } catch (err) {
    throw new BringUpError("environment", `fetching ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const hint = res.status === 404 && !token ? " (a private repository needs auth.secret)" : "";
    throw new BringUpError("environment", `fetching ${what}: HTTP ${res.status}${hint}`);
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_ARCHIVE_BYTES) throw new BringUpError("environment", `${what} is ${length} bytes, over the ${MAX_ARCHIVE_BYTES}-byte limit`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new BringUpError("environment", `${what} is ${bytes.byteLength} bytes, over the ${MAX_ARCHIVE_BYTES}-byte limit`);
  return bytes;
}
