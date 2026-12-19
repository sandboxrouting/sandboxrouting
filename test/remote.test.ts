// connectRouter() against `sbr serve`: the same operations give the same answers as the router in
// this process, and the client's own transport (retries, streams, auth refresh) keeps its promises.

import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connectRouter, createServer, NoProviderAvailableError, SandboxRouterError, type RouterApi, type Auth } from "../src/index.js";
import { fakeProvider, router } from "./fake.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
});

async function serve(r: Parameters<typeof createServer>[0]) {
  const server = createServer(r, { heartbeatMs: 10 }).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((ok) => server.once("listening", ok));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function setup() {
  const p = fakeProvider({ id: "free", tier: { kind: "monthly-credit", usd: 30 } });
  return { p, ...router([p], { serverToken: "tok" }) };
}

const kinds: [string, () => Promise<{ api: RouterApi; p: ReturnType<typeof setup>["p"] }>][] = [
  ["local", async () => {
    const s = setup();
    return { api: s.router, p: s.p };
  }],
  ["remote", async () => {
    const s = setup();
    return { api: await connectRouter({ url: await serve(s.router), token: "tok" }), p: s.p };
  }],
];

describe.each(kinds)("RouterApi (%s)", (_name, make) => {
  it("creates, runs with streamed output, writes and reads files, extends and kills", async () => {
    const { api, p } = await make();
    const sbx = await api.create({ timeoutSec: 600 });
    expect(sbx.provider).toBe("free");
    expect(sbx.route.at(-1)).toMatchObject({ provider: "free", outcome: "created" });

    const seen: string[] = [];
    const r = await sbx.commands.run("echo hi", { onStdout: (d) => seen.push(d) });
    expect(r).toEqual({ stdout: `${sbx.providerSandboxId}: echo hi\n`, stderr: "", exitCode: 0 });
    expect(seen.join("")).toBe(r.stdout);
    expect((await sbx.commands.run("exit 3")).exitCode).toBe(3);

    await sbx.files.write("/work/a.txt", "hello");
    expect(await sbx.files.read("/work/a.txt")).toBe("hello");
    await expect(sbx.files.read("/work/missing")).rejects.toMatchObject({ kind: "not_found" });

    expect((await api.get(sbx.id))?.state).toBe("running");
    expect((await api.list()).map((s) => s.id)).toEqual([sbx.id]);
    const again = await api.connect(sbx.id);
    expect(again.providerSandboxId).toBe(sbx.providerSandboxId);

    await api.kill(sbx.id);
    await api.kill(sbx.id); // safe twice
    expect((await api.get(sbx.id))?.state).toBe("stopped");
    // The provider is asked each time: the ledger's "already stopped" may be wrong.
    expect(new Set(p.killed)).toEqual(new Set([sbx.providerSandboxId]));
  });

  it("plans, compares strategies and reports providers the same way", async () => {
    const { api } = await make();
    expect((await api.plan()).ordered[0]?.provider).toBe("free");
    const all = await api.planAll();
    expect(Object.keys(all)).toEqual(expect.arrayContaining(["free-first", "cheapest"]));
    expect((await api.listStrategies()).find((s) => s.active)?.name).toBe("free-first");
    expect((await api.status())[0]).toMatchObject({ id: "free", configured: true });
  });

  it("returns the box an idempotency key made", async () => {
    const { api, p } = await make();
    const a = await api.create({}, { idempotencyKey: "run-1" });
    const b = await api.create({}, { idempotencyKey: "run-1" });
    expect(b.id).toBe(a.id);
    expect(b.reused).toBe(true);
    expect(p.created).toHaveLength(1);
  });

  it("lists the sandboxes whose metadata matches every key asked for", async () => {
    const { api } = await make();
    const a = await api.create({ metadata: { "hub.job": "j1", "hub.repo": "acme/web", "odd key/&=": "a b&c" } });
    const b = await api.create({ metadata: { "hub.job": "j2", "hub.repo": "acme/web" } });
    await api.create({ metadata: { "hub.job": "j3" } });
    const ids = async (metadata: Record<string, string>, all?: boolean) => (await api.list({ metadata, ...(all ? { all } : {}) })).map((s) => s.id).sort();
    expect(await ids({ "hub.repo": "acme/web" })).toEqual([a.id, b.id].sort());
    expect(await ids({ "hub.repo": "acme/web", "hub.job": "j2" })).toEqual([b.id]);
    expect(await ids({ "odd key/&=": "a b&c" })).toEqual([a.id]);
    expect(await ids({ "hub.repo": "acme/WEB" })).toEqual([]);
    expect(await ids({ "hub.repo": "" })).toEqual([]);
    await b.kill();
    expect(await ids({ "hub.job": "j2" })).toEqual([]);
    expect(await ids({ "hub.job": "j2" }, true)).toEqual([b.id]);
  });

  it("raises the router's own errors", async () => {
    const { api } = await make();
    expect(await api.get("sbr_nope")).toBeUndefined();
    await expect(api.connect("sbr_nope")).rejects.toMatchObject({ kind: "not_found" });
    const err = await api.create({ providers: ["nobody"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoProviderAvailableError);
    await expect(api.create({ minIsolation: "steel" as never })).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("remote transport", () => {
  it("a retried environment delete whose first try landed reports deleted, not \"not found\"", async () => {
    let deletes = 0;
    let exists = true;
    // The first DELETE deletes it on the server, and its answer is lost; the retry finds nothing.
    const lossy: typeof fetch = async (_input, init) => {
      if (init?.method !== "DELETE") throw new Error("only deletes here");
      deletes++;
      const was = exists;
      exists = false;
      if (deletes === 1) throw new TypeError("fetch failed: socket hang up");
      return new Response(JSON.stringify(was ? { name: "py", deleted: true } : { error: 'environment "py" not found' }), { status: was ? 200 : 404 });
    };
    const api = await connectRouter({ url: "http://router.invalid", token: "tok", fetch: lossy, retryDelayMs: 1 });
    expect(await api.environments.delete("py")).toBe(true);
    expect(deletes).toBe(2);
    // A first answer of 404 is still "there was none".
    deletes = 1;
    const gone: typeof fetch = async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const api2 = await connectRouter({ url: "http://router.invalid", token: "tok", fetch: gone, retryDelayMs: 1 });
    expect(await api2.environments.delete("py")).toBe(false);
  });

  it("retries a create whose answer was lost, and gets the box the first try made", async () => {
    const s = setup();
    const url = await serve(s.router);
    let calls = 0;
    // The first create reaches the server, which makes the box; the answer never arrives.
    const flaky: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(input).endsWith("/v1/sandboxes") && init?.method === "POST" && calls++ === 0) {
        await res.body?.cancel();
        throw new TypeError("fetch failed: socket hang up");
      }
      return res;
    };
    const api = await connectRouter({ url, token: "tok", fetch: flaky, retryDelayMs: 1 });
    const sbx = await api.create();
    expect(s.p.created).toHaveLength(1);
    expect(sbx.reused).toBe(true);
  });

  it("waits out a create still in progress under the same key", async () => {
    const p = fakeProvider({ id: "slow", tier: { kind: "monthly-credit", usd: 30 }, createDelayMs: 50 });
    const { router: r } = router([p]);
    const api = await connectRouter({ url: await serve(r), retryDelayMs: 20 });
    const [a, b] = await Promise.all([api.create({}, { idempotencyKey: "same" }), api.create({}, { idempotencyKey: "same" })]);
    expect(b.id).toBe(a.id);
    expect(p.created).toHaveLength(1);
  });

  it("never retries a command, and treats a stream cut off before its exit line as unknown", async () => {
    const s = setup();
    const url = await serve(s.router);
    let execs = 0;
    const cut: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).endsWith("/exec")) return res;
      execs++;
      // The server's lines, minus the last one (the exit).
      const text = await res.text();
      const kept = text.split("\n").filter((l) => l && !l.includes('"exit"')).join("\n") + "\n";
      return new Response(kept, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    };
    const api = await connectRouter({ url, token: "tok", fetch: cut, retryDelayMs: 1 });
    const sbx = await api.create();
    const out: string[] = [];
    const err = await sbx.commands.run("make test", { onStdout: (d) => out.push(d) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxRouterError);
    expect((err as SandboxRouterError).message).toMatch(/unknown/);
    expect(out.join("")).toContain("make test");
    expect(execs).toBe(1);
  });

  it("refreshes a lapsed token once, then gives up", async () => {
    const s = setup();
    const url = await serve(s.router);
    let current = "old";
    let refreshes = 0;
    const auth: Auth = {
      token: async () => current,
      refresh: async () => {
        refreshes++;
        current = refreshes === 1 ? "tok" : "still-wrong";
      },
    };
    const api = await connectRouter({ url, auth });
    expect(await api.list()).toEqual([]);
    expect(refreshes).toBe(1);
    current = "wrong-again";
    await expect(api.list()).rejects.toMatchObject({ kind: "auth" });
    expect(refreshes).toBe(2);
  });

  it("needs a URL", async () => {
    await expect(connectRouter({ env: {} })).rejects.toThrow(/SBR_ROUTER_URL/);
  });
});
