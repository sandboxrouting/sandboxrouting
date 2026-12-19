// What each wave-1 adapter sends for a compiled network policy (docs/environments-plan.md 6.5):
// the exact create fields, and for live updates the exact replacement and its confirmation. The
// router only hands a policy to an adapter whose `info.egress` expresses it (network-facet tests);
// these pin the translation.

import { describe, expect, it } from "vitest";
import { compileNetwork, egressProblem } from "../src/index.js";
import { mock } from "./restmock.js";
import type { ProviderContext, ResolvedSpec } from "../src/index.js";
import { e2bNetworkFields } from "../src/providers/e2b-compatible.js";
import { e2bProvider } from "../src/providers/e2b.js";
import { vercelNetworkPolicy, vercelProvider } from "../src/providers/vercel.js";
import { modalNetwork, modalProvider } from "../src/providers/modal.js";
import { daytonaProvider } from "../src/providers/daytona.js";
import { upstashNetworkPolicy, upstashProvider } from "../src/providers/upstash.js";
import { tensorlakeNetwork, tensorlakeProvider } from "../src/providers/tensorlake.js";
import { renderNetworkPolicy, renderProvider } from "../src/providers/render.js";
import { digitaloceanProvider, digitaloceanSpec } from "../src/providers/digitalocean.js";
import { spritesNetworkPolicy, spritesProvider } from "../src/providers/sprites.js";
import { koyebNetworkPolicy, koyebProvider } from "../src/providers/koyeb.js";
import { freestyleFirewall, freestyleProvider } from "../src/providers/freestyle.js";
import { agent37Network, agent37Provider } from "../src/providers/agent37.js";
import { boxliteOutbound, boxliteProvider } from "../src/providers/boxlite.js";
import { tenkiNetwork, tenkiProvider } from "../src/providers/tenki.js";
import { azureSandboxesProvider } from "../src/providers/azure-sandboxes.js";
import { proxyPolicy } from "../src/providers/docker-egress.js";

const NONE = compileNetwork({ mode: "none" });
/** Names, a wildcard, an address and a range, with a deny inside the range. */
const MIXED = compileNetwork({ mode: "limited", allow: ["pypi.org", "*.pythonhosted.org", "203.0.113.7", "10.1.0.0/16"], deny: ["10.1.2.3"] });
const NAMES = compileNetwork({ mode: "limited", allow: ["pypi.org", "files.pythonhosted.org"] });
const ADDRS = compileNetwork({ mode: "limited", allow: ["203.0.113.7", "2001:db8::1", "198.51.100.0/24", "2001:db8:1::/48"] });
const OPEN_DENY = compileNetwork({ mode: "open", deny: ["203.0.113.66", "evil.example"] });
/** The metadata endpoints every compiled policy denies (v4 ones as CIDRs). */
const META = ["169.254.169.254/32", "169.254.170.2/32", "100.100.100.200/32"];

const spec = (compiledNetwork?: ReturnType<typeof compileNetwork>): ResolvedSpec =>
  ({ cpu: 1, memoryMiB: 1024, timeoutSec: 300, env: {}, metadata: { "sandboxrouting.id": "sbr_net1" }, compiledNetwork }) as ResolvedSpec;

describe("which policies each adapter can take (info.egress)", () => {
  const can = (info: Parameters<typeof egressProblem>[1], n: ReturnType<typeof compileNetwork>) => egressProblem(n, info) ?? "ok";
  it("names, addresses, wildcards, none and deny lists per provider", () => {
    expect(can(e2bProvider.info, NAMES)).toBe("ok");
    // E2B's allowOut wins over denyOut, so a deny inside an allowed range can't be said there.
    expect(can(e2bProvider.info, MIXED)).toBe("e2b can't refuse 10.1.2.3 inside the allowed 10.1.0.0/16 (an allow entry wins over a deny entry there)");
    expect(can(vercelProvider.info, NAMES)).toBe("ok");
    expect(can(vercelProvider.info, MIXED)).toMatch(/wildcards aren't documented/);
    expect(can(modalProvider.info, NAMES)).toBe("ok");
    expect(can(daytonaProvider.info, NONE)).toBe("ok");
    expect(can(daytonaProvider.info, NAMES)).toMatch(/keeps its own services and package registries reachable/);
    expect(can(upstashProvider.info, MIXED)).toBe("upstash always blocks private addresses like 10.1.0.0/16");
    expect(can(upstashProvider.info, compileNetwork({ mode: "limited", allow: ["pypi.org", "*.pythonhosted.org", "198.51.100.0/24"], deny: ["198.51.100.7"] }))).toBe("ok");
    expect(can(upstashProvider.info, OPEN_DENY)).toMatch(/deny list works only beside an allowlist/);
    expect(can(tensorlakeProvider.info, OPEN_DENY)).toBe("ok");
    expect(can(tensorlakeProvider.info, MIXED)).toMatch(/takes no wildcards/);
    expect(can(renderProvider.info, NAMES)).toBe("ok");
    expect(can(renderProvider.info, ADDRS)).toMatch(/takes only host names/);
    expect(can(digitaloceanProvider.info, compileNetwork({ mode: "limited", allow: ["203.0.113.7", "2001:db8::1"] }))).toBe("ok");
    expect(can(digitaloceanProvider.info, NAMES)).toMatch(/adds its own default hosts/);
    expect(can(spritesProvider.info, NAMES)).toBe("ok");
    expect(can(koyebProvider.info, ADDRS)).toBe("ok");
    expect(can(koyebProvider.info, NAMES)).toMatch(/takes only IP addresses and CIDRs/);
    expect(can(freestyleProvider.info, compileNetwork({ mode: "limited", allow: ["203.0.113.7:5432", "198.51.100.0/24"] }))).toBe("ok");
    expect(can(agent37Provider.info, compileNetwork({ mode: "limited", allow: ["pypi.org"], dns: false }))).toBe("ok");
    expect(can(agent37Provider.info, NAMES)).toMatch(/blocks DNS under an allowlist/);
    expect(can(boxliteProvider.info, NAMES)).toBe("ok");
    expect(can(tenkiProvider.info, MIXED)).toBe("tenki can't refuse 10.1.2.3 inside the allowed 10.1.0.0/16 (it has no deny list)");
    expect(can(tenkiProvider.info, compileNetwork({ mode: "limited", allow: ["pypi.org", "*.pythonhosted.org", "10.1.0.0/16"] }))).toBe("ok");
    expect(can(azureSandboxesProvider.info, NONE)).toMatch(/still answers DNS/);
    expect(can(azureSandboxesProvider.info, NAMES)).toMatch(/inspects TLS/);
  });

  it("every wave-1 adapter that limits egress says where that is documented and when it was checked", () => {
    for (const a of [e2bProvider, vercelProvider, modalProvider, daytonaProvider, upstashProvider, tensorlakeProvider, renderProvider, digitaloceanProvider, spritesProvider, koyebProvider, freestyleProvider, agent37Provider, boxliteProvider, tenkiProvider, azureSandboxesProvider]) {
      expect(a.info.egress?.source, a.info.id).toMatch(/^https:\/\//);
      expect(a.info.egress?.checked, a.info.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("payloads", () => {
  it("e2b: internet off, or deny everything and allow the list", () => {
    expect(e2bNetworkFields(NONE)).toEqual({ allow_internet_access: false });
    expect(e2bNetworkFields(MIXED)).toEqual({
      allow_internet_access: true,
      network: { allowOut: ["pypi.org", "*.pythonhosted.org", "203.0.113.7/32", "10.1.0.0/16"], denyOut: ["0.0.0.0/0", "10.1.2.3/32", ...META] },
    });
    expect(e2bNetworkFields(compileNetwork({ mode: "limited", allow: ["pypi.org"], dns: false })).network).toMatchObject({ dnsServers: [] });
    expect(e2bNetworkFields(OPEN_DENY)).toEqual({ network: { denyOut: ["203.0.113.66/32", ...META] } });
  });

  it("vercel: deny-all, or the domains and subnets", () => {
    expect(vercelNetworkPolicy(NONE)).toEqual({ mode: "deny-all" });
    expect(vercelNetworkPolicy(NAMES)).toEqual({ allow: { "files.pythonhosted.org": [], "pypi.org": [] } });
    expect(vercelNetworkPolicy(compileNetwork({ mode: "limited", allow: ["pypi.org", "10.1.0.0/16"], deny: ["10.1.2.3"] }))).toEqual({
      allow: { "pypi.org": [] },
      subnets: { allow: ["10.1.0.0/16"], deny: ["10.1.2.3/32", ...META] },
    });
    expect(vercelNetworkPolicy(OPEN_DENY)).toEqual({ allow: { "*": [] }, subnets: { deny: ["203.0.113.66/32", ...META] } });
  });

  it("modal: blockNetwork, or the domain and CIDR allowlists", () => {
    expect(modalNetwork(NONE)).toEqual({ blockNetwork: true });
    expect(modalNetwork(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"] }))).toEqual({ outboundDomainAllowlist: ["pypi.org"], outboundCidrAllowlist: ["203.0.113.7/32"] });
  });

  it("upstash: deny-all, or custom with domains, CIDRs and denied CIDRs", () => {
    expect(upstashNetworkPolicy(NONE)).toEqual({ mode: "deny-all" });
    expect(upstashNetworkPolicy(MIXED)).toEqual({
      mode: "custom",
      allowed_domains: ["pypi.org", "*.pythonhosted.org"],
      allowed_cidrs: ["203.0.113.7/32", "10.1.0.0/16"],
      denied_cidrs: ["10.1.2.3/32", ...META],
    });
  });

  it("tensorlake: internet off, an allow list, or only a deny list", () => {
    expect(tensorlakeNetwork(NONE)).toEqual({ allow_internet_access: false, allow_out: [], deny_out: [] });
    expect(tensorlakeNetwork(NAMES)).toEqual({ allow_internet_access: true, allow_out: ["files.pythonhosted.org", "pypi.org"], deny_out: ["metadata.google.internal", ...META] });
    expect(tensorlakeNetwork(OPEN_DENY)).toEqual({ allow_internet_access: true, allow_out: [], deny_out: ["evil.example", "metadata.google.internal", "203.0.113.66/32", ...META] });
  });

  it("render: deny-all, or HTTPS rules per domain", () => {
    expect(renderNetworkPolicy(NONE)).toEqual({ type: "deny-all" });
    expect(renderNetworkPolicy(NAMES)).toEqual({ type: "allow-list", rules: [{ domain: "files.pythonhosted.org", protocol: "https" }, { domain: "pypi.org", protocol: "https" }] });
  });

  it("digitalocean: egress none, or allow_ips in the spec's YAML", () => {
    expect(digitaloceanSpec("sbr-1", "mars-1vcpu-1gb", {}, undefined, NONE)).toBe('name: "sbr-1"\nharness: none\nsize: "mars-1vcpu-1gb"\negress: none\n');
    expect(digitaloceanSpec("sbr-1", "mars-1vcpu-1gb", {}, undefined, compileNetwork({ mode: "limited", allow: ["203.0.113.7", "2001:db8::1"] }))).toBe(
      'name: "sbr-1"\nharness: none\nsize: "mars-1vcpu-1gb"\negress:\n  allow_ips:\n    - "203.0.113.7"\n    - "2001:db8::1"\n',
    );
    expect(digitaloceanSpec("sbr-1", "mars-1vcpu-1gb", {})).not.toContain("egress");
  });

  it("sprites: allow rules, then deny everything", () => {
    expect(spritesNetworkPolicy(NONE)).toEqual({ rules: [{ domain: "*", action: "deny" }] });
    expect(spritesNetworkPolicy(NAMES)).toEqual({ rules: [{ domain: "files.pythonhosted.org", action: "allow" }, { domain: "pypi.org", action: "allow" }, { domain: "*", action: "deny" }] });
  });

  it("koyeb: deny all, with addresses as /32 and /128", () => {
    expect(koyebNetworkPolicy(NONE)).toEqual({ egress: { mode: "EGRESS_POLICY_MODE_DENY_ALL" } });
    expect(koyebNetworkPolicy(ADDRS)).toEqual({
      egress: { mode: "EGRESS_POLICY_MODE_DENY_ALL", allow_list: [{ cidr: "203.0.113.7/32" }, { cidr: "198.51.100.0/24" }, { cidr: "2001:db8::1/128" }, { cidr: "2001:db8:1::/48" }] },
    });
  });

  it("freestyle: no rules, or an allow rule per range (TCP with a port)", () => {
    expect(freestyleFirewall(NONE)).toEqual({ rules: [] });
    expect(freestyleFirewall(compileNetwork({ mode: "limited", allow: ["203.0.113.7:5432", "198.51.100.0/24"] }))).toEqual({
      rules: [
        { action: "allow", source: {}, destination: { cidr: "203.0.113.7/32", port: 5432, protocol: "tcp" } },
        { action: "allow", source: {}, destination: { cidr: "198.51.100.0/24" } },
      ],
    });
  });

  it("agent37: deny-all, or one allow list", () => {
    expect(agent37Network(NONE)).toBe("deny-all");
    expect(agent37Network(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"], dns: false }))).toEqual({ allow: ["pypi.org", "203.0.113.7/32"] });
  });

  it("boxlite: outbound disabled, or enabled with allowNet (mode always sent)", () => {
    expect(boxliteOutbound(NONE)).toEqual({ mode: "disabled" });
    expect(boxliteOutbound(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"] }))).toEqual({ mode: "enabled", allowNet: ["pypi.org", "203.0.113.7/32"] });
  });

  it("tenki: allowOutbound off, or egress with `**.` for any depth", () => {
    expect(tenkiNetwork(NONE)).toEqual({ allowOutbound: false });
    expect(tenkiNetwork(MIXED)).toEqual({
      allowOutbound: true,
      egress: { allowDomains: ["pypi.org", "**.pythonhosted.org"], allowCidrs: ["203.0.113.7/32", "10.1.0.0/16"], interceptHttps: false, allowedPorts: [], httpRules: [] },
    });
  });

  it("docker: the proxy's policy file", () => {
    expect(proxyPolicy(compileNetwork({ mode: "limited", allow: ["pypi.org:8443", "*.example.org", "203.0.113.7", "10.0.0.0/8"] }))).toEqual({
      mode: "limited",
      allow: [
        { kind: "host", host: "pypi.org", port: 8443 },
        { kind: "wildcard", suffix: "example.org" },
        { kind: "ipv4", ip: "203.0.113.7" },
        { kind: "cidr4", net: "10.0.0.0", bits: 8 },
      ],
      deny: [
        { kind: "ipv4", ip: "169.254.169.254" },
        { kind: "ipv4", ip: "169.254.170.2" },
        { kind: "ipv4", ip: "100.100.100.200" },
        { kind: "ipv6", ip: "fd00:ec2::254" },
        { kind: "host", host: "metadata.google.internal" },
      ],
    });
  });
});

describe("create calls carry the policy, and only when given one", () => {
  const ctx = (env: Record<string, string>): ProviderContext => ({ env, options: { pollMs: 1 } });

  it("daytona: networkBlockAll for none", async () => {
    const bodies: unknown[] = [];
    const { url } = await mock((r) => {
      if (r.method === "POST" && r.path === "/sandbox") return bodies.push(r.json()), { json: { id: "d1", state: "started", toolboxProxyUrl: "http://x" } };
      return undefined;
    });
    await daytonaProvider.create(spec(NONE), ctx({ DAYTONA_API_URL: url, DAYTONA_API_KEY: "k" }));
    await daytonaProvider.create(spec(), ctx({ DAYTONA_API_URL: url, DAYTONA_API_KEY: "k" }));
    expect(bodies[0]).toMatchObject({ networkBlockAll: true });
    expect(bodies[1]).not.toHaveProperty("networkBlockAll");
  });

  it("upstash, tensorlake, render, agent37, freestyle: the network field of the create body", async () => {
    const got: Record<string, unknown> = {};
    const { url } = await mock((r) => {
      if (r.method !== "POST") return undefined;
      got[r.path] = r.json();
      if (r.path === "/v2/box") return { json: { id: "u1" } };
      if (r.path === "/sandboxes" && r.headers.authorization === "Bearer tl") return { json: { sandbox_id: "t1", status: "running" } };
      if (r.path === "/sandboxes") return { json: { id: "r1", status: "running" } };
      if (r.path === "/instances") return { json: { id: "a1" } };
      if (r.path === "/v5/vms") return { json: { id: "f1" } };
      return undefined;
    });
    await upstashProvider.create(spec(MIXED), ctx({ UPSTASH_BOX_BASE_URL: url, UPSTASH_BOX_API_KEY: "k" }));
    expect((got["/v2/box"] as { network_policy: unknown }).network_policy).toEqual(upstashNetworkPolicy(MIXED));
    await tensorlakeProvider.create(spec(NAMES), ctx({ TENSORLAKE_API_URL: url, TENSORLAKE_API_KEY: "tl" }));
    expect((got["/sandboxes"] as { network: unknown }).network).toEqual(tensorlakeNetwork(NAMES));
    await renderProvider.create(spec(NAMES), ctx({ RENDER_API_URL: url, RENDER_API_KEY: "rnd", RENDER_WORKSPACE_ID: "tea-1" }));
    expect((got["/sandboxes"] as { networkPolicy: unknown }).networkPolicy).toEqual(renderNetworkPolicy(NAMES));
    await agent37Provider.create(spec(NONE), ctx({ AGENT37_API_URL: url, AGENT37_API_KEY: "k" }));
    expect((got["/instances"] as { network: unknown }).network).toBe("deny-all");
    await freestyleProvider.create(spec(NONE), ctx({ FREESTYLE_API_URL: url, FREESTYLE_API_KEY: "k" }));
    expect((got["/v5/vms"] as { firewall: unknown }).firewall).toEqual({ rules: [] });
    // No policy: the fields they sent before.
    await upstashProvider.create(spec(), ctx({ UPSTASH_BOX_BASE_URL: url, UPSTASH_BOX_API_KEY: "k" }));
    expect(got["/v2/box"]).not.toHaveProperty("network_policy");
    await freestyleProvider.create(spec(), ctx({ FREESTYLE_API_URL: url, FREESTYLE_API_KEY: "k" }));
    expect((got["/v5/vms"] as { firewall: unknown }).firewall).toEqual({ rules: [{ action: "allow", source: {}, destination: { public: true } }] });
  });

  it("digitalocean: the spec's egress block", async () => {
    let yaml = "";
    const { url } = await mock((r) => {
      if (r.method === "POST" && r.path === "/v2/harness-runtime/sessions") return (yaml = r.body.toString()), { json: { session: { session_id: "s1", status: "SESSION_STATUS_READY" } } };
      return undefined;
    });
    await digitaloceanProvider.create(spec(NONE), ctx({ DIGITALOCEAN_API_URL: url, DIGITALOCEAN_TOKEN: "t" }));
    expect(yaml).toContain("\negress: none\n");
  });
});

describe("live updates: replaced whole, then confirmed", () => {
  const ctx = (env: Record<string, string>): ProviderContext => ({ env, options: { pollMs: 1 } });

  it("sprites: POSTs the rules and reads them back; a policy that didn't stick fails", async () => {
    let stored: unknown = { rules: [] };
    let sticks = true;
    const { url, seen } = await mock((r) => {
      if (r.path !== "/v1/sprites/sbr-1/policy/network") return undefined;
      if (r.method === "POST") {
        if (sticks) stored = r.json();
        return { status: 204, raw: "" };
      }
      return { json: stored };
    });
    await spritesProvider.setNetwork!("sbr-1", NAMES, ctx({ SPRITES_BASE_URL: url, SPRITES_TOKEN: "t" }));
    expect(stored).toEqual(spritesNetworkPolicy(NAMES));
    expect(seen).toEqual(["POST /v1/sprites/sbr-1/policy/network", "GET /v1/sprites/sbr-1/policy/network"]);
    sticks = false;
    await expect(spritesProvider.setNetwork!("sbr-1", NONE, ctx({ SPRITES_BASE_URL: url, SPRITES_TOKEN: "t" }))).rejects.toThrow(/didn't take the network policy/);
  });

  it("tensorlake: PATCHes network and checks the sandbox reports it", async () => {
    let network: unknown = null;
    const { url } = await mock((r) => {
      if (r.path !== "/sandboxes/t1") return undefined;
      if (r.method === "PATCH") return (network = r.json().network), { json: {} };
      return { json: { id: "t1", status: "running", network } };
    });
    await tensorlakeProvider.setNetwork!("t1", NAMES, ctx({ TENSORLAKE_API_URL: url, TENSORLAKE_API_KEY: "tl" }));
    expect(network).toEqual(tensorlakeNetwork(NAMES));
  });

  it("daytona: blocks all, and fails when the sandbox still has network", async () => {
    let blocked = false;
    const { url } = await mock((r) => {
      if (r.method === "PUT" && r.path === "/sandbox/d1/network-settings") return (blocked = r.json().networkBlockAll === true), { json: {} };
      if (r.method === "GET" && r.path === "/sandbox/d1") return { json: { id: "d1", state: "started", networkBlockAll: blocked } };
      return undefined;
    });
    await daytonaProvider.setNetwork!("d1", NONE, ctx({ DAYTONA_API_URL: url, DAYTONA_API_KEY: "k" }));
    expect(blocked).toBe(true);
    await expect(daytonaProvider.setNetwork!("d1", NAMES, ctx({ DAYTONA_API_URL: url, DAYTONA_API_KEY: "k" }))).rejects.toThrow(/can only cut a sandbox off/);
  });

  it("agent37: PATCHes network and compares what the instance reports", async () => {
    let network: unknown;
    const { url } = await mock((r) => {
      if (r.path !== "/instances/a1") return undefined;
      if (r.method === "PATCH") return (network = r.json().network), { json: {} };
      return { json: { id: "a1", network: "allow-all" } };
    });
    await expect(agent37Provider.setNetwork!("a1", NONE, ctx({ AGENT37_API_URL: url, AGENT37_API_KEY: "k" }))).rejects.toThrow(/didn't take/);
    expect(network).toBe("deny-all");
  });

  it("e2b: PUT /sandboxes/{id}/network, confirmed by reading the sandbox", async () => {
    const puts: unknown[] = [];
    let allowOut: string[] = [];
    let denyOut: string[] | undefined = [];
    let keepDeny = true;
    const { url } = await mock((r) => {
      if (r.method === "PUT" && r.path === "/sandboxes/e1/network") {
        const b = r.json();
        puts.push(b);
        allowOut = b.allowOut ?? [];
        denyOut = keepDeny ? b.denyOut : undefined;
        return { json: {} };
      }
      if (r.method === "GET" && r.path === "/sandboxes/e1") return { json: { sandboxID: "e1", allowInternetAccess: puts.length < 2, network: { allowOut, ...(denyOut ? { denyOut } : {}) } } };
      return undefined;
    });
    const c = ctx({ E2B_API_KEY: "k", E2B_API_URL: url });
    await e2bProvider.setNetwork!("e1", NAMES, c);
    await e2bProvider.setNetwork!("e1", NONE, c);
    expect(puts).toEqual([
      { allowOut: ["files.pythonhosted.org", "pypi.org"], denyOut: ["0.0.0.0/0", ...META], allow_internet_access: true },
      { allow_internet_access: false, allowOut: [], denyOut: ["0.0.0.0/0"] },
    ]);
    // A sandbox that kept the allow list but not the deny list is still open: not confirmed.
    keepDeny = false;
    puts.length = 0;
    await expect(e2bProvider.setNetwork!("e1", NAMES, c)).rejects.toThrow(/doesn't show the network policy/);
  });

  it("agent37: an instance that doesn't report its policy can't confirm a change", async () => {
    const { url } = await mock((r) => (r.path === "/instances/a1" ? (r.method === "PATCH" ? { json: {} } : { json: { id: "a1" } }) : undefined));
    await expect(agent37Provider.setNetwork!("a1", NONE, ctx({ AGENT37_API_URL: url, AGENT37_API_KEY: "k" }))).rejects.toThrow(/can't be confirmed/);
  });
});
