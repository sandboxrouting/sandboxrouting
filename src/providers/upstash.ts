// Upstash Box (developer preview): containers with an agent harness. Free (monthly): 5 CPU
// hours, 10 concurrent boxes, up to 2 vCPU / 4 GB. The router uses ephemeral boxes, which have a
// TTL (max 3 days) and support exec and files, but no public URL or pause.
// Spoken over HTTP, no SDK: REST at https://us-east-1.box.upstash.com with an X-Box-Api-Key
// header (docs https://upstash.com/docs/box), with the calls the official SDK (npm `@upstash/box`
// 0.7.10, MIT) makes for `EphemeralBox`. CLI: `@upstash/box-cli`. Runtimes only (node, python,
// golang, ruby, rust), no arbitrary images.

import { defineProvider, httpJson, HttpError } from "./util.js";
import { inline, pollMs, sleep } from "./rest-helpers.js";
import { cidrs, hostNames } from "./egress.js";
import type { ProviderContext } from "../core/types.js";
import type { CompiledNetwork } from "../core/environments/types.js";

/** Where the SDK starts every box's working directory; relative file paths resolve against it. */
const WORKSPACE = "/workspace/home";
/** The SDK's per-request timeout (10 min). */
const TIMEOUT_MS = 600_000;

// UPSTASH_BOX_BASE_URL is the override the SDK itself reads.
const base = (ctx: ProviderContext) => (ctx.env["UPSTASH_BOX_BASE_URL"] ?? "https://us-east-1.box.upstash.com").replace(/\/$/, "");

function api<T>(ctx: ProviderContext, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  return httpJson<T>(`${base(ctx)}${path}`, { ...init, headers: { "X-Box-Api-Key": ctx.env["UPSTASH_BOX_API_KEY"] ?? "" }, timeoutMs: TIMEOUT_MS });
}

const box = (id: string) => `/v2/box/${id}`;
const resolve = (path: string) => (path.startsWith("/") ? path : `${WORKSPACE}/${path}`);

const RUNTIMES = ["node", "python", "golang", "ruby", "rust", "node-alpine", "python-alpine", "golang-alpine", "ruby-alpine", "rust-alpine"] as const;

/** The create call's `network_policy` (the SDK's serializeNetworkPolicy wire shape). */
export function upstashNetworkPolicy(n: CompiledNetwork): Record<string, unknown> | undefined {
  if (n.mode === "none") return { mode: "deny-all" };
  if (n.mode === "open") return undefined;
  const denied = cidrs(n.deny, { v4: true });
  return { mode: "custom", allowed_domains: hostNames(n.allow), allowed_cidrs: cidrs(n.allow, { v4: true }), ...(denied.length ? { denied_cidrs: denied } : {}) };
}

interface ExecResponse {
  output?: string;
  error?: string;
  exit_code?: number | null;
}

export const upstashProvider = defineProvider({
  info: {
    id: "upstash",
    name: "Upstash Box",
    homepage: "https://upstash.com/docs/box",
    env: ["UPSTASH_BOX_API_KEY"],
    capabilities: ["fileList", "snapshot"],
    isolation: "container",
    maxTimeoutSec: 259_200,
    freeTier: {
      // 5 CPU-hours a month; metered as sandbox-hours, which is conservative for idle boxes.
      tier: { kind: "monthly-hours", hours: 5 },
      concurrency: 10,
      notes: "5 CPU-hours a month, 10 concurrent boxes, up to 2 vCPU / 4 GB. Developer preview.",
      source: "https://upstash.com/docs/box/overall/pricing",
      checked: "2026-11-11",
    },
    // $0.10 per active CPU-hour for a Small box (2 vCPU / 4 GB); memory is free.
    pricing: { vcpuSecondUsd: 0.05 / 3600, gibSecondUsd: 0, defaultCpu: 2, defaultMemoryMiB: 4096, billing: "active-cpu", source: "https://upstash.com/docs/box/overall/pricing" },
    surfaces: { rest: "https://us-east-1.box.upstash.com", sdk: ["@upstash/box (npm)", "upstash-box (PyPI)"], cli: "@upstash/box-cli" },
    prepareVersion: "1",
    // deny-all, or custom: allowed domains (`*.x` any depth, not the apex) and CIDRs, denied CIDRs
    // winning. Private ranges are always blocked. An ephemeral box can't change it later.
    egress: {
      control: "allowlist",
      match: ["host", "wildcard", "ip", "cidr4"],
      denylist: ["ip", "cidr4"],
      denyWins: true,
      openDeny: false,
      setAt: "create",
      enforced: "outside",
      blocksPrivate: true,
      source: "https://upstash.com/docs/box/overall/network-policy",
      checked: "2026-12-19",
    },
  },

  async create(spec, ctx) {
    // A template names a runtime here; an OCI image can't be used.
    const runtime = (RUNTIMES as readonly string[]).includes(spec.nativeTemplate ?? "") ? spec.nativeTemplate : "python";
    const size = spec.cpu > 4 ? "large" : spec.cpu > 2 ? "medium" : "small";
    const policy = spec.compiledNetwork && upstashNetworkPolicy(spec.compiledNetwork);
    // An ephemeral box answers ready: unlike a regular box there is no "creating" state to poll.
    // A prepared environment restores the snapshot of its build box (`EphemeralBox.fromSnapshot`).
    // A restored box inherits no network policy, and an ephemeral box's policy can't be changed
    // once it runs, so it is given here, every time: the runtime policy, else open.
    const created = await api<{ id: string }>(ctx, spec.prepared ? "/v2/box/from-snapshot" : "/v2/box", {
      method: "POST",
      body: {
        ...(spec.prepared ? { snapshot_id: spec.prepared.ref } : {}),
        ephemeral: true,
        size,
        ttl: Math.min(259_200, spec.timeoutSec),
        runtime,
        env_vars: spec.env,
        ...(policy ? { network_policy: policy } : spec.prepared ? { network_policy: { mode: "allow-all" } } : {}),
      },
    });
    return { providerSandboxId: created.id, cpu: size === "small" ? 2 : size === "medium" ? 4 : 8 };
  },

  async exec(id, command, o, ctx) {
    // The box runs argv; `sh -c` gives the command a shell, with cwd and env set inside it.
    const r = await api<ExecResponse>(ctx, `${box(id)}/exec`, { method: "POST", body: { command: ["sh", "-c", inline(command, o)] } });
    const stdout = r.output ?? "";
    const stderr = r.error ?? "";
    if (stdout) o.onStdout?.(stdout);
    if (stderr) o.onStderr?.(stderr);
    return { stdout, stderr, exitCode: r.exit_code ?? -1 };
  },

  async readFile(id, path, ctx) {
    const r = await api<{ content: string }>(ctx, `${box(id)}/files/read?path=${encodeURIComponent(resolve(path))}&encoding=base64`);
    return Buffer.from(r.content, "base64");
  },

  async writeFile(id, path, data, ctx) {
    await api(ctx, `${box(id)}/files/write`, { method: "POST", body: { path: resolve(path), content: Buffer.from(data).toString("base64"), encoding: "base64" } });
  },

  async listFiles(id, path, ctx) {
    const qs = path ? `?folder=${encodeURIComponent(resolve(path))}` : "";
    const r = await api<{ files?: { name: string; path: string; is_dir: boolean; size?: number }[] }>(ctx, `${box(id)}/files/list${qs}`);
    return (r.files ?? []).map((f) => ({ name: f.name, path: f.path, isDir: f.is_dir, size: f.size }));
  },

  async kill(id, ctx) {
    await api(ctx, box(id), { method: "DELETE" });
  },

  async listAlive(ctx) {
    return (await api<{ id: string }[]>(ctx, "/v2/box")).map((b) => b.id);
  },

  // Preparation: the SDK's `box.snapshot({name})` (POST /v2/box/{id}/snapshots), polled through
  // the box's snapshot list until it leaves `creating`. The SDK's own docs say ephemeral boxes
  // don't snapshot while its EphemeralBox class offers it: if the API refuses, the build fails
  // and backs off like any other. Snapshots are listed only per box, and the build box is gone,
  // so there is no listPrepared; delete is the account-level DELETE /v2/box/snapshots {ids}.
  async snapshotForReuse(id, name, ctx) {
    let snap = await api<{ id: string; status?: string; size_bytes?: number }>(ctx, `${box(id)}/snapshots`, { method: "POST", body: { name } });
    const deadline = Date.now() + 900_000;
    while (snap.status === "creating") {
      if (Date.now() > deadline) throw new Error(`upstash: snapshot ${name} of ${id} still creating after 900 s`);
      await sleep(pollMs(ctx, 2000));
      const list = await api<{ snapshots?: (typeof snap)[] }>(ctx, `${box(id)}/snapshots`);
      snap = list.snapshots?.find((x) => x.id === snap.id) ?? snap;
    }
    if (snap.status === "error") throw new Error(`upstash: snapshot ${name} of ${id} failed`);
    return { ref: snap.id };
  },

  async deletePrepared(ref, ctx) {
    try {
      await api(ctx, "/v2/box/snapshots", { method: "DELETE", body: { ids: [ref] } });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  },
});
