// Modal Sandboxes: gVisor containers. Free: $30/month recurring credit (Starter), 24 h max.
// SDK: npm `modal` (gRPC; no public REST). CLI: `modal`.

import { defineProvider, loadSdk } from "./util.js";
import type { ProviderContext } from "../core/types.js";
import type { CompiledNetwork } from "../core/environments/types.js";
import { cidrs, hostNames } from "./egress.js";

type ModalSdk = typeof import("modal");
type MClient = InstanceType<ModalSdk["ModalClient"]>;
type MSandbox = Awaited<ReturnType<MClient["sandboxes"]["fromId"]>>;

let client: MClient | undefined;
const cache = new Map<string, MSandbox>();

async function modal(ctx: ProviderContext): Promise<MClient> {
  if (client) return client;
  const { ModalClient } = await loadSdk<ModalSdk>("modal", "modal");
  client = new ModalClient({ tokenId: ctx.env["MODAL_TOKEN_ID"], tokenSecret: ctx.env["MODAL_TOKEN_SECRET"] });
  return client;
}

async function get(id: string, ctx: ProviderContext): Promise<MSandbox> {
  const hit = cache.get(id);
  if (hit) return hit;
  const sbx = await (await modal(ctx)).sandboxes.fromId(id);
  cache.set(id, sbx);
  return sbx;
}

const appName = (ctx: ProviderContext) => String(ctx.options["app"] ?? "sandboxrouting");

/**
 * A compiled network policy as Modal's sandbox fields: `none` blocks the network; `limited` is an
 * allowlist of domains and CIDRs (an empty list blocks that dimension). Sent explicitly, so a box
 * never starts open by omission. Open policies send nothing (Modal has no deny list).
 */
export function modalNetwork(n: CompiledNetwork): { blockNetwork?: boolean; outboundDomainAllowlist?: string[]; outboundCidrAllowlist?: string[] } {
  if (n.mode === "none") return { blockNetwork: true };
  if (n.mode === "open") return {};
  return { outboundDomainAllowlist: hostNames(n.allow), outboundCidrAllowlist: cidrs(n.allow, { v4: true }) };
}

export const modalProvider = defineProvider({
  info: {
    id: "modal",
    name: "Modal",
    homepage: "https://modal.com",
    env: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
    sdkPackage: "modal",
    capabilities: ["customImage", "ports", "fileList", "gpu", "snapshot"],
    isolation: "gvisor",
    maxTimeoutSec: 24 * 3600,
    freeTier: {
      tier: { kind: "monthly-credit", usd: 30 },
      concurrency: 100,
      maxLifetimeSec: 24 * 3600,
      notes: "Starter: $30 of compute every month; unused credit does not roll over.",
      source: "https://modal.com/pricing",
      checked: "2026-11-11",
    },
    pricing: {
      // Sandboxes bill per physical core (2 vCPU) at $0.00003942/s.
      vcpuSecondUsd: 0.00003942 / 2,
      gibSecondUsd: 0.00000667,
      defaultCpu: 2,
      defaultMemoryMiB: 2048,
      source: "https://modal.com/pricing",
    },
    surfaces: { sdk: ["modal (npm)", "modal (PyPI)"], cli: "modal" },
    prepareVersion: "1",
    // blockNetwork / outboundDomainAllowlist / outboundCidrAllowlist on create (modal 0.11), and
    // Sandbox.updateNetworkPolicy on a running one. The domain list has no ports; enforced outside
    // the gVisor sandbox.
    egress: {
      control: "allowlist",
      match: ["host", "ip", "cidr4"],
      setAt: "create",
      // setNetwork can't read the policy back: the API only accepts it.
      liveUpdate: "unconfirmed",
      enforced: "outside",
      refused: { wildcard: "modal's *. domain wildcards aren't documented to exclude the apex" },
      source: "https://modal.com/docs/guide/sandbox-networking (npm modal 0.11.1 SandboxCreateParams, SandboxUpdateNetworkPolicyParams)",
      checked: "2026-12-19",
    },
  },

  async create(spec, ctx) {
    const m = await modal(ctx);
    const app = await m.apps.fromName(appName(ctx), { createIfMissing: true });
    // A prepared environment starts from the filesystem snapshot of its build box, an Image.
    const image = spec.prepared
      ? await m.images.fromId(spec.prepared.ref)
      : spec.nativeTemplate
      ? await m.images.fromName(spec.nativeTemplate)
      : m.images.fromRegistry(spec.image ?? String(ctx.options["image"] ?? "python:3.12-slim"));
    const ports = (ctx.options["ports"] as number[] | undefined) ?? [];
    const sbx = await m.sandboxes.create(app, image, {
      cpu: spec.cpu / 2, // Modal sizes in physical cores
      memoryMiB: spec.memoryMiB,
      timeoutMs: spec.timeoutSec * 1000,
      env: spec.env,
      encryptedPorts: ports.length ? ports : undefined,
      regions: spec.region ? [spec.region] : undefined,
      ...(spec.compiledNetwork ? modalNetwork(spec.compiledNetwork) : {}),
    });
    await sbx.setTags(spec.metadata).catch(() => undefined);
    cache.set(sbx.sandboxId, sbx);
    return { providerSandboxId: sbx.sandboxId };
  },

  async exec(id, command, o, ctx) {
    const sbx = await get(id, ctx);
    const p = await sbx.exec(["sh", "-c", command], {
      workdir: o.cwd,
      env: o.env,
      timeoutMs: o.timeoutSec ? o.timeoutSec * 1000 : undefined,
    });
    const [stdout, stderr] = await Promise.all([p.stdout.readText(), p.stderr.readText()]);
    const exitCode = await p.wait();
    if (stdout) o.onStdout?.(stdout);
    if (stderr) o.onStderr?.(stderr);
    return { stdout, stderr, exitCode };
  },

  async readFile(id, path, ctx) {
    return (await get(id, ctx)).filesystem.readBytes(path);
  },

  async writeFile(id, path, data, ctx) {
    await (await get(id, ctx)).filesystem.writeBytes(data, path);
  },

  async listFiles(id, path, ctx) {
    const items = await (await get(id, ctx)).filesystem.listFiles(path);
    return items.map((f) => ({ name: f.name, path: f.path, isDir: f.type === "directory", size: f.size }));
  },

  async getUrl(id, port, ctx) {
    const tunnels = await (await get(id, ctx)).tunnels();
    const t = tunnels[port];
    if (!t) throw new Error(`port ${port} is not exposed; set providers.modal.options.ports`);
    return t.url;
  },

  async setNetwork(id, n, ctx) {
    // Both dimensions, always: an empty list blocks that dimension. Open has no exact form (no deny list).
    if (n.mode === "open") throw new Error("modal can't reopen a sandbox's network exactly");
    const m = modalNetwork(n);
    await (await get(id, ctx)).updateNetworkPolicy({ outboundDomainAllowlist: m.outboundDomainAllowlist ?? [], outboundCidrAllowlist: m.outboundCidrAllowlist ?? [] });
  },

  async kill(id, ctx) {
    const sbx = await get(id, ctx);
    cache.delete(id);
    await sbx.terminate();
  },

  async listAlive(ctx) {
    const ids: string[] = [];
    for await (const s of (await modal(ctx)).sandboxes.list()) ids.push(s.sandboxId);
    return ids;
  },

  // Preparation: `sandbox.snapshotFilesystem({ttlMs})` makes an Image of the box's filesystem,
  // started from by id. Images can't be listed by name, so there is no listPrepared: each lives
  // `ttlMs` (default 30 days, `options.preparedTtlMs`), which is how one a crash left behind goes,
  // and the router rebuilds one that expired.
  async snapshotForReuse(id, _name, ctx) {
    const ttlMs = Number(ctx.options["preparedTtlMs"] ?? 30 * 86400_000);
    const image = await (await get(id, ctx)).snapshotFilesystem({ timeoutMs: 600_000, ttlMs });
    return { ref: image.imageId, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
  },

  async deletePrepared(ref, ctx) {
    try {
      await (await modal(ctx)).images.delete(ref);
    } catch (err) {
      if (!/not.?found/i.test(String((err as Error)?.message ?? err))) throw err;
    }
  },
});
