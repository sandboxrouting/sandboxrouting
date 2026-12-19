// Preparation on the API providers, against local stand-ins that speak each provider's wire format:
// the requests each adapter makes to take an artifact of a box, list and delete artifacts, and
// start a box from one (docs/environments.md, "Preparation"). Docker's is tested on real Docker in
// environments-builds-docker.test.ts.
import { describe, expect, it, vi } from "vitest";
import { mock, type Reply, type Req } from "./restmock.js";
import { daytonaProvider } from "../src/providers/daytona.js";
import { morphProvider } from "../src/providers/morph.js";
import { freestyleProvider } from "../src/providers/freestyle.js";
import { togetherProvider } from "../src/providers/together.js";
import { vercelProvider } from "../src/providers/vercel.js";
import { blaxelProvider } from "../src/providers/blaxel.js";
import { koyebProvider } from "../src/providers/koyeb.js";
import { tensorlakeProvider } from "../src/providers/tensorlake.js";
import { upstashProvider } from "../src/providers/upstash.js";
import { renderProvider } from "../src/providers/render.js";
import { e2bProvider } from "../src/providers/e2b.js";
import { modalProvider } from "../src/providers/modal.js";
import type { ProviderAdapter, ResolvedSpec } from "../src/index.js";

const modalCalls: unknown[][] = [];
vi.mock("modal", () => {
  class ModalClient {
    apps = { fromName: async (name: string) => ({ name }) };
    images = {
      fromId: async (id: string) => (modalCalls.push(["images.fromId", id]), { imageId: id }),
      fromName: async (name: string) => ({ imageId: name }),
      fromRegistry: (tag: string) => ({ imageId: tag }),
      delete: async (id: string) => {
        modalCalls.push(["images.delete", id]);
        if (id === "im-gone") throw new Error(`Image im-gone not found`);
      },
    };
    sandboxes = {
      create: async (_app: unknown, image: { imageId: string }, params: unknown) => {
        modalCalls.push(["sandboxes.create", image.imageId, params]);
        return { sandboxId: "sb-new", setTags: async () => undefined };
      },
      fromId: async (id: string) => ({
        sandboxId: id,
        snapshotFilesystem: async (params: unknown) => (modalCalls.push(["snapshotFilesystem", id, params]), { imageId: "im-1" }),
      }),
    };
  }
  return { ModalClient };
});

interface Call {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

/** A stand-in that records each request (its JSON body parsed) and answers from `routes`. */
async function server(routes: (r: Req, calls: Call[]) => Reply | undefined) {
  const calls: Call[] = [];
  const m = await mock((r) => {
    let body: unknown;
    try {
      body = r.body.length ? r.json() : undefined;
    } catch {
      body = r.body.toString();
    }
    calls.push({ method: r.method, path: r.path, query: r.query.toString(), body });
    return routes(r, calls);
  });
  return { url: m.url, calls };
}

const spec = (prepared: string, extra: Partial<ResolvedSpec> = {}): ResolvedSpec => ({
  cpu: 1,
  memoryMiB: 1024,
  timeoutSec: 600,
  env: { A: "1" },
  metadata: { "sandboxrouting.id": "sbx_prepared1" },
  prepared: { ref: prepared },
  ...extra,
});

const ctxFor = (env: Record<string, string>) => ({ env, options: { pollMs: 1 } });
const p = (a: ProviderAdapter) => a as Required<Pick<ProviderAdapter, "create">> & ProviderAdapter;

describe("preparation on API providers", () => {
  it("every adapter with preparation has a version and a way to make and delete artifacts", () => {
    const all = [daytonaProvider, morphProvider, freestyleProvider, togetherProvider, vercelProvider, blaxelProvider, koyebProvider, tensorlakeProvider, upstashProvider, renderProvider, e2bProvider, modalProvider];
    for (const a of all as ProviderAdapter[]) {
      expect(a.info.prepareVersion, a.info.id).toBe("1");
      expect(a.snapshotForReuse ?? a.buildPrepared, a.info.id).toBeTypeOf("function");
      expect(a.deletePrepared, a.info.id).toBeTypeOf("function");
    }
  });

  it("daytona: snapshot by name, wait for active, list and delete by id, create from the name", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/sandbox/sb1/snapshot") return { json: { id: "sb1", state: "snapshotting" } };
      if (r.method === "GET" && r.path === "/sandbox/sb1") return { json: { id: "sb1", state: "started" } };
      if (r.method === "GET" && r.path === "/snapshots") {
        const name = r.query.get("name");
        if (name === "sbr-web-abc") return { json: { items: [{ id: "s-1", name, state: polls++ ? "active" : "pending" }], totalPages: 1 } };
        if (name === "sbr-") return { json: { items: [{ id: "s-2", name: "sbr-a" }, { id: "s-3", name: "x-sbr-b" }], totalPages: 1 } };
        if (name === "sbr-a") return { json: { items: [{ id: "s-9", name: "sbr-a" }, { id: "s-10", name: "sbr-ab" }], totalPages: 1 } };
      }
      if (r.method === "DELETE" && r.path === "/snapshots/s-9") return { status: 404, json: {} };
      if (r.method === "POST" && r.path === "/sandbox") return { json: { id: "sb2", state: "started", toolboxProxyUrl: "http://tb" } };
      return undefined;
    });
    const ctx = ctxFor({ DAYTONA_API_URL: s.url, DAYTONA_API_KEY: "k" });
    expect(await daytonaProvider.snapshotForReuse!("sb1", "sbr-web-abc", ctx)).toEqual({ ref: "sbr-web-abc" });
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/sandbox/sb1/snapshot", body: { name: "sbr-web-abc" } });
    expect(s.calls.filter((c) => c.path === "/snapshots").map((c) => c.query)).toEqual(["page=1&limit=100&name=sbr-web-abc", "page=1&limit=100&name=sbr-web-abc"]);
    expect(await daytonaProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "sbr-a", name: "sbr-a" }]);
    await daytonaProvider.deletePrepared!("sbr-a", ctx); // 404: already gone
    expect(s.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/snapshots/s-9"]);
    await p(daytonaProvider).create(spec("sbr-web-abc", { image: "node:22" }), ctx);
    const create = s.calls.find((c) => c.path === "/sandbox" && c.method === "POST")!;
    expect(create.body).toMatchObject({ snapshot: "sbr-web-abc", env: { A: "1" } });
    expect(create.body).not.toHaveProperty("buildInfo");
  });

  it("morph: snapshot an instance with the name in metadata, list by that key, boot from the id", async () => {
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/instance/i1/snapshot") return { json: { id: "snap_1" } };
      if (r.method === "GET" && r.path === "/snapshot")
        return { json: { data: [{ id: "snap_1", metadata: { "sandboxrouting.prepared": "sbr-web-abc" } }, { id: "snap_base", digest: "sbr-morphvm-minimal:1:1024", metadata: {} }] } };
      if (r.method === "DELETE" && r.path === "/snapshot/snap_1") return { json: {} };
      if (r.method === "POST" && r.path === "/instance") return { json: { id: "i2", status: "ready", spec: { vcpus: 1, memory: 4096 } } };
      return undefined;
    });
    const ctx = ctxFor({ MORPH_BASE_URL: s.url, MORPH_API_KEY: "k" });
    expect(await morphProvider.snapshotForReuse!("i1", "sbr-web-abc", ctx)).toEqual({ ref: "snap_1" });
    expect(s.calls[0]).toMatchObject({ query: "digest=sbr-web-abc", body: { metadata: { "sandboxrouting.prepared": "sbr-web-abc" } } });
    expect(await morphProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "snap_1", name: "sbr-web-abc" }]);
    await morphProvider.deletePrepared!("snap_1", ctx);
    await p(morphProvider).create(spec("snap_1"), ctx);
    expect(s.calls.find((c) => c.path === "/instance" && c.method === "POST")!.query).toBe("snapshot_id=snap_1");
    // No base snapshot is made for a prepared box.
    expect(s.calls.some((c) => c.method === "POST" && c.path === "/snapshot")).toBe(false);
  });

  it("freestyle: snapshot with the name as slug, list by slug, boot from the id", async () => {
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/v5/vms/vm1/snapshot") return { json: { snapshotId: "sn_1", sourceVmId: "vm1", snapshot: {} } };
      if (r.method === "GET" && r.path === "/v5/snapshots") return { json: { snapshots: [{ id: "sn_1", slug: "sbr-web-abc" }, { id: "sn_2", slug: null }, { id: "sn_3", slug: "mine" }], totalCount: 3 } };
      if (r.method === "DELETE" && r.path === "/v5/snapshots/sn_1") return { status: 404, json: { code: "NOT_FOUND" } };
      if (r.method === "POST" && r.path === "/v5/vms") return { json: { id: "vm2" } };
      return undefined;
    });
    const ctx = ctxFor({ FREESTYLE_API_URL: s.url, FREESTYLE_API_KEY: "k" });
    expect(await freestyleProvider.snapshotForReuse!("vm1", "sbr-web-abc", ctx)).toEqual({ ref: "sn_1" });
    expect(s.calls[0]!.body).toEqual({ slug: "sbr-web-abc", displayName: "sbr-web-abc" });
    expect(await freestyleProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "sn_1", name: "sbr-web-abc" }]);
    expect(s.calls.find((c) => c.path === "/v5/snapshots")!.query).toBe("limit=100&offset=0");
    await freestyleProvider.deletePrepared!("sn_1", ctx);
    await p(freestyleProvider).create(spec("sn_1"), ctx);
    expect(s.calls.find((c) => c.path === "/v5/vms" && c.method === "POST")!.body).toMatchObject({ snapshotId: "sn_1" });
  });

  it("together: terminate with a snapshot aliased and tagged by name, retire to delete, boot from the id", async () => {
    let terminated = false;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/v1/sandboxes/sb1/terminate") {
        if (terminated) return { status: 409, json: { error: "already terminated" } };
        terminated = true;
        return { json: {} };
      }
      if (r.method === "POST" && r.path === "/v1/sandboxes/sb1/wait") return { json: { id: "sb1", status: "terminated" } };
      if (r.method === "GET" && r.path === "/v1/snapshots/@sbr-web-abc") return { json: { id: "uuid-1", byte_size: 1234 } };
      if (r.method === "GET" && r.path === "/v1/snapshots")
        return { json: { data: [{ id: "uuid-1", tags: { "sandboxrouting.prepared": "sbr-web-abc" } }, { id: "uuid-2", tags: {} }], next_cursor: null } };
      if (r.method === "POST" && r.path === "/v1/snapshots/uuid-1/retire") return { json: { id: "uuid-1" } };
      if (r.method === "POST" && r.path === "/v1/sandboxes") return { status: 400, json: { error: "stop here" } };
      return undefined;
    });
    const ctx = ctxFor({ TOGETHER_BASE_URL: s.url, TOGETHER_API_KEY: "k" });
    expect(await togetherProvider.snapshotForReuse!("sb1", "sbr-web-abc", ctx)).toEqual({ ref: "uuid-1", bytes: 1234 });
    expect(s.calls[0]!.body).toEqual({ snapshot: { memory: false, aliases: ["sbr-web-abc"], tags: { "sandboxrouting.prepared": "sbr-web-abc" } } });
    // The router kills the build box afterwards: already terminated is not an error.
    await togetherProvider.kill("sb1", ctx);
    expect(await togetherProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "uuid-1", name: "sbr-web-abc" }]);
    expect(s.calls.find((c) => c.path === "/v1/snapshots" && c.method === "GET")!.query).toBe("limit=100&exclude_retired=true");
    await togetherProvider.deletePrepared!("uuid-1", ctx);
    await expect(p(togetherProvider).create(spec("uuid-1"), ctx)).rejects.toThrow();
    const create = s.calls.find((c) => c.path === "/v1/sandboxes" && c.method === "POST")!;
    expect(create.body).toMatchObject({ snapshot_id: "uuid-1" });
    expect(create.body).not.toHaveProperty("snapshot_alias");
  });

  it("vercel: snapshot the session with an expiration, delete, create from the snapshot on /v3", async () => {
    const s = await server((r) => {
      if (r.method === "GET" && r.path === "/v2/sandboxes/sbx-1") return { json: { sandbox: { name: "sbx-1" }, session: { id: "sess1" } } };
      if (r.method === "POST" && r.path === "/v2/sandboxes/sessions/sess1/snapshot")
        return { json: { snapshot: { id: "snap_1", sizeBytes: 99, expiresAt: Date.UTC(2027, 0, 1) }, session: {} } };
      if (r.method === "DELETE" && r.path === "/v2/sandboxes/snapshots/snap_1") return { status: 404, json: {} };
      if (r.method === "POST" && r.path === "/v3/sandboxes") return { json: { sandbox: { name: "sbx-2" }, session: { id: "sess2" } } };
      return undefined;
    });
    const ctx = ctxFor({ VERCEL_SANDBOX_API_URL: s.url, VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "team", VERCEL_PROJECT_ID: "prj" });
    expect(await vercelProvider.snapshotForReuse!("sbx-1", "sbr-web-abc", ctx)).toEqual({ ref: "snap_1", bytes: 99, expiresAt: "2027-01-01T00:00:00.000Z" });
    expect(s.calls.find((c) => c.path.endsWith("/snapshot"))!.body).toEqual({ expiration: 14 * 86400_000 });
    await vercelProvider.deletePrepared!("snap_1", ctx);
    await p(vercelProvider).create(spec("snap_1", { image: "node:22" }), ctx);
    const create = s.calls.find((c) => c.path === "/v3/sandboxes")!;
    expect(create.body).toMatchObject({ source: { type: "snapshot", snapshotId: "snap_1" }, env: { A: "1" } });
    expect(create.body).not.toHaveProperty("image");
    expect(create.body).not.toHaveProperty("runtime");
  });

  it("blaxel: workspace snapshot polled until ready, list by name, fork a sandbox from it", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/snapshots") return { json: { id: "snp-1", name: "sbr-web-abc", status: "pending" } };
      if (r.method === "GET" && r.path === "/snapshots/snp-1") return { json: { id: "snp-1", name: "sbr-web-abc", status: polls++ ? "ready" : "pending" } };
      if (r.method === "GET" && r.path === "/snapshots") {
        if (!r.query.get("cursor")) return { json: { data: [{ id: "snp-1", name: "sbr-web-abc" }], meta: { nextCursor: "c2" } } };
        return { json: { data: [{ id: "snp-2", name: "theirs" }], meta: {} } };
      }
      if (r.method === "DELETE" && r.path === "/snapshots/snp-1") return { json: {} };
      if (r.method === "POST" && r.path === "/snapshots/snp-1/fork") return { json: { name: r.json().targetName, type: "sandbox" } };
      if (r.method === "GET" && r.path.startsWith("/sandboxes/sbr-")) return { json: { metadata: { name: r.path.split("/")[2], url: "http://run" }, status: "DEPLOYED" } };
      return undefined;
    });
    const ctx = ctxFor({ BL_API_URL: s.url, BL_API_KEY: "k", BL_WORKSPACE: "ws" });
    expect(await blaxelProvider.snapshotForReuse!("sbr-build", "sbr-web-abc", ctx)).toEqual({ ref: "snp-1" });
    expect(s.calls[0]!.body).toEqual({ name: "sbr-web-abc", source: { name: "sbr-build", kind: "sandbox" } });
    expect(await blaxelProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "snp-1", name: "sbr-web-abc" }]);
    await blaxelProvider.deletePrepared!("snp-1", ctx);
    const created = await p(blaxelProvider).create(spec("snp-1"), ctx);
    const fork = s.calls.find((c) => c.path === "/snapshots/snp-1/fork")!;
    expect(fork.body).toMatchObject({ targetType: "sandbox", envs: [{ name: "A", value: "1" }] });
    expect(created.providerSandboxId).toBe((fork.body as { targetName: string }).targetName);
    expect(s.calls.some((c) => c.method === "POST" && c.path === "/sandboxes")).toBe(false);
  });

  it("koyeb: filesystem snapshot of the service's instance, polled until available; create names it", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "GET" && r.path === "/v1/instances") return { json: { instances: [{ id: "inst-1" }] } };
      if (r.method === "POST" && r.path === "/v1/instance_snapshots") return { json: { instance_snapshot: { id: "is-1", status: "INSTANCE_SNAPSHOT_STATUS_CREATING" } } };
      if (r.method === "GET" && r.path === "/v1/instance_snapshots/is-1")
        return { json: { instance_snapshot: { id: "is-1", status: polls++ ? "INSTANCE_SNAPSHOT_STATUS_AVAILABLE" : "INSTANCE_SNAPSHOT_STATUS_CREATING" } } };
      if (r.method === "GET" && r.path === "/v1/instance_snapshots")
        return { json: { instance_snapshots: [{ id: "is-1", name: "sbr-web-abc" }, { id: "is-2", name: "other" }], has_next: false } };
      if (r.method === "DELETE" && r.path === "/v1/instance_snapshots/is-1") return { json: {} };
      if (r.method === "POST" && r.path === "/v1/apps") return { json: { app: { id: "app-1" } } };
      if (r.method === "POST" && r.path === "/v1/services") return { status: 400, json: { error: "stop here" } };
      if (r.method === "DELETE" && r.path === "/v1/apps/app-1") return { json: {} };
      return undefined;
    });
    const ctx = ctxFor({ KOYEB_API_HOST: s.url, KOYEB_API_TOKEN: "k" });
    expect(await koyebProvider.snapshotForReuse!("svc-1", "sbr-web-abc", ctx)).toEqual({ ref: "is-1" });
    const instances = s.calls.find((c) => c.path === "/v1/instances")!;
    expect(instances.query).toBe("service_id=svc-1&limit=1&statuses=HEALTHY&statuses=STARTING&statuses=ALLOCATING");
    expect(s.calls.find((c) => c.method === "POST" && c.path === "/v1/instance_snapshots")!.body).toEqual({ instance_id: "inst-1", name: "sbr-web-abc", type: "INSTANCE_SNAPSHOT_TYPE_FILESYSTEM" });
    expect(await koyebProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "is-1", name: "sbr-web-abc" }]);
    await koyebProvider.deletePrepared!("is-1", ctx);
    await expect(p(koyebProvider).create(spec("is-1"), ctx)).rejects.toThrow();
    expect(s.calls.find((c) => c.path === "/v1/services")!.body).toMatchObject({ app_id: "app-1", instance_snapshot_id: "is-1", definition: { type: "SANDBOX" } });
  });

  it("tensorlake: filesystem snapshot polled until local_ready; create restores it", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/sandboxes/sb1/snapshot") return { json: { snapshot_id: "tl-1", status: "in_progress" } };
      if (r.method === "GET" && r.path === "/snapshots/tl-1") return { json: { snapshot_id: "tl-1", status: polls++ ? "local_ready" : "in_progress" } };
      if (r.method === "DELETE" && r.path === "/snapshots/tl-1") return { status: 404, json: {} };
      if (r.method === "POST" && r.path === "/sandboxes") return { json: { sandbox_id: "sb2", status: "running" } };
      if (r.method === "PUT" || r.path.includes("/files")) return { json: {} };
      return undefined;
    });
    const ctx = ctxFor({ TENSORLAKE_API_URL: s.url, TENSORLAKE_API_KEY: "k" });
    expect(await tensorlakeProvider.snapshotForReuse!("sb1", "sbr-web-abc", ctx)).toEqual({ ref: "tl-1" });
    expect(s.calls[0]!.body).toEqual({ snapshot_type: "filesystem" });
    await tensorlakeProvider.deletePrepared!("tl-1", ctx);
    await p(tensorlakeProvider)
      .create(spec("tl-1", { env: {} }), ctx)
      .catch(() => undefined);
    const create = s.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!;
    expect(create.body).toMatchObject({ snapshot_id: "tl-1", wait: true });
    expect(create.body).not.toHaveProperty("image");
  });

  it("upstash: box snapshot polled through the box's list; restore gives the network policy explicitly", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/v2/box/b1/snapshots") return { json: { id: "snap-1", status: "creating" } };
      if (r.method === "GET" && r.path === "/v2/box/b1/snapshots") return { json: { snapshots: [{ id: "snap-1", status: polls++ ? "ready" : "creating" }] } };
      if (r.method === "DELETE" && r.path === "/v2/box/snapshots") return { json: { deleted: 1 } };
      if (r.method === "POST" && r.path === "/v2/box/from-snapshot") return { json: { id: "b2" } };
      return undefined;
    });
    const ctx = ctxFor({ UPSTASH_BOX_BASE_URL: s.url, UPSTASH_BOX_API_KEY: "k" });
    expect(await upstashProvider.snapshotForReuse!("b1", "sbr-web-abc", ctx)).toEqual({ ref: "snap-1" });
    expect(s.calls[0]!.body).toEqual({ name: "sbr-web-abc" });
    await upstashProvider.deletePrepared!("snap-1", ctx);
    expect(s.calls.find((c) => c.method === "DELETE")!.body).toEqual({ ids: ["snap-1"] });
    await p(upstashProvider).create(spec("snap-1"), ctx);
    expect(s.calls.find((c) => c.path === "/v2/box/from-snapshot")!.body).toMatchObject({
      snapshot_id: "snap-1",
      ephemeral: true,
      env_vars: { A: "1" },
      network_policy: { mode: "allow-all" },
    });
  });

  it("render: filesystem snapshot kept until deleted; refs carry the group; a box from it gets its network policy", async () => {
    let polls = 0;
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/sandboxes/sb1/snapshots") return { json: { id: "snp-1", sandboxGroupId: "grp-1", name: "sbr-web-abc", status: "creating" } };
      if (r.method === "GET" && r.path === "/sandbox-groups/grp-1/snapshots/snp-1") return { json: { id: "snp-1", sandboxGroupId: "grp-1", status: polls++ ? "available" : "creating" } };
      if (r.method === "GET" && r.path === "/sandbox-groups") return { json: [{ sandboxGroup: { id: "grp-1" }, cursor: "c1" }] };
      if (r.method === "GET" && r.path === "/sandbox-groups/grp-1/snapshots")
        return { json: [{ snapshot: { id: "snp-1", sandboxGroupId: "grp-1", name: "sbr-web-abc", status: "available" }, cursor: "a" }, { snapshot: { id: "snp-2", sandboxGroupId: "grp-1", name: null, status: "available" }, cursor: "b" }] };
      if (r.method === "DELETE" && r.path === "/sandbox-groups/grp-1/snapshots/snp-1") return { status: 204, raw: "" };
      if (r.method === "POST" && r.path === "/sandboxes") return { json: { id: "sb2", status: "running" } };
      return undefined;
    });
    const ctx = ctxFor({ RENDER_API_URL: s.url, RENDER_API_KEY: "k", RENDER_WORKSPACE_ID: "tea-1" });
    expect(await renderProvider.snapshotForReuse!("sb1", "sbr-web-abc", ctx)).toEqual({ ref: "grp-1/snp-1" });
    expect(s.calls[0]).toMatchObject({ query: "ownerId=tea-1", body: { kind: "filesystem", name: "sbr-web-abc", ttlSeconds: 0 } });
    expect(await renderProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "grp-1/snp-1", name: "sbr-web-abc" }]);
    await renderProvider.deletePrepared!("grp-1/snp-1", ctx);
    expect(s.calls.find((c) => c.method === "DELETE")!.query).toBe("ownerId=tea-1");
    await p(renderProvider).create(spec("grp-1/snp-1"), ctx);
    const create = s.calls.find((c) => c.path === "/sandboxes" && c.method === "POST")!;
    expect(create.body).toMatchObject({ snapshotId: "snp-1", sandboxGroupId: "grp-1", networkPolicy: { type: "allow-all" }, timeoutSeconds: 600, idleTimeoutSeconds: 0 });
    expect(create.body).not.toHaveProperty("buildName");
  });

  it("e2b: snapshot template from the sandbox, list strips namespace and tag, create names the snapshot", async () => {
    const s = await server((r) => {
      if (r.method === "POST" && r.path === "/sandboxes/sb1/snapshots") return { status: 201, json: { snapshotID: "tpl-1", names: ["team/sbr-web-abc:default"] } };
      if (r.method === "GET" && r.path === "/snapshots") {
        if (!r.query.get("nextToken")) return { json: [{ snapshotID: "tpl-1", names: ["team/sbr-web-abc:default"] }], headers: { "x-next-token": "n2" } };
        return { json: [{ snapshotID: "tpl-2", names: ["team/mine:default"] }] };
      }
      if (r.method === "DELETE" && r.path === "/templates/tpl-1") return { status: 404, json: {} };
      if (r.method === "POST" && r.path === "/v2/sandboxes") return { status: 400, json: { message: "stop here" } };
      return undefined;
    });
    const ctx = ctxFor({ E2B_API_URL: s.url, E2B_API_KEY: "k" });
    expect(await e2bProvider.snapshotForReuse!("sb1", "sbr-web-abc", ctx)).toEqual({ ref: "tpl-1" });
    expect(s.calls[0]!.body).toEqual({ name: "sbr-web-abc" });
    expect(await e2bProvider.listPrepared!("sbr-", ctx)).toEqual([{ ref: "tpl-1", name: "sbr-web-abc" }]);
    expect(s.calls.filter((c) => c.path === "/snapshots").map((c) => c.query)).toEqual(["limit=100", "limit=100&nextToken=n2"]);
    await e2bProvider.deletePrepared!("tpl-1", ctx);
    await expect(p(e2bProvider).create(spec("tpl-1"), ctx)).rejects.toThrow();
    expect(s.calls.find((c) => c.path === "/v2/sandboxes")!.body).toMatchObject({ templateID: "tpl-1" });
  });

  it("modal: snapshotFilesystem with a lifetime, images.delete, create from the image id", async () => {
    modalCalls.length = 0;
    const ctx = ctxFor({ MODAL_TOKEN_ID: "a", MODAL_TOKEN_SECRET: "b" });
    const r = await modalProvider.snapshotForReuse!("sb-1", "sbr-web-abc", ctx);
    expect(r.ref).toBe("im-1");
    expect(Date.parse(r.expiresAt!)).toBeGreaterThan(Date.now() + 29 * 86400_000);
    expect(modalCalls[0]).toEqual(["snapshotFilesystem", "sb-1", { timeoutMs: 600_000, ttlMs: 30 * 86400_000 }]);
    await modalProvider.deletePrepared!("im-1", ctx);
    await modalProvider.deletePrepared!("im-gone", ctx); // already gone
    await p(modalProvider).create(spec("im-1", { image: "python:3.12" }), ctx);
    expect(modalCalls).toContainEqual(["images.fromId", "im-1"]);
    expect(modalCalls.find((c) => c[0] === "sandboxes.create")![1]).toBe("im-1");
  });
});
