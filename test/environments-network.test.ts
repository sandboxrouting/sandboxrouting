// The network facet (docs/environments-plan.md 6.2–6.7): presets, the compiled form, the
// exact-or-skip decision for each kind of mismatch, and what the router hands adapters and when
// (at create, right after create, after setup), against fake adapters and the local shell.

import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import {
  MemoryEnvironmentStore,
  MemoryLedger,
  NETWORK_PRESETS,
  ROUTER_PROXY_UNAVAILABLE,
  SandboxRouter,
  compileNetwork,
  defineProvider,
  entryText,
  locksEgress,
  networkFacet,
  networkSteps,
  type EnvironmentPlanContext,
  type EnvironmentSpec,
  type NetworkPolicy,
  type ProviderAdapter,
  type ProviderEgress,
} from "../src/index.js";
import { coveredBy, parseNetworkEntry } from "../src/core/environments/entries.js";
import { narrows } from "../src/core/environments/merge.js";
import { localShellProvider, type LocalShell } from "./localshell.js";
import type { CompiledNetwork } from "../src/core/environments/types.js";

const fake = (id: string, egress?: ProviderEgress, extra: Partial<ProviderAdapter> = {}): ProviderAdapter =>
  defineProvider({
    info: { id, name: id, homepage: "https://example.com", env: [], capabilities: [], isolation: "microvm", ...(egress ? { egress } : {}) },
    create: async () => ({ providerSandboxId: "x" }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    kill: async () => undefined,
    ...extra,
  });

const allowlist = (o: Partial<ProviderEgress> = {}): ProviderEgress => ({ control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", enforced: "outside", ...o });
const CTX: EnvironmentPlanContext = {};
const problem = (policy: NetworkPolicy, a: ProviderAdapter, ctx = CTX, setup?: NetworkPolicy) => {
  const f = networkFacet(policy, a, ctx, setup);
  return "problem" in f ? f.problem : `${f.enforcement} via ${f.via}`;
};
const limited = (...allow: string[]): NetworkPolicy => ({ mode: "limited", allow });

describe("presets", () => {
  it("each names its source and when it was checked; package-managers is the registries' union", () => {
    for (const [name, p] of Object.entries(NETWORK_PRESETS)) {
      expect(p.source, name).toBeTruthy();
      expect(p.checked, name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(p.hosts.length, name).toBeGreaterThan(0);
    }
    const union = NETWORK_PRESETS["package-managers"]!.hosts;
    for (const reg of ["npm", "pypi", "crates", "go"]) for (const h of NETWORK_PRESETS[reg]!.hosts) expect(union, `${reg}: ${h}`).toContain(h);
    expect(union).not.toContain("github.com");
  });

  it("expand into the allow list at merge, and a request narrowing by hosts is compared by hosts", async () => {
    const router = new SandboxRouter({ providers: [fake("p", allowlist())], ledger: new MemoryLedger(), env: {}, config: { environments: { networkPresets: { internal: { hosts: ["pkgs.internal.example"] } } } } });
    const r = await router.resolveRequest({ network: { mode: "limited", presets: ["pypi", "internal"] } });
    expect(r.network!.allow).toEqual(expect.arrayContaining(["pypi.org", "files.pythonhosted.org", "pkgs.internal.example"]));
    expect(narrows({ mode: "limited", presets: ["pypi"] }, { mode: "limited", allow: ["pypi.org"] })).toBeUndefined();
    expect(narrows({ mode: "limited", presets: ["pypi"] }, { mode: "limited", presets: ["npm"] })).toMatch(/registry\.npmjs\.org.* isn't allowed/);
  });
});

/** A small seeded generator, so the property tests are the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
function entryGen(next: () => number): string {
  const pick = <T,>(xs: T[]) => xs[Math.floor(next() * xs.length)]!;
  const host = pick(["a.example", "b.example", "x.a.example", "pypi.org", "files.pythonhosted.org"]);
  const port = pick(["", "", ":443", ":8443"]);
  switch (pick(["host", "wild", "ip", "cidr", "ip6"])) {
    case "host":
      return host + port;
    case "wild":
      return `*.${pick(["a.example", "b.example", "pythonhosted.org"])}${port}`;
    case "ip":
      return `203.0.113.${pick([1, 7, 9, 200])}${port}`;
    case "cidr":
      return `203.0.113.${pick([0, 0, 128])}/${pick([24, 25, 32])}`;
    default:
      return pick(["2001:db8::1", "2001:db8::/32", "[2001:db8::7]:443"]);
  }
}

describe("compileNetwork (property-style, seeded)", () => {
  it("sorted, de-duplicated, nothing covered by another entry, idempotent, and the metadata endpoints always denied", () => {
    const next = rng(42);
    for (let i = 0; i < 300; i++) {
      const allow = Array.from({ length: 1 + Math.floor(next() * 7) }, () => entryGen(next));
      const n = compileNetwork({ mode: "limited", allow });
      const texts = n.allow.map((e) => e.text);
      expect(new Set(texts).size, allow.join(" ")).toBe(texts.length);
      for (const [j, e] of n.allow.entries()) expect(coveredBy(n.allow.filter((_, k) => k !== j), e), `${e.text} in ${texts}`).toBe(false);
      // Everything asked for is still allowed (only covered duplicates went).
      for (const a of allow) expect(coveredBy(n.allow, parseNetworkEntry(a) as never), a).toBe(true);
      // Compiling the compiled form again changes nothing.
      expect(compileNetwork({ mode: "limited", allow: texts }).allow.map((e) => e.text)).toEqual(texts);
      expect(n.deny.filter((d) => d.implicit).map((d) => d.text)).toEqual(["169.254.169.254", "169.254.170.2", "100.100.100.200", "fd00:ec2::254", "metadata.google.internal"]);
      expect(n.allow.map((e) => entryText(e))).toEqual(texts);
    }
  });

  it("narrows: a subset narrows, a strict superset doesn't", () => {
    const next = rng(7);
    for (let i = 0; i < 200; i++) {
      const env = Array.from({ length: 2 + Math.floor(next() * 5) }, () => entryGen(next));
      const sub = env.filter(() => next() < 0.5);
      if (sub.length) expect(narrows(limited(...env), limited(...sub)), `${sub} ⊆ ${env}`).toBeUndefined();
      const extra = entryGen(next);
      const covered = coveredBy(compileNetwork(limited(...env)).allow, parseNetworkEntry(extra) as never);
      expect(narrows(limited(...env), limited(...env, extra)) === undefined, `${extra} vs ${env}`).toBe(covered);
    }
  });

  it("limited with nothing allowed is none; none and open forms", () => {
    expect(compileNetwork({ mode: "limited", allow: [] })).toMatchObject({ mode: "none", allow: [], dns: false });
    expect(compileNetwork({ mode: "limited", allow: ["a.example"], dns: false }).dns).toBe(false);
    expect(compileNetwork(undefined)).toMatchObject({ mode: "open", allow: [] });
  });
});

describe("the facet, per kind of mismatch (exact or skip)", () => {
  it("no egress control, rules inside the box, per template or account", () => {
    expect(problem(limited("a.example"), fake("p"))).toBe('network "limited": p can\'t limit egress');
    expect(problem(limited("a.example"), fake("p", allowlist({ enforced: "inside" })))).toMatch(/inside the box, where root can undo them/);
    expect(problem(limited("a.example"), fake("p", allowlist({ setAt: "template" })))).toMatch(/sets egress per template, not per box .*providers\.p\.network\.declared/);
  });

  it("names vs addresses, ports, wildcard depth and apex, limits, private ranges", () => {
    expect(problem(limited("a.example"), fake("p", allowlist({ match: ["ip", "cidr4"] })))).toMatch(/takes only IP addresses and CIDRs, not host names like a\.example/);
    expect(problem(limited("203.0.113.7"), fake("p", allowlist({ match: ["host"] })))).toMatch(/takes only host names, not IPv4 addresses/);
    expect(problem(limited("a.example:8443"), fake("p", allowlist({ hostPorts: [443] })))).toMatch(/matches host names on port 443 .* a\.example:8443/);
    expect(problem(limited("a.example:443"), fake("p", allowlist({ hostPorts: [443] })))).toMatch(/^provider via/);
    expect(problem(limited("*.a.example"), fake("p", allowlist({ match: ["host", "wildcard-apex"] })))).toMatch(/also matches a\.example itself/);
    expect(problem(limited("*.a.example", "a.example"), fake("p", allowlist({ match: ["host", "wildcard-apex"] })))).toMatch(/^provider via/);
    expect(problem(limited("*.a.example"), fake("p", allowlist({ match: ["host", "wildcard-one-label"] })))).toMatch(/match one label only/);
    expect(problem(limited("a.example", "b.example", "c.example"), fake("p", allowlist({ maxEntries: 2 })))).toMatch(/3 destinations, over p's limit of 2/);
    expect(problem(limited("10.0.0.0/8"), fake("p", allowlist({ blocksPrivate: true })))).toMatch(/always blocks private addresses like 10\.0\.0\.0\/8/);
  });

  it("on/off only, DNS, deny inside an allowed range, inexact", () => {
    expect(problem(limited("a.example"), fake("p", allowlist({ control: "toggle" })))).toMatch(/can only turn egress on or off/);
    expect(problem({ mode: "none" }, fake("p", allowlist({ control: "toggle" })))).toMatch(/^provider via/);
    expect(problem(limited("a.example"), fake("p", allowlist({ dnsWithAllowlist: "blocked" })))).toMatch(/blocks DNS under an allowlist/);
    expect(problem({ ...limited("a.example"), dns: false }, fake("p", allowlist({ dnsWithAllowlist: "allowed" })))).toMatch(/keeps DNS open/);
    expect(problem({ ...limited("a.example"), dns: false }, fake("p", allowlist()))).toMatch(/doesn't say whether DNS stays open/);
    expect(problem({ ...limited("203.0.113.0/24"), deny: ["203.0.113.9"] }, fake("p", allowlist()))).toMatch(/can't refuse 203\.0\.113\.9 inside the allowed 203\.0\.113\.0\/24 \(it has no deny list\)/);
    expect(problem({ ...limited("203.0.113.0/24"), deny: ["203.0.113.9"] }, fake("p", allowlist({ denylist: ["ip"], denyWins: false })))).toMatch(/an allow entry wins/);
    expect(problem({ ...limited("203.0.113.0/24"), deny: ["203.0.113.9"] }, fake("p", allowlist({ denylist: ["ip"], denyWins: true })))).toMatch(/^provider via/);
    expect(problem({ mode: "open", deny: ["203.0.113.9"] }, fake("p", allowlist()))).toMatch(/has no deny list for 203\.0\.113\.9/);
    expect(problem({ mode: "none" }, fake("p", allowlist({ inexact: { none: "p still answers DNS" } })))).toMatch(/p still answers DNS/);
  });

  it("the router's proxy path: unavailable until phase 3, then for providers that can lock egress", () => {
    const names = fake("p", allowlist({ match: ["ip", "cidr4"] }));
    expect(problem(limited("a.example"), names)).toBe(`network "limited": p takes only IP addresses and CIDRs, not host names like a.example; ${ROUTER_PROXY_UNAVAILABLE}`);
    expect(problem(limited("a.example"), names, { routerProxy: { available: true } })).toBe("router via the router's proxy");
    expect(problem({ ...limited("a.example"), minEnforcement: "provider" }, names, { routerProxy: { available: true } })).toMatch(/minEnforcement "provider" rules out the router's proxy/);
    // A provider whose egress is set inside the box can't be locked to the proxy either.
    expect(problem(limited("a.example"), fake("p", allowlist({ enforced: "inside" })), { routerProxy: { available: true } })).toMatch(/and it can't lock its egress to the router's proxy/);
    // Advisory only when asked for.
    expect(problem({ ...limited("a.example"), minEnforcement: "advisory" }, fake("p", allowlist({ enforced: "inside" })), { routerProxy: { available: true } })).toBe("advisory via proxy variables only");
    expect(problem({ ...limited("a.example"), minEnforcement: "advisory" }, fake("p", allowlist({ enforced: "inside" })))).toMatch(/inside the box/);
  });

  it("declared by an operator", () => {
    const tmpl = fake("p", allowlist({ setAt: "template" }));
    expect(problem({ mode: "none" }, tmpl, { declared: { p: "none" } })).toBe("provider via declared (providers.p.network.declared)");
    expect(problem(limited("a.example"), tmpl, { declared: { p: "none" } })).toMatch(/declared with no egress at all/);
    expect(problem(limited("a.example"), tmpl, { declared: { p: "egress-to-proxy" } })).toContain(`network.declared is "egress-to-proxy", but ${ROUTER_PROXY_UNAVAILABLE}`);
    expect(problem(limited("a.example"), tmpl, { declared: { p: "egress-to-proxy" }, routerProxy: { available: true } })).toBe("router via the router's proxy (declared)");
  });

  it("Docker's own proxy counts as router enforcement: fine by default, refused under minEnforcement provider", () => {
    const d = fake("d", { control: "force-proxy", match: ["host", "wildcard", "ip", "cidr4", "port"], setAt: "create", enforced: "outside", dnsWithAllowlist: "proxy" });
    expect(locksEgress(d.info)).toBe(true);
    expect(problem(limited("a.example"), d)).toBe("router via d's egress proxy");
    expect(problem({ ...limited("a.example"), minEnforcement: "provider" }, d)).toMatch(/weaker than minEnforcement "provider"/);
  });

  it("after create: needs the adapter's setNetwork", () => {
    expect(problem(limited("a.example"), fake("p", allowlist({ setAt: "after-create" })))).toMatch(/sets egress after create, and its adapter can't/);
    expect(problem(limited("a.example"), fake("p", allowlist({ setAt: "after-create" }), { setNetwork: async () => undefined }))).toMatch(/^provider via p's egress policy, set right after create/);
  });

  it("a setup network: switched after setup where the provider updates live, else refused, wider or narrower", () => {
    const live = fake("p", allowlist({ liveUpdate: true }), { setNetwork: async () => undefined });
    const fixed = fake("q", allowlist());
    const setup = limited("a.example", "pypi.org");
    expect(problem(limited("a.example"), live, CTX, setup)).toMatch(/the setup network until setup ends/);
    expect(problem(limited("a.example"), fixed, CTX, setup)).toMatch(/the setup network is wider .*pypi\.org.*, and q can't change egress after setup/);
    // Narrower: setup would run with the runtime network, so it's refused too, never quietly wider than asked.
    expect(problem(limited("a.example", "pypi.org"), fixed, CTX, limited("pypi.org"))).toMatch(/the setup network is narrower .*a\.example.*, and q can't change egress after setup, so setup would run with the runtime network/);
    expect(problem(limited("a.example", "pypi.org"), live, CTX, limited("pypi.org"))).toMatch(/the setup network until setup ends/);
    // Open at runtime, limited for setup: applied where the provider switches live, refused elsewhere.
    expect(problem({ mode: "open" }, live, CTX, limited("pypi.org"))).toMatch(/until setup ends; open after/);
    const open = networkSteps(undefined, live, CTX, limited("pypi.org"));
    expect(open.create?.allow.map((e) => e.text)).toEqual(["pypi.org"]);
    expect(open.afterSetup?.mode).toBe("open");
    expect(problem({ mode: "open" }, fixed, CTX, limited("pypi.org"))).toMatch(/the setup network is narrower .*, and q can't change egress after setup/);
    const steps = networkSteps(limited("a.example"), live, CTX, setup);
    expect(steps.create?.allow.map((e) => e.text)).toEqual(["a.example", "pypi.org"]);
    expect(steps.afterSetup?.allow.map((e) => e.text)).toEqual(["a.example"]);
    expect(networkSteps(limited("a.example"), fake("n"), CTX)).toEqual({});
  });
});

// ---- the router ---------------------------------------------------------------------------------

const tier = { kind: "monthly-credit" as const, usd: 30 };
const shells: LocalShell[] = [];
const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) for (const id of Object.keys((await r.ledger.read()).sandboxes)) await rm(`/tmp/sbr-env/${id}`, { recursive: true, force: true });
  for (const s of shells.splice(0)) await s.cleanup();
});

function shell(id: string, egress?: ProviderEgress, rate = 0.00001): LocalShell {
  const s = localShellProvider({ id, tier, rate, ...(egress ? { info: { egress } } : {}) });
  shells.push(s);
  return s;
}
function routerFor(providers: ProviderAdapter[], envs: EnvironmentSpec[] = []) {
  const r = new SandboxRouter({ providers, ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore(envs), bringUp: { pollMs: 50 } });
  routers.push(r);
  return r;
}

/** Records the order of network changes, file writes and commands on a local-shell adapter. */
function traced(s: LocalShell, events: string[], fail?: () => boolean): LocalShell {
  const exec = s.exec.bind(s);
  const writeFile = s.writeFile!.bind(s);
  s.exec = (id, command, o, ctx) => (events.push(`exec ${command.slice(0, 30).replace(/\s+/g, " ")}`), exec(id, command, o, ctx));
  s.writeFile = (id, path, data, ctx) => (events.push(`write ${path}`), writeFile(id, path, data, ctx));
  s.setNetwork = async (_id: string, n: CompiledNetwork) => {
    events.push(`network ${n.mode} ${n.allow.map((e) => e.text).join(",")}`.trim());
    if (fail?.()) throw new Error("policy API down");
  };
  return s;
}

describe("the router hands a policy only to adapters that express it", () => {
  it("none to a toggle-only provider; limited to it is skipped; open with no deny list hands nothing", async () => {
    const a = shell("a", allowlist({ control: "toggle" }));
    const r = routerFor([a]);
    const sbx = await r.create({ network: { mode: "none" } });
    expect(a.specs.get(sbx.providerSandboxId)!.compiledNetwork).toMatchObject({ mode: "none", allow: [], dns: false });
    expect(a.specs.get(sbx.providerSandboxId)).not.toHaveProperty("network");
    await expect(r.create({ network: limited("a.example") })).rejects.toThrow(/a: skipped \(network "limited": a can only turn egress on or off/);
    const open = await r.create({});
    expect(a.specs.get(open.providerSandboxId)).not.toHaveProperty("compiledNetwork");
  });

  it("an adapter with no egress never gets a policy: it is skipped, and the one that can express it is used", async () => {
    const plain = shell("plain", undefined, 0.000001);
    const able = shell("able", allowlist());
    const r = routerFor([plain, able]);
    const sbx = await r.create({ network: limited("a.example"), strategy: "cheapest" });
    expect(sbx.provider).toBe("able");
    expect(sbx.route[0]).toMatchObject({ provider: "plain", outcome: "skipped" });
    expect(plain.specs.size).toBe(0);
    expect(able.specs.get(sbx.providerSandboxId)!.compiledNetwork!.allow.map((e) => e.text)).toEqual(["a.example"]);
  });
});

describe("bring-up applies the network at the right moments", () => {
  it("after create: applied and confirmed before any file or command, enforcement on the record", async () => {
    const events: string[] = [];
    const a = traced(shell("a", allowlist({ setAt: "after-create" })), events);
    const r = routerFor([a], [{ name: "py", network: limited("pypi.org"), files: { "cfg.txt": { content: "x" } }, setup: { script: "echo ok > done.txt" } }]);
    const sbx = await r.create({ environment: "py" });
    expect(events[0]).toBe("network limited pypi.org");
    expect(events.filter((e) => e.startsWith("network"))).toHaveLength(1);
    expect(a.specs.get(sbx.providerSandboxId)).not.toHaveProperty("compiledNetwork");
    expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.network).toEqual({ mode: "limited", enforcement: "provider", policy: { mode: "limited", allow: ["pypi.org"] } });
  });

  it("after create with nothing else to bring up: still applied before create returns", async () => {
    const events: string[] = [];
    const a = traced(shell("a", allowlist({ setAt: "after-create" })), events);
    const r = routerFor([a]);
    await r.create({ network: { mode: "none" } });
    expect(events).toEqual(["network none"]);
  });

  it("a lock that fails: the box is discarded and the next provider is tried, with a health sample", async () => {
    const events: string[] = [];
    const a = traced(shell("a", allowlist({ setAt: "after-create" }), 0.000001), events, () => true);
    const b = shell("b", allowlist());
    const r = routerFor([a, b]);
    const sbx = await r.create({ network: limited("pypi.org"), strategy: "cheapest" });
    expect(sbx.provider).toBe("b");
    expect(sbx.route[0]).toMatchObject({ provider: "a", outcome: "failed" });
    expect(sbx.route[0]!.detail).toMatch(/network lock: .*policy API down/);
    expect(a.killed).toEqual(a.created);
    expect((await r.ledger.read()).health["a"]!.some((x) => !x.ok)).toBe(true);
  });

  it("a wider setup network: at create, then narrowed to the runtime one after setup and the ready check", async () => {
    const events: string[] = [];
    const a = traced(shell("a", allowlist({ liveUpdate: true })), events);
    const r = routerFor([a], [{ name: "py", network: limited("pypi.org"), setup: { script: "echo ok > done.txt", network: limited("pypi.org", "files.pythonhosted.org"), ready: { command: "test -f done.txt" } } }]);
    const sbx = await r.create({ environment: "py" });
    expect(a.specs.get(sbx.providerSandboxId)!.compiledNetwork!.allow.map((e) => e.text)).toEqual(["files.pythonhosted.org", "pypi.org"]);
    expect(events.at(-1)).toBe("network limited pypi.org");
    const lastExec = events.map((e, i) => [e, i] as const).filter(([e]) => e.startsWith("exec")).at(-1)![1];
    expect(events.indexOf("network limited pypi.org")).toBeGreaterThan(lastExec);
  });

  it("a wider setup network on a provider that can't change it live: skipped, with the reason", async () => {
    const a = shell("a", allowlist());
    const r = routerFor([a], [{ name: "py", network: limited("pypi.org"), setup: { script: "true", network: limited("pypi.org", "files.pythonhosted.org") } }]);
    await expect(r.create({ environment: "py" })).rejects.toThrow(/the setup network is wider .*files\.pythonhosted\.org.*, and a can't change egress after setup/);
  });
});
