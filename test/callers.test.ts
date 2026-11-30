// What a router serving several callers needs (the hosted router, CI): idempotent creates,
// owners that see only their own sandboxes, metadata the caller can't set, and exec output
// streamed while the command runs.

import { describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { createServer, defineProvider, MemoryLedger, SandboxRouter, SandboxRouterError, type ProviderAdapter } from "../src/index.js";
import { clock, fakeProvider, router } from "./fake.js";

const free = () => fakeProvider({ id: "free", tier: { kind: "monthly-credit", usd: 30 } });

function shared(providers: ProviderAdapter[], c = clock()) {
  const ledger = new MemoryLedger();
  const make = (opts: Partial<ConstructorParameters<typeof SandboxRouter>[0]> = {}) => new SandboxRouter({ providers, ledger, env: {}, now: c.now, ...opts });
  return { make, ledger, clock: c };
}

describe("idempotent create", () => {
  it("returns the sandbox a key made instead of making another", async () => {
    const p = free();
    const { router: r } = router([p]);
    const a = await r.create({}, { idempotencyKey: "run-1-step-a" });
    const b = await r.create({}, { idempotencyKey: "run-1-step-a" });
    expect(b.id).toBe(a.id);
    expect(a.reused).toBe(false);
    expect(b.reused).toBe(true);
    expect(p.created).toHaveLength(1);
  });

  it("makes one box when two creates with one key race", async () => {
    const p = fakeProvider({ id: "slow", tier: { kind: "monthly-credit", usd: 30 }, createDelayMs: 30 });
    const { router: r } = router([p]);
    const results = await Promise.allSettled([r.create({}, { idempotencyKey: "k" }), r.create({}, { idempotencyKey: "k" })]);
    expect(p.created).toHaveLength(1);
    const rejected = results.filter((x) => x.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(((rejected[0] as PromiseRejectedResult).reason as SandboxRouterError).kind).toBe("conflict");
  });

  it("makes a new sandbox once the one the key made has ended", async () => {
    const p = free();
    const { router: r } = router([p]);
    const a = await r.create({}, { idempotencyKey: "k" });
    await a.kill();
    const b = await r.create({}, { idempotencyKey: "k" });
    expect(b.id).not.toBe(a.id);
    expect(p.created).toHaveLength(2);
  });

  it("forgets a key after 24 hours", async () => {
    const p = free();
    const { router: r, clock: c } = router([p]);
    const a = await r.create({ timeoutSec: 3 * 86_400 }, { idempotencyKey: "k" });
    c.advance(25 * 3600_000);
    const b = await r.create({}, { idempotencyKey: "k" });
    expect(b.id).not.toBe(a.id);
  });

  it("keeps each owner's keys apart", async () => {
    const p = free();
    const { make } = shared([p]);
    const a = await make({ owner: { tag: "key:a" } }).create({}, { idempotencyKey: "k" });
    const b = await make({ owner: { tag: "key:b" } }).create({}, { idempotencyKey: "k" });
    expect(b.id).not.toBe(a.id);
  });

  it("refuses a malformed key", async () => {
    const { router: r } = router([free()]);
    await expect(r.create({}, { idempotencyKey: "has spaces" })).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("owners", () => {
  it("records who made a sandbox, over anything the request says", async () => {
    const { make } = shared([free()]);
    const sbx = await make({ owner: { tag: "ci:rule:42" }, stamp: { "github.run_id": "7" } }).create({
      metadata: { "github.run_id": "spoofed", mine: "yes" },
    });
    const view = await sbx.info();
    expect(view?.metadata).toMatchObject({ "sandboxrouting.owner": "ci:rule:42", "github.run_id": "7", mine: "yes" });
  });

  it("hides other owners' sandboxes from an owner that sees only its own", async () => {
    const p = free();
    const { make } = shared([p]);
    const theirs = await make({ owner: { tag: "key:a" } }).create();
    const mine = make({ owner: { tag: "ci:b", sees: (o) => o === "ci:b" } });
    expect(await mine.get(theirs.id)).toBeUndefined();
    expect(await mine.list({ all: true })).toEqual([]);
    await expect(mine.connect(theirs.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(mine.kill(theirs.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(mine.connect(`free:${theirs.providerSandboxId}`)).rejects.toMatchObject({ kind: "invalid" });
    expect(p.killed).toEqual([]);

    const own = await mine.create();
    expect((await mine.list()).map((s) => s.id)).toEqual([own.id]);
    // An owner without `sees` (the account's admin) sees both.
    expect((await make().list()).map((s) => s.id).sort()).toEqual([own.id, theirs.id].sort());
  });

  it("won't let a stamp use the router's own keys", () => {
    expect(() => new SandboxRouter({ stamp: { "sandboxrouting.owner": "x" } })).toThrow(/namespace/);
  });
});

describe("compaction age", () => {
  it("folds finished records after compactAfterDays", async () => {
    const p = free();
    const c = clock();
    const r = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, now: c.now, compactAfterDays: 3 });
    const sbx = await r.create({ timeoutSec: 60 });
    c.advance(30_000);
    await sbx.kill();
    c.advance(4 * 86_400_000);
    await r.sweep();
    const data = await r.ledger.read();
    expect(Object.keys(data.sandboxes)).toEqual([]);
    expect(Object.values(data.archivedUsd["free"] ?? {}).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });
});

/** A provider whose exec streams its output in pieces, or throws partway through. */
function streaming(): ProviderAdapter {
  return defineProvider({
    info: {
      id: "stream",
      name: "stream",
      homepage: "https://example.test",
      env: [],
      capabilities: [],
      freeTier: { tier: { kind: "monthly-credit", usd: 30 } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create() {
      return { providerSandboxId: "s1" };
    },
    async exec(_id, command, opts) {
      opts.onStdout?.("one\n");
      await new Promise((r) => setTimeout(r, 40));
      opts.onStderr?.("warn\n");
      opts.onStdout?.("two\n");
      if (command === "boom") throw Object.assign(new Error("connection reset by provider"), { status: 503 });
      return { stdout: "one\ntwo\n", stderr: "warn\n", exitCode: 3 };
    },
    async kill() {},
  });
}

async function serve(r: SandboxRouter) {
  const server = createServer(r, { heartbeatMs: 10 }).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const lines = async (res: Response) =>
  (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { t: string; d?: string; code?: number; kind?: string });

describe("REST for callers", () => {
  it("answers a retried create with the same sandbox (Idempotency-Key)", async () => {
    const p = free();
    const { router: r } = router([p]);
    const { server, base } = await serve(r);
    try {
      const post = () => fetch(`${base}/sandboxes`, { method: "POST", headers: { "idempotency-key": "run-9-1-test" }, body: "{}" });
      const first = await post();
      const again = await post();
      expect(first.status).toBe(201);
      expect(again.status).toBe(200);
      expect((await again.json()).id).toBe((await first.json()).id);
      expect(p.created).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it("refuses metadata in the router's namespace", async () => {
    const { router: r } = router([free()]);
    const { server, base } = await serve(r);
    try {
      const res = await fetch(`${base}/sandboxes`, { method: "POST", body: JSON.stringify({ metadata: { "sandboxrouting.owner": "ci:x" } }) });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/namespace/);
    } finally {
      server.close();
    }
  });

  it("streams exec output as NDJSON and ends with the exit code", async () => {
    const { router: r } = router([streaming()]);
    const { server, base } = await serve(r);
    try {
      const { id } = await (await fetch(`${base}/sandboxes`, { method: "POST", body: "{}" })).json();
      const res = await fetch(`${base}/sandboxes/${id}/exec`, { method: "POST", headers: { accept: "application/x-ndjson" }, body: JSON.stringify({ command: "make" }) });
      expect(res.headers.get("content-type")).toBe("application/x-ndjson");
      const got = await lines(res);
      expect(got.filter((l) => l.t !== "hb")).toEqual([{ t: "out", d: "one\n" }, { t: "err", d: "warn\n" }, { t: "out", d: "two\n" }, { t: "exit", code: 3 }]);
      expect(got.some((l) => l.t === "hb")).toBe(true);
    } finally {
      server.close();
    }
  });

  it("ends a stream with one error line when the provider fails mid-command", async () => {
    const { router: r } = router([streaming()]);
    const { server, base } = await serve(r);
    try {
      const { id } = await (await fetch(`${base}/sandboxes`, { method: "POST", body: "{}" })).json();
      const res = await fetch(`${base}/sandboxes/${id}/exec`, { method: "POST", headers: { accept: "application/x-ndjson" }, body: JSON.stringify({ command: "boom" }) });
      const got = (await lines(res)).filter((l) => l.t !== "hb");
      expect(got.at(-1)).toMatchObject({ t: "error", kind: "transient" });
      expect(got.filter((l) => l.t === "exit" || l.t === "error")).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it("keeps the plain JSON answer without the NDJSON accept header", async () => {
    const { router: r } = router([streaming()]);
    const { server, base } = await serve(r);
    try {
      const { id } = await (await fetch(`${base}/sandboxes`, { method: "POST", body: "{}" })).json();
      const res = await fetch(`${base}/sandboxes/${id}/exec`, { method: "POST", body: JSON.stringify({ command: "make" }) });
      expect(await res.json()).toEqual({ stdout: "one\ntwo\n", stderr: "warn\n", exitCode: 3 });
    } finally {
      server.close();
    }
  });
});
