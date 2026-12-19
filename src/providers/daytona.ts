// Daytona: containers (VMs and GPUs optional). Free: $200 compute credit, 10 vCPU total on Tier 1.
// Spoken over HTTP, no SDK, with the calls the official SDK (npm `@daytona/sdk`) makes:
// - REST: https://app.daytona.io/api (Bearer), OpenAPI https://www.daytona.io/docs/openapi.json;
// - the toolbox inside each sandbox, at `{toolboxProxyUrl}/{sandboxId}` with the same Bearer key,
//   OpenAPI https://www.daytona.io/docs/toolbox-openapi.json. MCP: `daytona mcp start`.

import { createHash } from "node:crypto";
import { defineProvider, http, httpJson, HttpError } from "./util.js";
import { pollMs, sleep } from "./rest-helpers.js";
import type { PreparedArtifact, ProviderContext } from "../core/types.js";

/** The SDK labels every sandbox with its code-run language; `python` when none is asked for. */
const LANGUAGE_LABEL = "code-toolbox-language";
/** How long create, start and stop wait for the state they ask for, as the SDK's default (60 s). */
const WAIT_SEC = 60;

interface SandboxDto {
  id: string;
  state?: string;
  networkBlockAll?: boolean;
  errorReason?: string;
  toolboxProxyUrl?: string;
}

const apiUrl = (ctx: ProviderContext) => (ctx.env["DAYTONA_API_URL"] || "https://app.daytona.io/api").replace(/\/+$/, "");
const headers = (ctx: ProviderContext) => ({ Authorization: `Bearer ${ctx.env["DAYTONA_API_KEY"] ?? ""}` });

function api<T>(ctx: ProviderContext, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  return httpJson<T>(`${apiUrl(ctx)}${path}`, { ...init, headers: headers(ctx), timeoutMs: init.timeoutMs ?? 60_000 });
}

/**
 * Toolbox base URL per sandbox: it doesn't change while the sandbox lives. Keyed by the control
 * plane and a hash of the key as well as the sandbox, so a process serving several people (the
 * hosted router) never hands one key's answer to a caller with another key.
 */
const toolboxes = new Map<string, string>();
const toolboxKey = (id: string, ctx: ProviderContext) =>
  `${apiUrl(ctx)}\0${createHash("sha256").update(ctx.env["DAYTONA_API_KEY"] ?? "").digest("hex")}\0${id}`;

async function toolbox(id: string, ctx: ProviderContext, dto?: SandboxDto): Promise<string> {
  const key = toolboxKey(id, ctx);
  const hit = toolboxes.get(key);
  if (hit) return hit;
  const proxy = dto?.toolboxProxyUrl ?? (await api<{ url: string }>(ctx, `/sandbox/${encodeURIComponent(id)}/toolbox-proxy-url`)).url;
  const base = `${proxy.replace(/\/+$/, "")}/${id}`;
  toolboxes.set(key, base);
  return base;
}

/** Polls the sandbox until it reaches one of `want`; `failed` states and the deadline throw. */
async function waitFor(id: string, ctx: ProviderContext, want: string[], dto?: SandboxDto): Promise<SandboxDto> {
  const failed = ["error", "build_failed"];
  const deadline = Date.now() + WAIT_SEC * 1000;
  let s = dto ?? (await api<SandboxDto>(ctx, `/sandbox/${encodeURIComponent(id)}`));
  while (!want.includes(s.state ?? "")) {
    if (failed.includes(s.state ?? "")) throw new Error(`daytona sandbox ${id} is ${s.state}${s.errorReason ? `: ${s.errorReason}` : ""}`);
    if (Date.now() > deadline) throw new Error(`daytona sandbox ${id} did not become ${want.join(" or ")} within ${WAIT_SEC} s (state ${s.state})`);
    await sleep(pollMs(ctx, 1000));
    s = await api<SandboxDto>(ctx, `/sandbox/${encodeURIComponent(id)}`);
  }
  return s;
}

/** How long a snapshot of a sandbox may take to become usable (a large disk takes minutes). */
const SNAPSHOT_WAIT_SEC = 900;

interface SnapshotDto {
  id: string;
  name: string;
  state?: string;
  errorReason?: string | null;
}

/** Snapshots whose name contains `name` (the API matches part of a name), every page. */
async function snapshotsNamed(ctx: ProviderContext, name: string): Promise<SnapshotDto[]> {
  const out: SnapshotDto[] = [];
  for (let page = 1; ; page++) {
    const r = await api<{ items: SnapshotDto[]; totalPages?: number }>(ctx, `/snapshots?${new URLSearchParams({ page: String(page), limit: "100", name })}`);
    out.push(...r.items);
    if (!r.items.length || page >= (r.totalPages ?? 1)) return out;
  }
}

export const daytonaProvider = defineProvider({
  info: {
    id: "daytona",
    name: "Daytona",
    homepage: "https://www.daytona.io",
    env: ["DAYTONA_API_KEY"],
    capabilities: ["customImage", "ports", "fileList", "extendTimeout", "pause", "gpu"],
    isolation: "container",
    freeTier: {
      // The pricing page does not say whether the $200 recurs; treated as one-time.
      tier: { kind: "one-time-credit", usd: 200 },
      concurrency: 10,
      requiresCard: false,
      notes: "$200 compute credit (no GPU). Tier 1: 10 vCPU total. Max 4 vCPU / 8 GiB per sandbox.",
      source: "https://www.daytona.io/pricing",
      checked: "2026-11-11",
    },
    pricing: {
      vcpuSecondUsd: 0.0504 / 3600,
      gibSecondUsd: 0.0162 / 3600,
      defaultCpu: 1,
      defaultMemoryMiB: 1024,
      source: "https://www.daytona.io/pricing",
    },
    surfaces: { rest: "https://app.daytona.io/api", sdk: ["@daytona/sdk (npm)", "daytona (PyPI)"], cli: "daytona", mcp: "daytona mcp start" },
    prepareVersion: "1",
    // networkBlockAll cuts a sandbox off; networkAllowList / domainAllowList allow a list, but its
    // own services and package registries stay reachable beside it, so `limited` isn't exact.
    egress: {
      control: "allowlist",
      match: ["host", "wildcard", "cidr4"],
      setAt: "create",
      liveUpdate: true,
      enforced: "outside",
      inexact: { limited: "daytona keeps its own services and package registries reachable beside an allowlist, so it would allow more than the policy" },
      source: "https://www.daytona.io/docs/en/network-limits",
      checked: "2026-12-19",
    },
  },

  async create(spec, ctx) {
    const custom = !spec.prepared && !spec.nativeTemplate && spec.image;
    const dto = await api<SandboxDto>(ctx, "/sandbox", {
      method: "POST",
      body: {
        // A prepared environment starts from the snapshot of its build box, by name.
        snapshot: spec.prepared?.ref ?? spec.nativeTemplate,
        // An image by name is built from a one-line Dockerfile, as the SDK's Image.base does.
        buildInfo: custom ? { dockerfileContent: `FROM ${spec.image}\n` } : undefined,
        env: spec.env,
        labels: { ...spec.metadata, [LANGUAGE_LABEL]: "python" },
        target: spec.region ?? ctx.env["DAYTONA_TARGET"],
        cpu: custom ? Math.ceil(spec.cpu) : undefined,
        memory: custom ? Math.max(1, Math.round(spec.memoryMiB / 1024)) : undefined,
        // Wall-clock TTL: destroyed when it elapses, matching the router's deadline.
        ttlMinutes: Math.max(1, Math.ceil(spec.timeoutSec / 60)),
        autoStopInterval: 0,
        // Ephemeral: deleted as soon as it stops.
        autoDeleteInterval: 0,
        // Only `none` is ever handed over (info.egress).
        networkBlockAll: spec.compiledNetwork?.mode === "none" ? true : undefined,
      },
      timeoutMs: WAIT_SEC * 1000,
    });
    await toolbox(dto.id, ctx, dto);
    await waitFor(dto.id, ctx, ["started"], dto);
    return { providerSandboxId: dto.id };
  },

  async setNetwork(id, network, ctx) {
    if (network.mode !== "none") throw new Error(`daytona can only cut a sandbox off, not apply a ${network.mode} policy`);
    await api(ctx, `/sandbox/${encodeURIComponent(id)}/network-settings`, { method: "PUT", body: { networkBlockAll: true } });
    const s = await api<SandboxDto>(ctx, `/sandbox/${encodeURIComponent(id)}`);
    if (s.networkBlockAll !== true) throw new Error(`daytona sandbox ${id} still has network access after blocking it`);
  },

  async exec(id, command, o, ctx) {
    const base = await toolbox(id, ctx);
    const r = await httpJson<{ exitCode?: number; code?: number; result?: string }>(`${base}/process/execute`, {
      method: "POST",
      headers: headers(ctx),
      body: { command, timeout: o.timeoutSec, cwd: o.cwd, envs: o.env && Object.keys(o.env).length ? o.env : undefined },
      // The SDK waits the command's own timeout plus a margin; with none, the toolbox's.
      timeoutMs: o.timeoutSec ? o.timeoutSec * 1000 + 30_000 : 3600_000,
    });
    // Daytona returns stdout and stderr combined.
    const result = r.result ?? "";
    o.onStdout?.(result);
    return { stdout: result, stderr: "", exitCode: r.exitCode ?? r.code ?? 0 };
  },

  async readFile(id, path, ctx) {
    const base = await toolbox(id, ctx);
    const res = await http(`${base}/files/download?${new URLSearchParams({ path })}`, { headers: headers(ctx), timeoutMs: 30 * 60_000 });
    return new Uint8Array(await res.arrayBuffer());
  },

  async writeFile(id, path, data, ctx) {
    const base = await toolbox(id, ctx);
    const form = new FormData();
    form.append("files[0].path", path);
    form.append("files[0].file", new Blob([data.slice()]), path);
    await http(`${base}/files/bulk-upload`, { method: "POST", headers: headers(ctx), raw: form, timeoutMs: 30 * 60_000 });
  },

  async listFiles(id, path, ctx) {
    const base = await toolbox(id, ctx);
    const items = await httpJson<{ name: string; isDir?: boolean; size?: number }[]>(`${base}/files?${new URLSearchParams({ path })}`, { headers: headers(ctx), timeoutMs: 60_000 });
    const dir = path.endsWith("/") ? path : `${path}/`;
    return items.map((f) => ({ name: f.name, path: `${dir}${f.name}`, isDir: Boolean(f.isDir), size: f.size }));
  },

  async getUrl(id, port, ctx) {
    return (await api<{ url: string }>(ctx, `/sandbox/${encodeURIComponent(id)}/ports/${port}/preview-url`)).url;
  },

  async setTimeout(id, _timeoutSec, ctx) {
    // ttlMinutes is fixed at create; keep it alive by refreshing activity instead.
    await api(ctx, `/sandbox/${encodeURIComponent(id)}/last-activity`, { method: "POST" });
  },

  async pause(id, ctx) {
    await api(ctx, `/sandbox/${encodeURIComponent(id)}/stop`, { method: "POST", timeoutMs: WAIT_SEC * 1000 });
    // An ephemeral sandbox may be deleted as it stops; destroyed counts as stopped.
    await waitFor(id, ctx, ["stopped", "destroyed"]);
  },

  async resume(id, ctx) {
    const dto = await api<SandboxDto>(ctx, `/sandbox/${encodeURIComponent(id)}/start`, { method: "POST", timeoutMs: WAIT_SEC * 1000 });
    await waitFor(id, ctx, ["started"], dto?.state ? dto : undefined);
  },

  async kill(id, ctx) {
    toolboxes.delete(toolboxKey(id, ctx));
    await api(ctx, `/sandbox/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: WAIT_SEC * 1000 });
  },

  async listAlive(ctx) {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await api<{ items: SandboxDto[]; nextCursor?: string | null }>(ctx, `/sandbox${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`);
      for (const s of page.items) if (s.state === "started" || s.state === "starting" || s.state === "stopped") ids.push(s.id);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return ids;
  },

  // Preparation: the SDK's `sandbox.createSnapshot(name)` (POST /sandbox/{id}/snapshot, the
  // sandbox goes `snapshotting` and back), then the snapshot builds until `active`. A snapshot
  // name is unique in the organization, and create takes it by name. Delete takes the id.
  async snapshotForReuse(id, name, ctx) {
    const path = `/sandbox/${encodeURIComponent(id)}`;
    const deadline = Date.now() + SNAPSHOT_WAIT_SEC * 1000;
    let s = await api<SandboxDto>(ctx, `${path}/snapshot`, { method: "POST", body: { name }, timeoutMs: WAIT_SEC * 1000 });
    while (s.state === "snapshotting") {
      if (Date.now() > deadline) throw new Error(`daytona sandbox ${id} still snapshotting after ${SNAPSHOT_WAIT_SEC} s`);
      await sleep(pollMs(ctx, 2000));
      s = await api<SandboxDto>(ctx, path);
    }
    if (s.state === "error" || s.state === "build_failed") throw new Error(`daytona snapshot of ${id} failed: ${s.errorReason ?? s.state}`);
    for (;;) {
      const snap = (await snapshotsNamed(ctx, name)).find((x) => x.name === name);
      // `size` is left out: the API does not say its unit.
      if (snap?.state === "active") return { ref: snap.name };
      if (snap && (snap.state === "error" || snap.state === "build_failed")) throw new Error(`daytona snapshot ${name} is ${snap.state}${snap.errorReason ? `: ${snap.errorReason}` : ""}`);
      if (Date.now() > deadline) throw new Error(`daytona snapshot ${name} not active after ${SNAPSHOT_WAIT_SEC} s (state ${snap?.state ?? "missing"})`);
      await sleep(pollMs(ctx, 2000));
    }
  },

  async deletePrepared(ref, ctx) {
    for (const snap of (await snapshotsNamed(ctx, ref)).filter((x) => x.name === ref)) {
      try {
        await api(ctx, `/snapshots/${encodeURIComponent(snap.id)}`, { method: "DELETE" });
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
    }
  },

  async listPrepared(prefix, ctx): Promise<PreparedArtifact[]> {
    return (await snapshotsNamed(ctx, prefix)).filter((x) => x.name.startsWith(prefix)).map((x) => ({ ref: x.name, name: x.name }));
  },
});
