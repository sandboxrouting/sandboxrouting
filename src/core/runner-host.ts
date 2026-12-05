// The runner-host audit: can this provider host a pipeline job's runner? One sandbox, five steps
// (image, detached, reach, files, life), each reported on its own, so a provider that fails one still
// says how it did on the others. `sbr check --runner-host` prints it; docs/runner-hosts.md says why
// each step matters and holds the results.

import { NoProviderAvailableError, classify } from "./errors.js";
import type { Sandbox } from "./sandbox.js";
import { shellQuote } from "./sandbox.js";
import type { SandboxRouter } from "./router.js";
import type { ExecResult } from "./types.js";

export const RUNNER_HOST_STEPS = ["image", "detached", "reach", "files", "life"] as const;
export type RunnerHostStepName = (typeof RUNNER_HOST_STEPS)[number];

export interface RunnerHostStep {
  /** `not run`: the sandbox was never made, so the step had nothing to run on. */
  status: "ok" | "fail" | "skip" | "not run";
  /** What the step saw, in a few words (the distribution, the fetch tool, the granted lifetime). */
  detail?: string;
  /** Why it failed, with the provider's own words where there are some. */
  error?: string;
}

export interface RunnerHostResult {
  provider: string;
  /** `ok`: every step passed. `skip`: nothing was created (the provider can't run an image). */
  outcome: "ok" | "fail" | "skip";
  isolation?: string;
  steps: Record<RunnerHostStepName, RunnerHostStep>;
  /** Seconds from asking for the sandbox to the first exec's answer. */
  createSeconds?: number;
  /** What the sandbox's record says it was given: `expiresAt` minus `createdAt`. */
  grantedTimeoutSec?: number;
  /** For `fail`: the first failed step's error, prefixed with its name. For `skip`: why. */
  error?: string;
}

export interface RunnerHostOptions {
  /** Default `debian:stable-slim`. */
  image?: string;
  /** URLs to fetch from inside the sandbox; each must answer 2xx or 3xx. Default `https://example.com`. */
  reach?: string[];
  /** Seconds with no exec open between the second and third looks at the detached process. Default 90. */
  holdSec?: number;
  /**
   * The os-release `ID` the image must report. Default: the image's name when it is a distribution's
   * own image (`debian`, `ubuntu`, `alpine`, ...); for any other image the step only reports what it saw.
   */
  expectOs?: string;
}

/** The lifetime a job needs: the hub's 6-hour default job limit plus 15 minutes. */
export const RUNNER_HOST_LIFE_SEC = 22_500;
export const RUNNER_HOST_DEFAULT_IMAGE = "debian:stable-slim";
export const RUNNER_HOST_DEFAULT_REACH = ["https://example.com"];
export const RUNNER_HOST_DEFAULT_HOLD_SEC = 90;
/** The 40 bytes the files step writes. */
const PROBE = "sbr runner-host audit: files step probe\n";
const EXEC_SEC = 60;

/** Image names that are a distribution's own image, and the os-release ID each reports. */
const DISTROS: Record<string, string> = {
  alpine: "alpine",
  debian: "debian",
  ubuntu: "ubuntu",
  fedora: "fedora",
  centos: "centos",
  rockylinux: "rocky",
  almalinux: "almalinux",
  amazonlinux: "amzn",
  archlinux: "arch",
  oraclelinux: "ol",
  opensuse: "opensuse-leap",
  "opensuse/leap": "opensuse-leap",
  "opensuse/tumbleweed": "opensuse-tumbleweed",
  wolfi: "wolfi",
  "chainguard/wolfi-base": "wolfi",
};

/** `docker.io/library/debian:stable-slim@sha256:…` → `debian`; `ghcr.io/acme/runner:1` → `acme/runner`. */
export function imageName(image: string): string {
  let name = image.split("@")[0]!;
  const lastSlash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  if (colon > lastSlash) name = name.slice(0, colon);
  const parts = name.split("/");
  // A first part with a dot or a port, or `localhost`, is a registry.
  if (parts.length > 1 && (/[.:]/.test(parts[0]!) || parts[0] === "localhost")) parts.shift();
  if (parts[0] === "library") parts.shift();
  return parts.join("/");
}

/** The os-release ID an image must report, when its name says. */
export function expectedOs(image: string): string | undefined {
  return DISTROS[imageName(image)];
}

/** os-release's `KEY=value` lines, unquoted. */
function osRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

const words = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n").slice(0, 3).join(" | ");
const said = (r: ExecResult) => `exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().slice(-300)}` : r.stdout.trim() ? `: ${r.stdout.trim().slice(-300)}` : ""}`;

/** Starts `sleep 600` in a session of its own, all three streams closed, and prints its process id. */
export function detachCommand(dir: string): string {
  const d = shellQuote(dir);
  return [
    `command -v setsid >/dev/null 2>&1 || { echo "setsid is not in this image" >&2; exit 3; }`,
    `mkdir -p ${d} || exit 3`,
    `setsid sh -c 'echo $$ > "$1/pid"; exec sleep 600' sh ${d} </dev/null >/dev/null 2>&1 &`,
    `i=0; while [ ! -s ${d}/pid ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done`,
    `[ -s ${d}/pid ] || { echo "the detached process wrote no process id in 5 seconds" >&2; exit 3; }`,
    `cat ${d}/pid`,
  ].join("\n");
}

/** Fetches a URL with curl, else wget; prints `sbr-reach <curl|wget|none> <status>`. */
export function reachCommand(url: string): string {
  const u = shellQuote(url);
  return [
    `if command -v curl >/dev/null 2>&1; then`,
    `  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 ${u}); rc=$?; echo "sbr-reach curl $code"; exit $rc`,
    `elif command -v wget >/dev/null 2>&1; then`,
    // wget follows redirects; -S prints each response's status line, the last is the final one.
    `  out=$(wget -S -O /dev/null -T 30 ${u} 2>&1); rc=$?`,
    `  code=$(printf '%s\\n' "$out" | sed -n 's/^ *HTTP\\/[0-9.]* \\([0-9][0-9][0-9]\\).*/\\1/p' | tail -n 1)`,
    `  echo "sbr-reach wget \${code:-000}"; [ $rc -eq 0 ] || printf '%s\\n' "$out" | tail -n 3 >&2; exit $rc`,
    `else`,
    `  echo "sbr-reach none 000"; exit 4`,
    `fi`,
  ].join("\n");
}

const pending = (): Record<RunnerHostStepName, RunnerHostStep> => ({
  image: { status: "not run" },
  detached: { status: "not run" },
  reach: { status: "not run" },
  files: { status: "not run" },
  life: { status: "not run" },
});

/**
 * Runs the audit on one provider. Never throws for the provider's sake: every failure is in the result.
 * The sandbox is killed in every outcome.
 */
export async function auditRunnerHost(router: SandboxRouter, provider: string, opts: RunnerHostOptions = {}): Promise<RunnerHostResult> {
  const adapter = router.adapter(provider);
  const isolation = router.config.providers[provider]?.isolation ?? adapter.info.isolation;
  const result: RunnerHostResult = { provider, outcome: "fail", ...(isolation ? { isolation } : {}), steps: pending() };
  const steps = result.steps;

  if (!adapter.info.capabilities.includes("customImage")) {
    for (const s of RUNNER_HOST_STEPS) steps[s] = { status: "skip" };
    return { ...result, outcome: "skip", error: "cannot run a custom image (no customImage capability)" };
  }

  const image = opts.image ?? RUNNER_HOST_DEFAULT_IMAGE;
  const reach = opts.reach?.length ? opts.reach : RUNNER_HOST_DEFAULT_REACH;
  const holdSec = opts.holdSec ?? RUNNER_HOST_DEFAULT_HOLD_SEC;
  const dir = `/tmp/sbr-runner-host-${Math.random().toString(36).slice(2, 10)}`;
  const started = Date.now();

  let sbx: Sandbox | undefined;
  let asked = RUNNER_HOST_LIFE_SEC;
  try {
    try {
      // Ask for a job's whole lifetime; where the adapter's own maximum is lower, ask for that and
      // report it in `life` rather than leaving the other steps unmeasured.
      const cap = Math.min(adapter.info.maxTimeoutSec ?? Infinity, RUNNER_HOST_LIFE_SEC);
      asked = cap;
      try {
        sbx = await router.create({ providers: [provider], image, timeoutSec: asked });
      } catch (err) {
        // A free tier's lifetime cap keeps a long box off the free lane: try once at that cap.
        const freeCap = adapter.info.freeTier.maxLifetimeSec;
        if (!(err instanceof NoProviderAvailableError) || freeCap === undefined || freeCap >= asked) throw err;
        asked = freeCap;
        sbx = await router.create({ providers: [provider], image, timeoutSec: asked });
      }
    } catch (err) {
      const e = err instanceof NoProviderAvailableError ? err : classify(err, provider);
      steps.image = { status: "fail", error: `create: ${words(e)}` };
      result.error = `image: create: ${words(e)}`;
      return result;
    }
    const box = sbx;

    await step(steps, "image", async () => {
      const r = await box.commands.run("cat /etc/os-release", { timeoutSec: EXEC_SEC });
      result.createSeconds = Math.round((Date.now() - started) / 100) / 10;
      if (r.exitCode !== 0) throw new Error(`cat /etc/os-release gave ${said(r)}`);
      const os = osRelease(r.stdout);
      const seen = os["PRETTY_NAME"] ?? os["NAME"] ?? os["ID"] ?? "no name in /etc/os-release";
      const want = opts.expectOs ?? expectedOs(image);
      if (!want) return `${seen} (${image} is not a distribution's own image, so not compared)`;
      const ids = [os["ID"], ...(os["ID_LIKE"] ?? "").split(/\s+/)].filter(Boolean);
      if (!ids.includes(want)) throw new Error(`asked for ${image}, the sandbox runs ${seen} (ID ${os["ID"] ?? "unknown"}, not ${want})`);
      return seen;
    });

    await step(steps, "detached", async () => {
      const start = await box.commands.run(detachCommand(dir), { timeoutSec: EXEC_SEC });
      const pid = start.stdout.trim().split("\n").pop()?.trim() ?? "";
      if (start.exitCode !== 0 || !/^\d+$/.test(pid)) throw new Error(`starting it gave ${said(start)}`);
      const alive = async (when: string) => {
        const r = await box.commands.run(`kill -0 ${pid}`, { timeoutSec: EXEC_SEC });
        if (r.exitCode !== 0) throw new Error(`process ${pid} was gone ${when}: this provider ends what a command leaves running (${said(r)})`);
      };
      await alive("at the next exec");
      if (holdSec > 0) await new Promise((r) => setTimeout(r, holdSec * 1000));
      await alive(`after ${holdSec} s with no exec open`);
      return `process ${pid} lived ${holdSec} s with no exec open`;
    });

    await step(steps, "reach", async () => {
      const seen: string[] = [];
      const failed: string[] = [];
      for (const url of reach) {
        const r = await box.commands.run(reachCommand(url), { timeoutSec: EXEC_SEC });
        const m = /sbr-reach (\S+) (\d+)/.exec(r.stdout);
        const tool = m?.[1] ?? "unknown";
        const code = Number(m?.[2] ?? 0);
        if (tool === "none") throw new Error("the image has neither curl nor wget");
        if (r.exitCode === 0 && code >= 200 && code < 400) seen.push(`${url} ${code} (${tool})`);
        else failed.push(`${url}: ${tool} got ${code || "no answer"}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}` : ""}`);
      }
      if (failed.length) throw new Error(failed.join("; "));
      return seen.join(", ");
    });

    await step(steps, "files", async () => {
      const path = `${dir}/new/runner-secret`;
      await box.files.write(path, PROBE);
      const r = await box.commands.run(`id -un 2>/dev/null || id -u; cat ${shellQuote(path)}`, { timeoutSec: EXEC_SEC });
      const [user, ...rest] = r.stdout.split("\n");
      if (r.exitCode !== 0) throw new Error(`the exec's user (${user?.trim() || "unknown"}) couldn't read ${path}: ${said(r)}`);
      if (rest.join("\n") !== PROBE) throw new Error(`${path} read back ${JSON.stringify(rest.join("\n").slice(0, 80))}, not the 40 bytes written`);
      return `40 bytes under a new folder, read by ${user?.trim() || "the exec's user"}`;
    });

    await step(steps, "life", async () => {
      const view = await box.info();
      if (!view?.expiresAt) throw new Error("the sandbox's record has no expiresAt");
      const granted = Math.floor((Date.parse(view.expiresAt) - Date.parse(view.createdAt)) / 1000);
      result.grantedTimeoutSec = granted;
      if (granted < RUNNER_HOST_LIFE_SEC) {
        const why = asked < RUNNER_HOST_LIFE_SEC ? ` (the provider's maximum is ${asked} s)` : "";
        throw new Error(`granted ${granted} s of the ${RUNNER_HOST_LIFE_SEC} s a job needs${why}`);
      }
      return `granted ${granted} s`;
    });
  } finally {
    await sbx?.kill().catch(() => undefined);
  }

  const failed = RUNNER_HOST_STEPS.filter((s) => steps[s].status === "fail");
  if (!failed.length) return { ...result, outcome: "ok" };
  return { ...result, error: failed.map((s) => `${s}: ${steps[s].error}`).join("; ") };
}

/** Runs one step; a throw is that step's failure, and the next step still runs. */
async function step(steps: Record<RunnerHostStepName, RunnerHostStep>, name: RunnerHostStepName, fn: () => Promise<string>): Promise<void> {
  try {
    steps[name] = { status: "ok", detail: await fn() };
  } catch (err) {
    steps[name] = { status: "fail", error: words(err) };
  }
}

/** One line per provider, as `sbr check --runner-host` prints it. */
export function runnerHostLine(r: RunnerHostResult): string {
  const head = `${r.provider.padEnd(14)} ${(r.isolation ?? "unknown").padEnd(9)} ${r.createSeconds === undefined ? "    -" : `${r.createSeconds.toFixed(1)}s`.padStart(5)}`;
  if (r.outcome === "skip") return `skip  ${head}  ${r.error}`;
  if (r.outcome === "ok") return `ok    ${head}  image, detached, reach, files, life (${r.grantedTimeoutSec} s)`;
  return `FAIL  ${head}  ${r.error}`;
}
