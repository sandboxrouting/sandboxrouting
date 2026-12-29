// ChronoVM: KVM virtual machines behind its edge API (https://chronovm.com). Free Starter is $0
// with $5 of credit and no card and 2 concurrent 4-vCPU VMs; Builder $29/mo and Pro $149/mo carry
// $30 and $150 of credit, and compute past the credit is $0.015/h for a 4 vCPU / 8 GiB box. A VM
// that idles sleeps for $0/h and the next call wakes it, so a paused box costs nothing to keep.
// A VM's size is a template plus vcpus/mem_mib (1..8 vCPU, 256..16384 MiB), `smp-4vcpu` unless
// the request or config says otherwise. Its clock has no TTL: the router deletes a box that
// outlives its deadline, as it does for every provider that doesn't enforce one.
//
// Spoken over HTTP, no SDK: the calls the official adapter (npm `@computesdk/chronovm`, MIT)
// makes to the edge API, with `Authorization: Bearer <CHRONOVM_API_KEY>`:
//   POST   /edge/v1/sandboxes                  { template, vcpus, mem_mib }
//   POST   /edge/v1/sandboxes/:id/exec         { cmd, timeout_secs } → { daemon: { exit_code, clean_stdout } }
//   PUT    /edge/v1/sandboxes/:id/files?path=… (body: the bytes)
//   GET    /edge/v1/sandboxes/:id/files?path=… (body: the bytes)
//   GET    /edge/v1/sandboxes                  the account's VMs, for the sweep's reconciliation
//   POST   /edge/v1/sandboxes/:id/{sleep,wake,stop}
//   POST   /edge/v1/sandboxes/:id/checkpoint   { ckpt_id } → { daemon: { ckpt_id } }
// CHRONOVM_BASE_URL overrides the base URL, as the SDK honours it. Commands run through
// `sh -c`, cut off at 600 s, ChronoVM's own per-command cap.
//
// Not run against the live service: written from ChronoVM's API reference and the requests its
// official adapter sends.

import { defineProvider, http, httpJson, HttpError } from "./util.js";
import { inline, pollMs, sbrName, shq, sleep } from "./rest-helpers.js";
import type { ProviderContext } from "../core/types.js";

/** ChronoVM's size ranges: 1..8 vCPU and 256..16384 MiB, as the official adapter clamps them. */
const MIN_VCPUS = 1;
const MAX_VCPUS = 8;
const MIN_MEM_MIB = 256;
const MAX_MEM_MIB = 16384;
/** The template a VM is started from when neither the request nor the config names one. */
const DEFAULT_TEMPLATE = "smp-4vcpu";
/** The longest one exec call may run: ChronoVM caps `timeout_secs` at 600. */
const MAX_EXEC_SEC = 600;
const FILE_MS = 600_000;
/** How long a VM may take to come up before the create gives up on it. */
const BOOT_WAIT_SEC = 120;
/** How long a checkpoint of a live VM may take. */
const CHECKPOINT_MS = 300_000;

const base = (ctx: ProviderContext) => String(ctx.env["CHRONOVM_BASE_URL"] ?? "https://chronovm.com").replace(/\/+$/, "");
const auth = (ctx: ProviderContext) => ({ authorization: `Bearer ${ctx.env["CHRONOVM_API_KEY"] ?? ""}` });
const box = (ctx: ProviderContext, id: string, path = "") => `${base(ctx)}/edge/v1/sandboxes/${encodeURIComponent(id)}${path}`;

/** A VM the list call reports as ours to keep: running, asleep (wakeable), or still booting. */
const LIVE = new Set(["running", "sleeping", "starting"]);

interface DaemonResult {
  exit_code?: number;
  ok?: boolean;
  clean_stdout?: string;
  stdout?: string;
  ckpt_id?: string;
}

interface Listed {
  sandbox_id?: string;
  vm_name?: string;
  status?: string;
}

/** The template and size a create asks for: the request's, else config's, else the defaults. */
function shape(spec: { nativeTemplate?: string; image?: string; cpu?: number; memoryMiB?: number }, ctx: ProviderContext) {
  const template = spec.nativeTemplate || spec.image || String(ctx.options["template"] ?? "") || DEFAULT_TEMPLATE;
  const vcpus = Math.max(MIN_VCPUS, Math.min(MAX_VCPUS, Math.ceil(spec.cpu || Number(ctx.options["vcpus"] ?? 4))));
  const memMib = Math.max(MIN_MEM_MIB, Math.min(MAX_MEM_MIB, Math.round(spec.memoryMiB || Number(ctx.options["memMib"] ?? 8192))));
  return { template, vcpus, memMib };
}

/** One exec call, answered in one response: the VM's own exit code and its stdout. */
async function run(ctx: ProviderContext, id: string, cmd: string, timeoutSec: number): Promise<{ stdout: string; exitCode: number }> {
  const r = await httpJson<{ daemon?: DaemonResult }>(box(ctx, id, "/exec"), {
    headers: auth(ctx),
    body: { cmd, timeout_secs: timeoutSec },
    timeoutMs: (timeoutSec + 30) * 1000,
  });
  const d = r.daemon ?? {};
  return { stdout: d.clean_stdout ?? d.stdout ?? "", exitCode: typeof d.exit_code === "number" ? d.exit_code : d.ok ? 0 : 1 };
}

export const chronovmProvider = defineProvider({
  info: {
    id: "chronovm",
    name: "ChronoVM",
    homepage: "https://chronovm.com",
    env: ["CHRONOVM_API_KEY"],
    capabilities: ["pause", "snapshot", "fileList"],
    isolation: "vm",
    maxTimeoutSec: 30 * 86400,
    maxExecSec: MAX_EXEC_SEC,
    // ChronoVM has no TTL of its own: past the deadline the router deletes the VM (the sweep).
    enforcesTimeout: false,
    freeTier: {
      tier: { kind: "one-time-credit", usd: 5 },
      requiresCard: false,
      concurrency: 2,
      notes:
        "Free Starter: $0, $5 of credit, no card, 2 concurrent 4-vCPU KVM VMs. Builder ($29/mo) and Pro ($149/mo) carry $30 and $150 of credit; compute past the credit is $0.015/h for 4 vCPU / 8 GiB. An idle VM sleeps for $0/h and the next call wakes it.",
      source: "https://chronovm.com/pricing",
      checked: "2026-12-29",
    },
    // $0.015/h for a 4 vCPU / 8 GiB box, split evenly between its vCPUs and its memory.
    pricing: { vcpuSecondUsd: 0.0075 / 4 / 3600, gibSecondUsd: 0.0075 / 8 / 3600, defaultCpu: 4, defaultMemoryMiB: 8192, source: "https://chronovm.com/pricing" },
    surfaces: { rest: "https://chronovm.com/edge/v1", sdk: ["@computesdk/chronovm (npm)"] },
  },

  async create(spec, ctx) {
    const { template, vcpus, memMib } = shape(spec, ctx);
    const id = sbrName(spec);
    const r = await httpJson<{ vm_id?: string; sandbox_id?: string }>(`${base(ctx)}/edge/v1/sandboxes`, {
      headers: auth(ctx),
      body: { template, vcpus, mem_mib: memMib, ...(Object.keys(spec.env).length ? { env: spec.env } : {}) },
      timeoutMs: 180_000,
    });
    const sandboxId = String(r.vm_id ?? r.sandbox_id ?? id);
    // ChronoVM answers a create once the VM is up, but a slow boot is waited out here as well:
    // the first command in the box is the check, and a VM that never answers is stopped, as a
    // failed bring-up is elsewhere.
    let last: unknown;
    const deadline = Date.now() + BOOT_WAIT_SEC * 1000;
    for (;;) {
      try {
        await run(ctx, sandboxId, "true", 15);
        return { providerSandboxId: sandboxId, cpu: vcpus, memoryMiB: memMib };
      } catch (err) {
        last = err;
        // A VM that was never made, or a refusal that waiting won't fix, ends the wait.
        if (err instanceof HttpError && (err.status === 404 || (err.status >= 400 && err.status < 500))) break;
        if (Date.now() > deadline) break;
        await sleep(pollMs(ctx, 1000));
      }
    }
    await this.kill(sandboxId, ctx).catch(() => undefined);
    throw last instanceof Error ? last : new Error(`chronovm: sandbox ${id} did not come up`);
  },

  async exec(id, command, o, ctx) {
    // One exec call runs the command under `sh -c`; `timeout` ends it at the request's timeout,
    // whose exit code (124) the router reads as a timeout. ChronoVM caps `timeout_secs` at 600.
    const timeoutSec = Math.min(MAX_EXEC_SEC, Math.max(1, Math.ceil(o.timeoutSec ?? 120)));
    const r = await run(ctx, id, `timeout -s KILL ${timeoutSec} sh -c ${shq(inline(command, { cwd: o.cwd, env: o.env }))}`, timeoutSec);
    if (r.stdout) o.onStdout?.(r.stdout);
    return { stdout: r.stdout, stderr: "", exitCode: r.exitCode };
  },

  async readFile(id, path, ctx) {
    const res = await http(`${box(ctx, id, "/files")}?path=${encodeURIComponent(path)}`, { headers: auth(ctx), timeoutMs: FILE_MS });
    return new Uint8Array(await res.arrayBuffer());
  },

  async writeFile(id, path, data, ctx) {
    await http(`${box(ctx, id, "/files")}?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(ctx), "content-type": "application/octet-stream" },
      raw: data,
      timeoutMs: FILE_MS,
    });
  },

  // ChronoVM has no directory-listing route, so a listing is one `find` call in the VM, parsed
  // into the router's shape.
  async listFiles(id, path, ctx) {
    const dir = path.replace(/\/+$/, "") || "/";
    const r = await run(ctx, id, `find ${shq(dir)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%f\\n' 2>/dev/null`, 60);
    if (r.exitCode !== 0) throw new HttpError(404, `chronovm: cannot list ${dir}`);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [kind, size, ...rest] = line.split("\t");
        const name = rest.join("\t");
        return { name, path: `${dir}/${name}`, isDir: kind === "d", size: Number(size) };
      });
  },

  /** A sleeping VM is woken by the next call, so pausing needs no wait here. */
  async pause(id, ctx) {
    await http(box(ctx, id, "/sleep"), { method: "POST", headers: auth(ctx), body: {} });
  },

  async resume(id, ctx) {
    await http(box(ctx, id, "/wake"), { method: "POST", headers: auth(ctx), body: {} });
  },

  async kill(id, ctx) {
    try {
      await http(box(ctx, id, "/stop"), { method: "POST", headers: auth(ctx), body: {} });
    } catch (err) {
      if (!(err instanceof HttpError && (err.status === 404 || err.status === 410))) throw err;
    }
  },

  async listAlive(ctx) {
    const r = await httpJson<{ sandboxes?: Listed[] }>(`${base(ctx)}/edge/v1/sandboxes`, { headers: auth(ctx) });
    return (r.sandboxes ?? []).filter((s) => LIVE.has(s.status ?? "")).map((s) => String(s.sandbox_id ?? s.vm_name ?? "")).filter(Boolean);
  },

  // Preparation: a checkpoint of a live VM (memory included), which later VMs boot from. The
  // checkpoint's own id is the artifact's ref.
  async snapshotForReuse(id, name, ctx) {
    const r = await httpJson<{ daemon?: DaemonResult }>(box(ctx, id, "/checkpoint"), {
      headers: auth(ctx),
      body: { ckpt_id: name },
      timeoutMs: CHECKPOINT_MS,
    });
    return { ref: String(r.daemon?.ckpt_id ?? name) };
  },
});