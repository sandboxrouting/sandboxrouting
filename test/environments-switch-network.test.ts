// Switching a running box's network (Claude's "network only" switch): router.switchNetwork, the
// `networkSwitched` event, who may widen (a person: SDK, CLI, REST with restWrites; an agent over MCP
// only narrows), and the guard in the write. Fake adapters first, then real Docker (its egress proxy
// takes the new policy live), reaching only servers in this process.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  connectRouter,
  createMcpServer,
  createServer,
  defineProvider,
  dockerProvider,
  MemoryEnvironmentStore,
  MemoryLedger,
  SandboxRouter,
  widerNetwork,
  type CompiledNetwork,
  type EnvironmentSpec,
  type ProviderAdapter,
  type ProviderEgress,
} from "../src/index.js";
import { transition, type SandboxRecord } from "../src/core/state.js";

const EGRESS: ProviderEgress = { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], denylist: ["host", "ip", "cidr4"], setAt: "create", liveUpdate: true, enforced: "outside", dnsWithAllowlist: "allowed" };

function fake(id = "p", o: { egress?: ProviderEgress; live?: boolean; onSet?: (n: CompiledNetwork) => Promise<void> | void } = {}) {
  const calls: { id: string; network: CompiledNetwork }[] = [];
  let n = 0;
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id,
      name: id,
      homepage: "https://example.com",
      env: [],
      capabilities: [],
      isolation: "microvm",
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      egress: o.egress ?? { ...EGRESS, liveUpdate: o.live ?? true },
    },
    create: async () => ({ providerSandboxId: `${id}-${++n}` }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    kill: async () => undefined,
    ...(o.live === false ? {} : {
      setNetwork: async (psid: string, network: CompiledNetwork) => {
        calls.push({ id: psid, network });
        await o.onSet?.(network);
      },
    }),
  });
  return { adapter, calls };
}

const ENVS: EnvironmentSpec[] = [
  { name: "wide", network: { mode: "limited", allow: ["a.example", "b.example"] } },
  { name: "narrow", network: { mode: "limited", allow: ["a.example"] } },
  { name: "offline", network: { mode: "none" } },
  { name: "open", network: { mode: "open" } },
  { name: "guarded", network: { mode: "open", deny: ["evil.example"] } },
  { name: "wild", network: { mode: "limited", allow: ["*.corp.example"] } },
];

function router(adapters: ProviderAdapter[], config: object = {}) {
  return new SandboxRouter({
    providers: adapters,
    ledger: new MemoryLedger(),
    env: {},
    environments: new MemoryEnvironmentStore(ENVS),
    config: { providers: Object.fromEntries(adapters.map((a) => [a.info.id, { freeTier: { kind: "unlimited" } }])), ...config },
  });
}

describe("widerNetwork", () => {
  it("a target is wider when it reaches anything the current network doesn't", () => {
    const L = (...allow: string[]) => ({ mode: "limited" as const, allow });
    expect(widerNetwork(L("a.example", "b.example"), L("a.example"))).toBeUndefined();
    expect(widerNetwork(L("a.example"), L("a.example", "b.example"))).toMatch(/b\.example.* isn't allowed/);
    expect(widerNetwork(L("a.example"), { mode: "none" })).toBeUndefined();
    expect(widerNetwork({ mode: "none" }, L("a.example"))).toMatch(/wider/);
    expect(widerNetwork({ mode: "open" }, L("x.example"))).toBeUndefined();
    expect(widerNetwork(L("a.example"), { mode: "open" })).toMatch(/wider/);
    // The current deny list must still be refused.
    expect(widerNetwork({ mode: "open", deny: ["evil.example"] }, { mode: "open" })).toMatch(/evil\.example.*wouldn't deny it/);
    expect(widerNetwork({ mode: "open", deny: ["evil.example"] }, { mode: "open", deny: ["evil.example", "x.example"] })).toBeUndefined();
    expect(widerNetwork({ mode: "open", deny: ["evil.example"] }, L("a.example"))).toBeUndefined();
    expect(widerNetwork({ mode: "open", deny: ["evil.corp.example"] }, L("*.corp.example"))).toMatch(/evil\.corp\.example/);
    expect(widerNetwork(L("a.example"), { mode: "limited", allow: ["a.example"], dns: true }, undefined)).toBeUndefined();
    expect(widerNetwork({ mode: "limited", allow: ["a.example"], dns: false }, { mode: "limited", allow: ["a.example"], dns: true })).toMatch(/DNS/);
  });

  it("the event: only a running box made from an environment and handed over", () => {
    const base = { id: "sbr_1", provider: "p", cpu: 1, memoryMiB: 1, createdAt: new Date(0).toISOString(), metadata: {} };
    const env = { name: "x", version: "v", hash: "v", start: "default" as const, network: { mode: "open" as const, enforcement: "none" as const } };
    const running: SandboxRecord = { ...base, state: "running", providerSandboxId: "p-1", expiresAt: new Date(60_000).toISOString(), segments: [{ start: new Date(0).toISOString() }], environment: env };
    const net = { mode: "none" as const, enforcement: "provider" as const, policy: { mode: "none" as const } };
    const out = transition(running, { type: "networkSwitched", network: net }, 1000);
    expect(out.environment!.network).toEqual({ ...net, switchedAt: new Date(1000).toISOString() });
    expect(() => transition({ ...running, environment: undefined } as SandboxRecord, { type: "networkSwitched", network: net }, 1000)).toThrow(/networkSwitched/);
    expect(() => transition({ ...running, environment: { ...env, bringUp: { state: "pending", timeoutSec: 9 } } }, { type: "networkSwitched", network: net }, 1000)).toThrow();
    // Past its deadline: expired, not running.
    expect(() => transition(running, { type: "networkSwitched", network: net }, 120_000)).toThrow();
  });
});

describe("router.switchNetwork (fake provider)", () => {
  it("narrows to another environment's network and records it; widening needs a person", async () => {
    const { adapter, calls } = fake();
    const r = router([adapter]);
    const sbx = await r.create({ environment: "wide" });
    expect(sbx.environment!.network.policy).toEqual({ mode: "limited", allow: ["a.example", "b.example"] });

    const narrowed = await r.switchNetwork(sbx.id, "narrow", { mayWiden: false });
    expect(narrowed.network).toMatchObject({ mode: "limited", enforcement: "provider", policy: { mode: "limited", allow: ["a.example"] }, from: expect.stringMatching(/^narrow@[0-9a-f]{12}$/) });
    expect(narrowed.network.widened).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toBe(sbx.providerSandboxId);
    expect(calls[0]!.network.allow.map((e) => e.text)).toEqual(["a.example"]);
    const rec = (await r.ledger.read()).sandboxes[sbx.id]!;
    expect(rec.environment!.network).toEqual(narrowed.network);
    expect(rec.environment!.network.switchedAt).toBeTruthy();
    // The box keeps the environment it was made from.
    expect(rec.environment!.name).toBe("wide");

    // Back to the wider one: an agent can't; a person can, and the record says it widened.
    await expect(r.switchNetwork(sbx.id, "wide", { mayWiden: false })).rejects.toThrow(/would widen it .*b\.example.*only a person/);
    expect(calls).toHaveLength(1);
    const widened = await r.switchNetwork(sbx.id, { environment: "wide" });
    expect(widened.network).toMatchObject({ policy: { allow: ["a.example", "b.example"] }, widened: true });

    // A policy of its own; none is never wider.
    const off = await r.switchNetwork(sbx.id, { network: { mode: "none" } }, { mayWiden: false });
    expect(off.network).toMatchObject({ mode: "none", policy: { mode: "none" } });
    expect(off.network.from).toBeUndefined();
    await expect(r.switchNetwork(sbx.id, "open", { mayWiden: false })).rejects.toThrow(/would widen/);
  });

  it("an open box with a deny list keeps refusing what it refused; presets expand", async () => {
    const { adapter } = fake();
    const r = router([adapter]);
    const sbx = await r.create({ environment: "guarded" });
    await expect(r.switchNetwork(sbx.id, "open", { mayWiden: false })).rejects.toThrow(/evil\.example/);
    const ok = await r.switchNetwork(sbx.id, { network: { mode: "limited", presets: ["pypi"] } }, { mayWiden: false });
    expect(ok.network.policy!.allow).toEqual(expect.arrayContaining(["pypi.org", "files.pythonhosted.org"]));
  });

  it("refuses what it can't do: no environment, no live update, a policy the provider can't express, a stopped box, an unknown one", async () => {
    const { adapter } = fake("p", { egress: { ...EGRESS, match: ["host"], liveUpdate: true } });
    const still = fake("still", { live: false });
    const r = router([adapter, still.adapter]);
    const plain = await r.create({ providers: ["p"] });
    await expect(r.switchNetwork(plain.id, "narrow")).rejects.toThrow(/wasn't made from an environment/);
    const sbx = await r.create({ environment: "narrow", providers: ["p"] });
    await expect(r.switchNetwork(sbx.id, "wild")).rejects.toThrow(/p can't take that network: .*\*\.corp\.example/);
    const onStill = await r.create({ environment: "wide", providers: ["still"] });
    await expect(r.switchNetwork(onStill.id, "narrow")).rejects.toMatchObject({ kind: "unsupported" });
    await expect(r.switchNetwork("sbr_nope", "narrow")).rejects.toMatchObject({ kind: "not_found" });
    await expect(r.switchNetwork(sbx.id, "nope")).rejects.toThrow(/environment "nope" not found/);
    await expect(r.switchNetwork(sbx.id, { network: { mode: "sideways" } as never })).rejects.toThrow(/network/);
    await sbx.kill();
    await expect(r.switchNetwork(sbx.id, "offline")).rejects.toThrow(/only a running box/);
  });

  it("the guard sits in the write: a switch that raced another is refused, and the provider gets the record's network back", async () => {
    const box: { r?: SandboxRouter } = {};
    let id = "";
    let raced = false;
    const { adapter, calls } = fake("p", {
      onSet: async () => {
        if (raced) return;
        raced = true;
        // Another process switched it meanwhile.
        await box.r!.ledger.update((d) => {
          d.sandboxes[id] = transition(d.sandboxes[id]!, { type: "networkSwitched", network: { mode: "none", enforcement: "provider", policy: { mode: "none" } } }, Date.now());
        });
      },
    });
    const r = (box.r = router([adapter]));
    const sbx = await r.create({ environment: "wide" });
    id = sbx.id;
    await expect(r.switchNetwork(id, "narrow")).rejects.toMatchObject({ kind: "conflict" });
    // Applied narrow, then converged back to what the record holds (none).
    expect(calls.map((c) => c.network.mode)).toEqual(["limited", "none"]);
    expect((await r.ledger.read()).sandboxes[id]!.environment!.network.mode).toBe("none");
  });
});

async function serve(r: SandboxRouter) {
  const server = createServer(r).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body: unknown) => {
    const res = await fetch(`${base}/v1${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any };
  };
  return { server, base, call };
}

describe("switching over REST, the remote client and MCP", () => {
  it("REST narrows always, widens only with environments.restWrites", async () => {
    const { adapter } = fake();
    const r = router([adapter]);
    const { server, base, call } = await serve(r);
    try {
      const sbx = await r.create({ environment: "wide" });
      const narrowed = await call(`/sandboxes/${sbx.id}/network`, { environment: "narrow" });
      expect(narrowed.status).toBe(200);
      expect(Object.keys(narrowed.body).sort()).toEqual(["id", "network", "provider"]);
      expect(narrowed.body.network.policy.allow).toEqual(["a.example"]);
      const wider = await call(`/sandboxes/${sbx.id}/network`, { environment: "wide" });
      expect(wider.status).toBe(400);
      expect(wider.body.error).toMatch(/only a person can widen/);
      expect((await call(`/sandboxes/${sbx.id}/network`, { network: { mode: "none" } })).status).toBe(200);
      expect((await call(`/sandboxes/${sbx.id}/network`, {})).status).toBe(400);
      expect((await call(`/sandboxes/${sbx.id}/network`, { environment: "narrow", network: { mode: "none" } })).status).toBe(400);
      expect((await call(`/sandboxes/sbr_nope/network`, { environment: "narrow" })).status).toBe(404);

      // The remote client speaks the same route.
      const remote = await connectRouter({ url: base, env: {}, retryDelayMs: 1 });
      await expect(remote.switchNetwork(sbx.id, "wide")).rejects.toThrow(/only a person can widen/);
    } finally {
      await new Promise((ok) => server.close(ok));
    }

    const writes = router([adapter], { environments: { restWrites: true } });
    const s2 = await serve(writes);
    try {
      const sbx = await writes.create({ environment: "narrow" });
      const remote = await connectRouter({ url: s2.base, env: {}, retryDelayMs: 1 });
      const widened = await remote.switchNetwork(sbx.id, "wide");
      expect(widened.network).toMatchObject({ widened: true, policy: { allow: ["a.example", "b.example"] } });
      // A client may still ask not to widen.
      await expect(remote.switchNetwork(sbx.id, "open", { mayWiden: false })).rejects.toThrow(/would widen/);
    } finally {
      await new Promise((ok) => s2.server.close(ok));
    }
  });

  it("MCP switch_sandbox_network only narrows, within environments.mcp.mayUse", async () => {
    const { adapter } = fake();
    const r = router([adapter], { environments: { mcp: { mayUse: ["wide", "narrow", "open"] } } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(r).connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const call = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: "switch_sandbox_network", arguments: args });
      return { isError: Boolean(res.isError), text: (res.content as { text: string }[])[0]!.text };
    };
    const sbx = await r.create({ environment: "wide" });
    const ok = await call({ id: sbx.id, environment: "narrow" });
    expect(ok.isError, ok.text).toBe(false);
    expect(JSON.parse(ok.text).network.policy.allow).toEqual(["a.example"]);
    const wider = await call({ id: sbx.id, environment: "wide" });
    expect(wider.isError).toBe(true);
    expect(wider.text).toMatch(/only a person can widen/);
    expect((await call({ id: sbx.id, environment: "offline" })).text).toMatch(/mayUse/);
    expect((await call({ id: sbx.id, network: { mode: "none" } })).isError).toBe(false);
    expect((await call({ id: sbx.id })).text).toMatch(/environment or network/);
  });
});

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("docker", ["image", "inspect", "node:22-alpine"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("docker", ["image", "inspect", "alpine:3.20"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

describe.skipIf(!dockerUp)("router.switchNetwork on real Docker", () => {
  let a: Server;
  let b: Server;
  let pa = 0;
  let pb = 0;
  beforeAll(async () => {
    const serve1 = (name: string) =>
      new Promise<[Server, number]>((ok) => {
        const s = createHttpServer((_q, res) => res.end(`hello from ${name}\n`));
        s.listen(0, "0.0.0.0", () => ok([s, (s.address() as AddressInfo).port]));
      });
    [a, pa] = await serve1("a");
    [b, pb] = await serve1("b");
  });
  afterAll(async () => {
    await new Promise((ok) => a?.close(ok));
    await new Promise((ok) => b?.close(ok));
  });

  it("a box takes another environment's network live: what it reaches changes, and only a person widens it", async () => {
    const r = new SandboxRouter({
      providers: [dockerProvider],
      ledger: new MemoryLedger(),
      env: {},
      environments: new MemoryEnvironmentStore([
        { name: "both", image: "alpine:3.20", network: { mode: "limited", allow: [`a.test:${pa}`, `b.test:${pb}`] } },
        { name: "only-a", image: "alpine:3.20", network: { mode: "limited", allow: [`a.test:${pa}`] } },
      ]),
      config: { defaults: { timeoutSec: 240 }, providers: { docker: { options: { egressProxyHosts: { "a.test": "host-gateway", "b.test": "host-gateway" } } } } },
    });
    const get = (url: string) => sbx.commands.run(`wget -qO- -T 5 ${url} 2>&1; echo "exit=$?"`, { timeoutSec: 60 });
    const sbx = await r.create({ environment: "both" });
    try {
      expect((await get(`http://b.test:${pb}/`)).stdout).toContain("hello from b");
      const switched = await r.switchNetwork(sbx.id, "only-a", { mayWiden: false });
      expect(switched.network).toMatchObject({ mode: "limited", enforcement: "router", from: expect.stringMatching(/^only-a@/) });
      expect((await get(`http://b.test:${pb}/`)).stdout).not.toContain("hello from b");
      expect((await get(`http://a.test:${pa}/`)).stdout).toContain("hello from a");
      await expect(r.switchNetwork(sbx.id, "both", { mayWiden: false })).rejects.toThrow(/only a person/);
      await r.switchNetwork(sbx.id, "both");
      expect((await get(`http://b.test:${pb}/`)).stdout).toContain("hello from b");
    } finally {
      await sbx.kill();
    }
  }, 240_000);
});
