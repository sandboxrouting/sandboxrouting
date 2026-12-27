import { defineProvider, http, httpJson } from "./util.js";
import type { ProviderContext } from "../core/types.js";

// Uno (uno.place): Firecracker microVMs for ephemeral sandboxes and persistent Linux computers.
// Free: 50 cloud hours/month (Instant VMs only, up to 10 concurrent, no credit card) plus
// keyless 30-min air-gapped guest sandboxes (512 MB RAM, 1 vCPU, egress_policy=deny) via
// POST /api/v1/sandboxes without an Authorization header.
// Paid Compute 2.0 plans (+ VAT): from $5/month ($10 in the Americas; server in the Netherlands
// with a clean US exit IP). Over-pool PAYG: $0.012 / cloud hour (fractional 256 MB = 0.25 CU,
// 512 MB = 0.50 CU). OpenAPI: https://console.uno.place/api/v1/openapi.yaml

const base = (ctx: ProviderContext) => String(ctx.env["UNO_API_URL"] ?? "https://console.uno.place").replace(/\/+$/, "");
const auth = (ctx: ProviderContext, key?: string): Record<string, string> => {
  const token = key ?? ctx.env["UNO_API_KEY"];
  return token ? { authorization: `Bearer ${token}` } : {};
};
const box = (ctx: ProviderContext, id: string, path = "") => `${base(ctx)}/api/v1/sandboxes/${encodeURIComponent(id)}${path}`;

interface UnoSandboxCreateResponse {
  api_key?: string;
  guest?: boolean;
  sandbox: {
    id: number | string;
    name?: string;
    status?: string;
    egress_policy?: string;
  };
}

interface UnoExecResponse {
  stdout?: string;
  stderr?: string;
  exit_code?: number;
}

interface UnoFileListResponse {
  count?: number;
  files?: Array<string | { path?: string; name?: string; size?: number; is_dir?: boolean }>;
}

interface UnoSandboxListResponse {
  sandboxes?: Array<{ id: number | string; status?: string }>;
}

// Guest sandboxes mint their own ephemeral key when UNO_API_KEY is not set; keep it in memory
// for follow-up exec/file/kill calls on that sandbox within the same process.
const guestKeys = new Map<string, string>();

export const unoProvider = defineProvider({
  info: {
    id: "uno",
    name: "Uno",
    homepage: "https://uno.place",
    env: ["UNO_API_KEY"],
    capabilities: ["fileList"],
    isolation: "microvm",
    maxTimeoutSec: 1800,
    maxExecSec: 600,
    freeTier: {
      tier: { kind: "monthly-credit", usd: 0.6 },
      concurrency: 10,
      maxLifetimeSec: 1800,
      requiresCard: false,
      notes: "Free tier: 50 cloud hours/month (Instant VMs only, up to 10 concurrent, no card). Also supports keyless 30-min air-gapped guest sandboxes via POST /api/v1/sandboxes without an API key. Compute 2.0 plans from $5/month ($10 in the Americas, server in the Netherlands with a clean US exit IP), + VAT.",
      source: "https://uno.place/pricing",
      checked: "2026-12-27",
    },
    // Over-pool Compute 2.0 rate: $0.012 per cloud hour (1 cloud hour = 1 vCPU / 1 GB RAM for 1 hour).
    pricing: {
      sandboxSecondUsd: 0.012 / 3600,
      vcpuSecondUsd: 0,
      gibSecondUsd: 0,
      defaultCpu: 1,
      defaultMemoryMiB: 512,
      source: "https://console.uno.place/api/v1/box-plans",
    },
    surfaces: {
      rest: "https://console.uno.place/api/v1",
      mcp: "https://console.uno.place/api/v1/mcp",
      cli: "uno",
    },
  },

  async create(spec, ctx) {
    const body: Record<string, unknown> = {
      name: spec.metadata["sandboxrouting.id"] ?? `sbr-${Date.now()}`,
      timeout_s: Math.max(60, Math.min(1800, Math.ceil(spec.timeoutSec))),
      wait_ready_s: 30,
    };
    if (Object.keys(spec.env).length > 0) body["env"] = spec.env;

    const r = await httpJson<UnoSandboxCreateResponse>(`${base(ctx)}/api/v1/sandboxes`, {
      headers: auth(ctx),
      body,
    });
    const id = String(r.sandbox.id);
    if (r.api_key && !ctx.env["UNO_API_KEY"]) guestKeys.set(id, r.api_key);
    return { providerSandboxId: id, cpu: 1, memoryMiB: 512 };
  },

  async exec(id, command, o, ctx) {
    const timeout_s = Math.min(600, Math.max(1, Math.ceil(o.timeoutSec ?? 120)));
    const r = await httpJson<UnoExecResponse>(box(ctx, id, "/exec"), {
      headers: auth(ctx, guestKeys.get(id)),
      body: {
        cmd: o.cwd ? `cd '${o.cwd.replace(/'/g, "'\\''")}' && ${command}` : command,
        env: o.env,
        timeout_s,
      },
      timeoutMs: (timeout_s + 30) * 1000,
    });
    const stdout = r.stdout ?? "";
    const stderr = r.stderr ?? "";
    if (stdout) o.onStdout?.(stdout);
    if (stderr) o.onStderr?.(stderr);
    return { stdout, stderr, exitCode: r.exit_code ?? 0 };
  },

  async readFile(id, path, ctx) {
    const res = await http(`${box(ctx, id, "/files")}?path=${encodeURIComponent(path)}`, {
      headers: auth(ctx, guestKeys.get(id)),
    });
    return new Uint8Array(await res.arrayBuffer());
  },

  async writeFile(id, path, data, ctx) {
    await http(`${box(ctx, id, "/files")}?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { ...auth(ctx, guestKeys.get(id)), "content-type": "application/octet-stream" },
      raw: data,
    });
  },

  async listFiles(id, dir, ctx) {
    const r = await httpJson<UnoFileListResponse>(`${box(ctx, id, "/files/list")}?dir=${encodeURIComponent(dir)}`, {
      headers: auth(ctx, guestKeys.get(id)),
    });
    return (r.files ?? []).map((f) => {
      if (typeof f === "string") {
        const name = f.split("/").filter(Boolean).pop() ?? f;
        return { name, path: f, isDir: false };
      }
      const path = f.path ?? f.name ?? "";
      const name = f.name ?? path.split("/").filter(Boolean).pop() ?? path;
      return { name, path, size: f.size, isDir: Boolean(f.is_dir) };
    });
  },

  async kill(id, ctx) {
    try {
      await http(box(ctx, id), { method: "DELETE", headers: auth(ctx, guestKeys.get(id)) });
    } finally {
      guestKeys.delete(id);
    }
  },

  async listAlive(ctx) {
    if (!ctx.env["UNO_API_KEY"]) return [];
    const r = await httpJson<UnoSandboxListResponse | Array<{ id: number | string; status?: string }>>(
      `${base(ctx)}/api/v1/sandboxes`,
      { headers: auth(ctx) },
    );
    const items = Array.isArray(r) ? r : (r.sandboxes ?? []);
    return items.filter((s) => !["deleted", "stopped", "failed"].includes(s.status ?? "")).map((s) => String(s.id));
  },
});
