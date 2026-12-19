// Render Sandboxes (public beta since 2026-11-04): Firecracker microVMs in Oregon. No free
// allowance. Bills CPU actually used plus provisioned memory; a suspended sandbox costs no
// compute. Render terminates the sandbox at `timeoutSeconds`.
// REST: https://api.render.com/v1 (Bearer rnd_…), OpenAPI at
// api-docs.render.com/openapi/render-public-api-1.json. Exec and file transfer take two
// steps: mint a connect token on the API, then call the sandbox's own data-plane URL with it.
// npm `@renderinc/sdk` ≥ 1.8.0, CLI `render sandboxes`. No public URLs, no directory listing
// and no way to change the timeout after create yet.

import { defineProvider, http, httpJson, HttpError } from "./util.js";
import { inline, pollMs, sbrName, sleep, sse } from "./rest-helpers.js";
import { hostNames } from "./egress.js";
import type { ProviderContext } from "../core/types.js";
import type { CompiledNetwork } from "../core/environments/types.js";

const base = (ctx: ProviderContext) => String(ctx.env["RENDER_API_URL"] ?? "https://api.render.com/v1").replace(/\/+$/, "");
const auth = (ctx: ProviderContext) => ({ authorization: `Bearer ${ctx.env["RENDER_API_KEY"]}` });
const owner = (ctx: ProviderContext) => String(ctx.env["RENDER_WORKSPACE_ID"]);
const box = (ctx: ProviderContext, id: string, path = "") => `${base(ctx)}/sandboxes/${encodeURIComponent(id)}${path}`;

/** A prepared artifact's ref: `<sandboxGroupId>/<snapshotId>`, since delete and get go by group. */
const splitRef = (ref: string) => {
  const i = ref.indexOf("/");
  return { group: ref.slice(0, i), id: ref.slice(i + 1) };
};
const snapshotUrl = (ctx: ProviderContext, group: string, id = "") =>
  `${base(ctx)}/sandbox-groups/${encodeURIComponent(group)}/snapshots${id ? `/${encodeURIComponent(id)}` : ""}`;

interface RenderSnapshot {
  id: string;
  sandboxGroupId: string;
  name?: string | null;
  status: string;
  error?: string | null;
}

/** Render plans: the smallest that fits the request. */
export function renderPlan(cpu: number, memoryMiB: number): { plan: string; cpu: number; memoryMiB: number } {
  const plans = [1, 2, 4, 8].map((c) => ({ plan: `${c}c-${c * 2}g`, cpu: c, memoryMiB: c * 2048 }));
  return plans.find((p) => p.cpu >= cpu && p.memoryMiB >= memoryMiB) ?? plans[plans.length - 1]!;
}

/** The create call's `networkPolicy`. */
export function renderNetworkPolicy(n: CompiledNetwork): { type: string; rules?: { domain: string; protocol: "https" }[] } {
  if (n.mode === "none") return { type: "deny-all" };
  if (n.mode === "open") return { type: "allow-all" };
  return { type: "allow-list", rules: hostNames(n.allow).map((domain) => ({ domain, protocol: "https" })) };
}

interface Sandbox {
  id: string;
  name?: string;
  status: "creating" | "running" | "suspending" | "suspended" | "resuming" | "errored" | "terminated";
}
/** A short-lived grant to call the sandbox's data plane. */
interface ConnectToken {
  token: string;
  uri: string;
  method: string;
}

const connect = (ctx: ProviderContext, id: string, path: string, query: Record<string, string>, body?: unknown) =>
  httpJson<ConnectToken>(`${box(ctx, id, path)}?${new URLSearchParams({ ownerId: owner(ctx), ...query })}`, { method: "POST", headers: auth(ctx), body });

export const renderProvider = defineProvider({
  info: {
    id: "render",
    name: "Render Sandboxes",
    homepage: "https://render.com/sandboxes",
    env: ["RENDER_API_KEY", "RENDER_WORKSPACE_ID"],
    capabilities: ["snapshot"],
    isolation: "microvm",
    maxTimeoutSec: 2_592_000,
    freeTier: {
      tier: { kind: "none" },
      notes: "Beta, on every workspace plan; no free allowance. 100 concurrent on the lowest plan.",
      source: "https://render.com/pricing",
      checked: "2026-11-12",
    },
    // $0.12 per active CPU-hour plus $0.019 per provisioned GB-hour.
    pricing: { vcpuSecondUsd: 0.12 / 3600, gibSecondUsd: 0.019 / 3600, defaultCpu: 1, defaultMemoryMiB: 2048, billing: "active-cpu", source: "https://render.com/pricing" },
    surfaces: { rest: "https://api.render.com/v1", sdk: ["@renderinc/sdk (npm)", "render (PyPI)"], cli: "render sandboxes" },
    prepareVersion: "1",
    // networkPolicy deny-all, or allow-list: exact host names over HTTPS, everything else blocked.
    egress: {
      control: "allowlist",
      match: ["host"],
      hostPorts: [443],
      setAt: "create",
      enforced: "outside",
      refused: { wildcard: "render's wildcards are leftmost-label only, and it doesn't say how deep they match" },
      source: "https://render.com/docs/sandboxes-creating",
      checked: "2026-12-19",
    },
  },

  async create(spec, ctx) {
    const size = renderPlan(spec.cpu, spec.memoryMiB);
    const prepared = spec.prepared ? splitRef(spec.prepared.ref) : undefined;
    let sandbox = await httpJson<Sandbox>(`${base(ctx)}/sandboxes`, {
      headers: auth(ctx),
      body: {
        ownerId: owner(ctx),
        sandboxGroupId: prepared?.group ?? ctx.options["sandboxGroupId"],
        name: sbrName(spec),
        plan: size.plan,
        timeoutSeconds: Math.max(60, Math.ceil(spec.timeoutSec)),
        // Idle suspension stops background processes, so it is off unless asked for (300–86400).
        idleTimeoutSeconds: Number(ctx.options["idleTimeoutSeconds"] ?? 0),
        env: spec.env,
        // A build is Render's imported OCI image; a template names one.
        buildName: prepared ? undefined : spec.nativeTemplate,
        // A prepared environment starts from its build box's snapshot, which would hand down that
        // box's network policy: the box's own is always given (open when the spec has none).
        ...(prepared ? { snapshotId: prepared.id, networkPolicy: spec.compiledNetwork ? renderNetworkPolicy(spec.compiledNetwork) : { type: "allow-all" } } : {}),
        ...(!prepared && spec.compiledNetwork ? { networkPolicy: renderNetworkPolicy(spec.compiledNetwork) } : {}),
      },
    });
    try {
      for (let i = 0; i < 600 && sandbox.status !== "running"; i++) {
        if (sandbox.status === "errored" || sandbox.status === "terminated") throw new Error(`render sandbox ${sandbox.id} is ${sandbox.status}`);
        await sleep(pollMs(ctx, 250));
        sandbox = await httpJson<Sandbox>(box(ctx, sandbox.id), { headers: auth(ctx) });
      }
      if (sandbox.status !== "running") throw new Error(`render sandbox ${sandbox.id} did not start`);
    } catch (err) {
      // The router never learned this id, so nothing else would end it.
      await http(box(ctx, sandbox.id, "/terminate"), { method: "POST", headers: auth(ctx) }).catch(() => undefined);
      throw err;
    }
    return { providerSandboxId: sandbox.id, cpu: size.cpu, memoryMiB: size.memoryMiB };
  },

  async exec(id, command, o, ctx) {
    // No cwd, env or timeout fields: each command is a fresh `bash -c` in the home directory.
    const line = inline(command, o);
    const grant = await connect(ctx, id, "/runs/stream/token", {}, { command: line });
    const res = await http(grant.uri, {
      method: grant.method,
      headers: { authorization: `Bearer ${grant.token}`, accept: "text/event-stream" },
      body: { command: line },
      timeoutMs: ((o.timeoutSec ?? 3600) + 30) * 1000,
    });
    let stdout = "";
    let stderr = "";
    for await (const ev of sse(res.body as unknown as AsyncIterable<Uint8Array>)) {
      const data = JSON.parse(ev.data || "{}") as { stream?: string; data?: string; exit_code?: number; status?: number; message?: string };
      if (ev.event === "output" && data.stream === "stderr") {
        stderr += data.data ?? "";
        o.onStderr?.(data.data ?? "");
      } else if (ev.event === "output") {
        stdout += data.data ?? "";
        o.onStdout?.(data.data ?? "");
      } else if (ev.event === "exit") {
        return { stdout, stderr, exitCode: data.exit_code ?? -1 };
      } else if (ev.event === "error") {
        throw new Error(`render exec: ${data.status ?? ""} ${data.message ?? ""}`.trim());
      }
    }
    throw new Error("render exec: the stream ended without an exit event");
  },

  async readFile(id, path, ctx) {
    const grant = await connect(ctx, id, "/files/download/token", { path });
    const res = await http(grant.uri, { method: grant.method, headers: { authorization: `Bearer ${grant.token}` } });
    return new Uint8Array(await res.arrayBuffer());
  },

  async writeFile(id, path, data, ctx) {
    const grant = await connect(ctx, id, "/files/upload/token", { path });
    await http(grant.uri, { method: grant.method, headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/octet-stream" }, raw: data });
  },

  async kill(id, ctx) {
    await http(box(ctx, id, "/terminate"), { method: "POST", headers: auth(ctx) });
  },

  async listAlive(ctx) {
    // Terminated sandboxes are left out unless asked for; suspended ones still exist.
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({ ownerId: owner(ctx), limit: "100", ...(cursor ? { cursor } : {}) });
      const page = await httpJson<{ sandbox: Sandbox; cursor: string }[]>(`${base(ctx)}/sandboxes?${q}`, { headers: auth(ctx) });
      for (const x of page) if (x.sandbox.status !== "errored" && x.sandbox.status !== "terminated") ids.push(x.sandbox.id);
      cursor = page.length === 100 ? page[page.length - 1]!.cursor : undefined;
    } while (cursor);
    return ids;
  },

  // Preparation: the SDK's `snapshots.create({sandboxId, kind: "filesystem", name, ttlSeconds})`
  // (POST /sandboxes/{id}/snapshots), polled until `available`. Kept until deleted (ttlSeconds
  // 0): each create from it would push a lifetime back, which the ledger could not follow.
  async snapshotForReuse(id, name, ctx) {
    const q = new URLSearchParams({ ownerId: owner(ctx) });
    let snap = await httpJson<RenderSnapshot>(`${box(ctx, id, "/snapshots")}?${q}`, { headers: auth(ctx), body: { kind: "filesystem", name, ttlSeconds: 0 } });
    const deadline = Date.now() + 900_000;
    while (snap.status !== "available") {
      if (snap.status === "failed") throw new Error(`render snapshot ${snap.id} failed to capture${snap.error ? `: ${snap.error}` : ""}`);
      if (Date.now() > deadline) throw new Error(`render snapshot ${snap.id} not available after 900 s (status ${snap.status})`);
      await sleep(pollMs(ctx, 1000));
      snap = await httpJson<RenderSnapshot>(`${snapshotUrl(ctx, snap.sandboxGroupId, snap.id)}?${q}`, { headers: auth(ctx) });
    }
    return { ref: `${snap.sandboxGroupId}/${snap.id}` };
  },

  async deletePrepared(ref, ctx) {
    const { group, id } = splitRef(ref);
    try {
      await http(`${snapshotUrl(ctx, group, id)}?${new URLSearchParams({ ownerId: owner(ctx) })}`, { method: "DELETE", headers: auth(ctx) });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  },

  async listPrepared(prefix, ctx) {
    // Snapshots are listed per sandbox group, so every group of the workspace is read.
    const pages = async <T>(url: (cursor?: string) => string): Promise<T[]> => {
      const out: T[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await httpJson<(T & { cursor: string })[]>(url(cursor), { headers: auth(ctx) });
        out.push(...page);
        if (page.length < 100) return out;
        cursor = page[page.length - 1]!.cursor;
      }
    };
    const query = (cursor?: string) => new URLSearchParams({ ownerId: owner(ctx), limit: "100", ...(cursor ? { cursor } : {}) });
    const groups = await pages<{ sandboxGroup: { id: string } }>((c) => `${base(ctx)}/sandbox-groups?${query(c)}`);
    const out: { ref: string; name: string }[] = [];
    for (const { sandboxGroup } of groups) {
      const snaps = await pages<{ snapshot: RenderSnapshot }>((c) => `${snapshotUrl(ctx, sandboxGroup.id)}?${query(c)}`);
      for (const { snapshot } of snaps) if (snapshot.name?.startsWith(prefix)) out.push({ ref: `${snapshot.sandboxGroupId}/${snapshot.id}`, name: snapshot.name });
    }
    return out;
  },
});
