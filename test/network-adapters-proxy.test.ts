// The adapters that can lock a box's egress to one host (docs/environments-plan.md 6.5, category
// B): what each sends for a compiled policy, on the wire, and which lock to the router's proxy each
// can take (exact or skip). Local servers only; Beam's SDK is mocked.

import { describe, expect, it, vi } from "vitest";
import { compileNetwork, egressProblem, proxyLock, toWireNetwork } from "../src/index.js";
import type { ProviderAdapter, ProviderContext, ResolvedSpec } from "../src/index.js";
import { mock } from "./restmock.js";
import { lizardNetwork, lizardProvider } from "../src/providers/lizard.js";
import { kelnNetwork, kelnProvider } from "../src/providers/keln.js";
import { gmiEgress, gmiProvider } from "../src/providers/gmi.js";
import { createosEgress, createosProvider } from "../src/providers/createos.js";
import { thunderNetworkPolicy, thunderProvider } from "../src/providers/thunder.js";
import { oblienNetwork, oblienProvider } from "../src/providers/oblien.js";
import { koyebProvider } from "../src/providers/koyeb.js";
import { agent37Provider } from "../src/providers/agent37.js";
import { tensorlakeProvider } from "../src/providers/tensorlake.js";

const beamCalls: { op: string; arg: unknown }[] = [];
vi.mock("@beamcloud/beam-js", () => {
  const instance = {
    sandboxId: "bm-1",
    terminated: false,
    updateNetworkPermissions: async (block: boolean, allow?: string[]) => void beamCalls.push({ op: "update", arg: [block, allow] }),
  };
  return {
    beamOpts: {},
    Image: class {},
    Sandbox: class {
      static connect = async () => instance;
      constructor(public config: unknown) {
        beamCalls.push({ op: "new", arg: config });
      }
      create = async () => instance;
    },
  };
});
const { beamNetwork, beamProvider } = await import("../src/providers/beam.js");

const NONE = compileNetwork({ mode: "none" });
const ADDRS = compileNetwork({ mode: "limited", allow: ["203.0.113.7", "198.51.100.0/24"], dns: false });
const WITH_PORT = compileNetwork({ mode: "limited", allow: ["203.0.113.7:8443", "pypi.org"] });
const spec = (compiledNetwork?: ReturnType<typeof compileNetwork>): ResolvedSpec =>
  ({ cpu: 1, memoryMiB: 1024, timeoutSec: 300, env: {}, metadata: { "sandboxrouting.id": "sbr_b1" }, compiledNetwork }) as ResolvedSpec;
const ctx = (env: Record<string, string>): ProviderContext => ({ env, options: { pollMs: 1 } });

describe("payloads", () => {
  it("lizard: internet off, with the allowed addresses", () => {
    expect(lizardNetwork(NONE)).toEqual({ internetAccess: false });
    expect(lizardNetwork(ADDRS)).toEqual({ internetAccess: false, allowedHosts: ["203.0.113.7/32", "198.51.100.0/24"] });
  });

  it("keln: internet off, allow and (winning) deny lists", () => {
    expect(kelnNetwork(NONE)).toEqual({ internet: false, allow: [] });
    expect(kelnNetwork(compileNetwork({ mode: "limited", allow: ["198.51.100.0/24"], deny: ["198.51.100.9"], dns: false }))).toEqual({
      internet: false,
      allow: ["198.51.100.0/24"],
      deny: ["198.51.100.9/32", "169.254.169.254/32", "169.254.170.2/32", "100.100.100.200/32"],
    });
  });

  it("gmi: egress control on, names never, CIDRs for limited", () => {
    expect(gmiEgress(NONE)).toEqual({ egress_control: true, egress: { allowed_hostnames: [], allowed_cidrs: [] } });
    expect(gmiEgress(ADDRS)).toEqual({ egress_control: true, egress: { allowed_hostnames: [], allowed_cidrs: ["203.0.113.7/32", "198.51.100.0/24"] } });
  });

  it("createos: host:port rules, a bare destination on 80 and 443", () => {
    expect(createosEgress(WITH_PORT)).toEqual(["pypi.org:80", "pypi.org:443", "203.0.113.7:8443"]);
  });

  it("thunder: closed, or restricted to ranges and TLS names", () => {
    expect(thunderNetworkPolicy(NONE)).toEqual({ internet_access: "closed" });
    expect(thunderNetworkPolicy(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"] }))).toEqual({
      internet_access: "restricted",
      cidr_allowlist: ["203.0.113.7/32"],
      domain_allowlist: ["pypi.org"],
    });
  });

  it("oblien: internet off, or on with an egress list", () => {
    expect(oblienNetwork(NONE)).toEqual({ allow_internet: false });
    expect(oblienNetwork(ADDRS)).toEqual({ allow_internet: true, egress: ["203.0.113.7/32", "198.51.100.0/24"] });
    expect(oblienNetwork(compileNetwork({ mode: "open" }))).toEqual({ allow_internet: true, egress: [] });
  });

  it("beam: blockNetwork, or an allowList of CIDRs", () => {
    expect(beamNetwork(NONE)).toEqual({ blockNetwork: true });
    expect(beamNetwork(ADDRS)).toEqual({ allowList: ["203.0.113.7/32", "198.51.100.0/24"] });
    expect(beamNetwork(compileNetwork({ mode: "open" }))).toEqual({});
  });
});

describe("what each can express (info.egress)", () => {
  const can = (a: ProviderAdapter, n: ReturnType<typeof compileNetwork>) => egressProblem(n, a.info) ?? "ok";
  it("addresses yes, names and ports only where the provider matches them", () => {
    for (const a of [lizardProvider, kelnProvider, gmiProvider, oblienProvider, beamProvider]) {
      expect(can(a, compileNetwork({ mode: "limited", allow: ["203.0.113.7", "198.51.100.0/24"] })), a.info.id).toBe("ok");
      expect(can(a, compileNetwork({ mode: "limited", allow: ["pypi.org"] })), a.info.id).toMatch(/takes only IP addresses and CIDRs/);
    }
    expect(can(createosProvider, WITH_PORT)).toBe("ok");
    expect(can(createosProvider, NONE)).toBe("createos has no deny-all: an empty egress list allows everything");
    expect(can(thunderProvider, compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"] }))).toBe("ok");
    expect(can(thunderProvider, compileNetwork({ mode: "limited", allow: ["10.0.0.0/8"] }))).toMatch(/always blocks private addresses/);
    expect(can(beamProvider, compileNetwork({ mode: "limited", allow: Array.from({ length: 11 }, (_, i) => `203.0.113.${i + 1}`) }))).toBe("11 destinations, over beam's limit of 10");
  });

  it("each says where its egress control is documented", () => {
    for (const a of [lizardProvider, kelnProvider, gmiProvider, createosProvider, thunderProvider, oblienProvider, beamProvider]) {
      expect(a.info.egress?.source, a.info.id).toMatch(/^https:\/\//);
      expect(a.info.egress?.checked, a.info.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("create calls carry the policy, and only when given one", () => {
  it("lizard, keln, gmi, createos, thunder", async () => {
    const got: Record<string, unknown[]> = {};
    const { url } = await mock((r) => {
      if (r.method === "POST") (got[r.path] ??= []).push(r.json());
      if (r.method === "POST" && r.path === "/api/sandboxes") return { json: { sandboxId: "lz1", status: "running" } };
      if (r.method === "POST" && r.path === "/v1/sandboxes") return { json: { id: "k1", state: "running" } };
      if (r.method === "POST" && r.path === "/sandboxes") return { json: { status: "success", data: { id: "c1", state: "running", status: "running" } } };
      if (r.method === "GET" && r.path === "/sandboxes/c1") return { json: { status: "success", data: { id: "c1", status: "running" } } };
      if (r.method === "POST" && r.path === "/sandboxes/start") return { json: { id: "t1" } };
      if (r.method === "GET" && r.path === "/sandboxes/t1") return { json: { id: "t1", status: "ready" } };
      return undefined;
    });
    await lizardProvider.create(spec(ADDRS), ctx({ LIZARD_API_URL: url, LIZARD_API_KEY: "k", LIZARD_PROJECT_ID: "p" }));
    await lizardProvider.create(spec(), ctx({ LIZARD_API_URL: url, LIZARD_API_KEY: "k", LIZARD_PROJECT_ID: "p" }));
    expect(got["/api/sandboxes"]![0]).toMatchObject({ internetAccess: false, allowedHosts: ["203.0.113.7/32", "198.51.100.0/24"] });
    expect(got["/api/sandboxes"]![1]).not.toHaveProperty("internetAccess");

    await kelnProvider.create(spec(NONE), ctx({ KELN_SANDBOX_URL: url, KELN_API_KEY: "k" }));
    await kelnProvider.create(spec(), ctx({ KELN_SANDBOX_URL: url, KELN_API_KEY: "k" }));
    expect((got["/v1/sandboxes"]![0] as { network: unknown }).network).toEqual({ internet: false, allow: [] });
    expect(got["/v1/sandboxes"]![1]).not.toHaveProperty("network");

    await gmiProvider.create(spec(ADDRS), ctx({ GMI_SANDBOX_API_URL: url, GMI_SANDBOX_API_KEY: "k", GMI_SANDBOX_TEMPLATE: "tpl" }));
    expect(got["/sandboxes"]![0]).toMatchObject({ egress_control: true, egress: { allowed_hostnames: [], allowed_cidrs: ["203.0.113.7/32", "198.51.100.0/24"] } });

    await createosProvider.create(spec(WITH_PORT), ctx({ CREATEOS_SANDBOX_BASE_URL: url, CREATEOS_SANDBOX_API_KEY: "k" }));
    await createosProvider.create(spec(), ctx({ CREATEOS_SANDBOX_BASE_URL: url, CREATEOS_SANDBOX_API_KEY: "k" }));
    expect((got["/sandboxes"]![1] as { egress: unknown }).egress).toEqual(["pypi.org:80", "pypi.org:443", "203.0.113.7:8443"]);
    expect(got["/sandboxes"]![2]).not.toHaveProperty("egress");

    await thunderProvider.create(spec(NONE), ctx({ TNR_API_URL: url, TNR_API_TOKEN: "k" }));
    await thunderProvider.create(spec(), ctx({ TNR_API_URL: url, TNR_API_TOKEN: "k" }));
    expect((got["/sandboxes/start"]![0] as { network_policy: unknown }).network_policy).toEqual({ internet_access: "closed" });
    expect((got["/sandboxes/start"]![1] as { network_policy: unknown }).network_policy).toEqual({ internet_access: "open" });
  });

  it("beam: the constructor's network fields, and live updates", async () => {
    await beamProvider.create(spec(ADDRS), ctx({ BEAM_TOKEN: "t", BEAM_WORKSPACE_ID: "w" }));
    expect(beamCalls.at(-1)).toMatchObject({ op: "new", arg: { allowList: ["203.0.113.7/32", "198.51.100.0/24"] } });
    await beamProvider.create(spec(), ctx({ BEAM_TOKEN: "t", BEAM_WORKSPACE_ID: "w" }));
    const plain = beamCalls.at(-1)!.arg as Record<string, unknown>;
    expect(plain).not.toHaveProperty("allowList");
    expect(plain).not.toHaveProperty("blockNetwork");
    await beamProvider.setNetwork!("bm-1", NONE, ctx({ BEAM_TOKEN: "t", BEAM_WORKSPACE_ID: "w" }));
    expect(beamCalls.at(-1)).toEqual({ op: "update", arg: [true, undefined] });
    await beamProvider.setNetwork!("bm-1", ADDRS, ctx({ BEAM_TOKEN: "t", BEAM_WORKSPACE_ID: "w" }));
    expect(beamCalls.at(-1)).toEqual({ op: "update", arg: [false, ["203.0.113.7/32", "198.51.100.0/24"]] });
  });

  it("oblien: PATCHes the VM's network after create", async () => {
    const bodies: unknown[] = [];
    const { url, seen } = await mock((r) => {
      if (r.method === "PATCH" && r.path === "/v1/vms/o1/network") return bodies.push(r.json()), { json: { success: true } };
      return undefined;
    });
    await oblienProvider.setNetwork!("o1", ADDRS, ctx({ OBLIEN_API_URL: url, OBLIEN_CLIENT_ID: "i", OBLIEN_CLIENT_SECRET: "s" }));
    await oblienProvider.setNetwork!("o1", NONE, ctx({ OBLIEN_API_URL: url, OBLIEN_CLIENT_ID: "i", OBLIEN_CLIENT_SECRET: "s" }));
    expect(seen).toEqual(["PATCH /v1/vms/o1/network", "PATCH /v1/vms/o1/network"]);
    expect(bodies).toEqual([{ allow_internet: true, egress: ["203.0.113.7/32", "198.51.100.0/24"] }, { allow_internet: false }]);
  });
});

describe("the lock to the router's proxy, per provider (exact or skip)", () => {
  const lock = (a: ProviderAdapter, endpoint: Parameters<typeof proxyLock>[0], dns = true) => {
    const r = proxyLock(endpoint, compileNetwork({ mode: "limited", allow: ["pypi.org"], dns }), a);
    return "lock" in r ? toWireNetwork(r.lock).allow : r.problem;
  };
  const AT = { host: "203.0.113.10", port: 8443 };
  const NAMED = { host: "broker.example.com", port: 8443, addresses: ["203.0.113.10"] };

  it("an address: ip:port where ports match, else the whole address", () => {
    for (const a of [koyebProvider, agent37Provider, tensorlakeProvider, beamProvider, lizardProvider, kelnProvider, gmiProvider, oblienProvider, thunderProvider]) {
      expect(lock(a, AT), a.info.id).toEqual(["203.0.113.10/32"]);
    }
    expect(lock(createosProvider, AT)).toEqual(["203.0.113.10:8443"]);
  });

  it("a name: by name where the provider matches it on that port, else its static addresses", () => {
    expect(lock(tensorlakeProvider, { host: "broker.example.com", port: 443 })).toEqual(["broker.example.com"]);
    expect(lock(thunderProvider, { host: "broker.example.com", port: 443 })).toEqual(["broker.example.com:443"]);
    expect(lock(koyebProvider, { host: "broker.example.com", port: 443 })).toMatch(/^koyeb can't lock its egress to the router's proxy at broker.example.com:443 \(koyeb takes only IP addresses/);
    expect(lock(koyebProvider, NAMED)).toEqual(["203.0.113.10/32"]);
    expect(lock(createosProvider, NAMED)).toEqual(["203.0.113.10:8443"]);
  });

  it("refuses what the provider would widen or can't say", () => {
    // Thunder always blocks private ranges, so a broker on one can't be reached.
    expect(lock(thunderProvider, { host: "10.0.0.5", port: 8443 })).toMatch(/thunder always blocks private addresses/);
    // DNS off: a provider that doesn't say DNS goes off can't take the lock.
    expect(lock(createosProvider, AT, false)).toMatch(/^createos can't lock its egress to the router's proxy at 203.0.113.10:8443/);
    expect(egressProblem(compileNetwork({ mode: "limited", allow: ["203.0.113.10:8443"], dns: false }), createosProvider.info)).toMatch(/doesn't say whether DNS stays open/);
    expect(lock(agent37Provider, AT, false)).toEqual(["203.0.113.10/32"]);
    // Names only, DNS off: the box couldn't look the proxy up.
    expect(lock(agent37Provider, { host: "broker.example.com", port: 443 }, false)).toBe(
      "agent37 can't reach the router's proxy at broker.example.com:443 with DNS off (secrets.broker.proxyAddresses gives its addresses)",
    );
  });
});
