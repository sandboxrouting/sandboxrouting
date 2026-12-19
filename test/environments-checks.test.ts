// Recorded `sbr environment check` results (docs/environments.md, "Checking it"): one record per
// provider, facet and environment in the ledger; a failed network check downgrades the provider for
// the enforcement it failed for, derived on read, until a later check passes or it is older than
// environments.checks.maxAgeDays; scheduled checks run what is due, within a budget, one box per
// provider at a time, killing every box.

import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  MemoryEnvironmentStore,
  MemoryLedger,
  SandboxRouter,
  checkRecords,
  defineProvider,
  latestChecks,
  networkCheckFailures,
  networkFacet,
  recordCheck,
  type CheckRecord,
  type EnvironmentPlanContext,
  type EnvironmentSpec,
  type NetworkPolicy,
  type ProviderAdapter,
  type ProviderCheck,
  type ProviderEgress,
} from "../src/index.js";
import { checkDue } from "../src/core/environments/checks.js";
import { emptyLedger } from "../src/core/ledger.js";
import { createServer } from "../src/server/http.js";
import { checkHostedConfig } from "../src/hosted/config.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const ALLOW: ProviderEgress = { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", enforced: "outside", dnsWithAllowlist: "allowed" };

/**
 * A provider whose boxes answer the check's commands: probes of allowed destinations reach them;
 * probes that should be blocked are blocked, unless `leaky()` says the box's egress control leaks.
 */
function probeBox(id: string, o: { leaky?: () => boolean; gate?: Promise<void>; execThrows?: () => boolean; egress?: ProviderEgress } = {}) {
  let n = 0;
  const killed: string[] = [];
  const created: string[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id,
      name: id,
      homepage: "https://example.test",
      env: [],
      capabilities: [],
      isolation: "microvm",
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      egress: o.egress ?? ALLOW,
    },
    async create() {
      const psid = `${id}-${++n}`;
      created.push(psid);
      return { providerSandboxId: psid };
    },
    async exec(_psid, cmd) {
      if (o.execThrows?.()) throw new Error("connection reset while the command ran");
      if (cmd.includes("os-release")) {
        await o.gate;
        return { stdout: 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n', stderr: "", exitCode: 0 };
      }
      if (cmd.includes("sbr_probe()")) {
        const lines = [...cmd.matchAll(/printf '%s %s\\n' '([a-z]\d+)'/g)].map(([, key]) => `${key} ${key!.startsWith("a") || o.leaky?.() ? "reachable" : "blocked ConnectionRefusedError: [Errno 111] refused"}`);
        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }
      if (cmd.includes("flushed:")) return { stdout: "flushed:\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill(psid) {
      killed.push(psid);
    },
  });
  return { adapter, killed, created };
}

const ENVS: EnvironmentSpec[] = [
  { name: "offline", network: { mode: "none" } },
  { name: "locked", network: { mode: "limited", allow: ["api.example.com"] } },
  { name: "open", cpu: 1 },
];

function routerWith(adapters: ProviderAdapter[], config: object = {}) {
  const clock = { t: T0 };
  const router = new SandboxRouter({
    providers: adapters,
    ledger: new MemoryLedger(),
    env: {},
    now: () => clock.t,
    environments: new MemoryEnvironmentStore(ENVS),
    config: { providers: Object.fromEntries(adapters.map((a) => [a.info.id, { freeTier: { kind: "unlimited" } }])), ...config },
  });
  return { router, clock };
}

const check = (over: Partial<ProviderCheck>): ProviderCheck => ({ provider: "p", status: "checked", rows: [], passed: 0, failed: 0, skipped: 0, ...over });
const HEAD = { name: "offline", version: "1", hash: "abcdefabcdef" };

describe("check records", () => {
  it("one per facet the run had: start always, network, reach and secrets from their rows; failing rows without values, capped", () => {
    const rows: ProviderCheck["rows"] = [
      { check: "start", expect: "boots", result: "pass", detail: "Debian" },
      { check: "allow", target: "api.example.com", expect: "reachable", result: "pass" },
      ...Array.from({ length: 12 }, (_, i) => ({ check: "blocked" as const, target: `example.com:${i}`, expect: "blocked", result: "fail" as const, detail: "reachable".padEnd(400, ".") })),
      { check: "variables", target: "TOKEN", expect: "placeholder", result: "fail", detail: "not a placeholder: the value may be in the box" },
      { check: "variables", target: "MODE", expect: "equal", result: "pass" },
    ];
    const recs = checkRecords(HEAD, check({ rows, sandbox: "sbr_1", network: { mode: "limited", enforcement: "provider" } }), "2026-12-01T10:00:00.000Z");
    expect(recs.map((r) => [r.facet, r.result])).toEqual([
      ["start", "pass"],
      ["network", "fail"],
      ["reach", "pass"],
      ["secrets", "fail"],
    ]);
    const net = recs[1]!;
    expect(net).toMatchObject({ provider: "p", environment: "offline", version: "1", hash: "abcdefabcdef", enforcement: "provider", mode: "limited", sandbox: "sbr_1" });
    expect(net.failed).toHaveLength(10);
    expect(net.failed![0]!.detail!.length).toBeLessThanOrEqual(301);
    expect(recs[3]!.failed).toEqual([{ check: "variables", target: "TOKEN", expect: "placeholder", detail: "not a placeholder: the value may be in the box" }]);
    // A box that wasn't made: only start, with why.
    expect(checkRecords(HEAD, check({ status: "failed", reason: "quota" }), "2026-12-01T10:00:00.000Z")).toEqual([
      { provider: "p", facet: "start", environment: "offline", version: "1", hash: "abcdefabcdef", checkedAt: "2026-12-01T10:00:00.000Z", result: "fail", reason: "quota" },
    ]);
    expect(checkRecords(HEAD, check({ status: "skipped", reason: "not configured" }), "2026-12-01T10:00:00.000Z")[0]!.result).toBe("skip");
  });

  it("a record is replaced only by a newer one; the latest per provider and facet across environments", () => {
    const data = emptyLedger();
    const at = (ms: number) => new Date(ms).toISOString();
    const rec = (environment: string, ms: number, result: CheckRecord["result"]): CheckRecord => ({ provider: "p", facet: "network", environment, version: "1", hash: "h", checkedAt: at(ms), result, enforcement: "provider" });
    recordCheck(data, [rec("a", T0, "pass")], T0);
    recordCheck(data, [rec("a", T0 - 1000, "fail")], T0);
    expect(Object.values(data.environmentChecks).map((r) => r.result)).toEqual(["pass"]);
    recordCheck(data, [rec("b", T0 + 1000, "fail")], T0);
    expect(latestChecks(data)).toMatchObject([{ environment: "b", result: "fail" }]);
    expect(latestChecks(data, { environment: "a" })).toMatchObject([{ environment: "a", result: "pass" }]);
    // Very old records go at the next write.
    recordCheck(data, [], T0 + 400 * DAY);
    expect(data.environmentChecks).toEqual({});
  });
});

describe("the downgrade, derived on read", () => {
  const rec = (ms: number, result: CheckRecord["result"], enforcement: CheckRecord["enforcement"] = "provider", environment = "offline"): CheckRecord => ({
    provider: "p",
    facet: "network",
    environment,
    version: "1",
    hash: "h",
    checkedAt: new Date(ms).toISOString(),
    result,
    enforcement,
    ...(result === "fail" ? { failed: [{ check: "blocked", target: "example.com:443", expect: "blocked" }] } : {}),
  });

  it("a failed check downgrades its enforcement; a later pass, or age past maxAgeDays, clears it; a skip doesn't", () => {
    const data = emptyLedger();
    recordCheck(data, [rec(T0, "fail")], T0);
    expect(networkCheckFailures(data, "p", T0, 30)).toEqual([{ enforcement: "provider", at: "2026-12-01T10:00:00.000Z", row: "blocked example.com:443: expected blocked" }]);
    expect(networkCheckFailures(data, "q", T0, 30)).toEqual([]);
    // Older than maxAgeDays: ignored, not a downgrade.
    expect(networkCheckFailures(data, "p", T0 + 31 * DAY, 30)).toEqual([]);
    expect(networkCheckFailures(data, "p", T0 + 31 * DAY, 60)).toHaveLength(1);
    // A run that probed nothing doesn't clear it; a pass for another enforcement doesn't either.
    recordCheck(data, [rec(T0 + 1000, "skip", "provider", "locked")], T0);
    recordCheck(data, [rec(T0 + 2000, "pass", "router", "open")], T0);
    expect(networkCheckFailures(data, "p", T0 + 3000, 30).map((f) => f.enforcement)).toEqual(["provider"]);
    // A later pass for it does (with any environment).
    recordCheck(data, [rec(T0 + 4000, "pass", "provider", "locked")], T0);
    expect(networkCheckFailures(data, "p", T0 + 5000, 30)).toEqual([]);
  });

  const limited: NetworkPolicy = { mode: "limited", allow: ["api.example.com"] };
  const failed = (enforcement: "provider" | "router"): EnvironmentPlanContext => ({ networkChecks: { p: [{ enforcement, at: "2026-12-01T10:00:00.000Z", row: "blocked example.com:443: expected blocked" }] } });
  const facet = (policy: NetworkPolicy, a: ProviderAdapter, ctx: EnvironmentPlanContext) => {
    const f = networkFacet(policy, a, ctx);
    return "problem" in f ? f.problem : `${f.enforcement} via ${f.via}`;
  };

  it("the facet: a failed provider check rules out its own control and a lock to the router's proxy; a failed router check only the proxy", () => {
    const p = probeBox("p").adapter;
    const why = 'network "limited": its last network check failed on 2026-12-01: blocked example.com:443: expected blocked';
    expect(facet(limited, p, {})).toBe("provider via p's egress policy");
    expect(facet(limited, p, failed("provider"))).toBe(why);
    expect(facet({ mode: "none" }, p, failed("provider"))).toBe(why.replace("limited", "none"));
    // The router's proxy, for a provider that can't express the list but can lock to the proxy.
    const proxy: EnvironmentPlanContext = { routerProxy: { available: true, endpoint: { host: "203.0.113.5", port: 3128 } } };
    const wild: NetworkPolicy = { mode: "limited", allow: ["*.example.com"] };
    const hostsOnly = probeBox("p", { egress: { ...ALLOW, match: ["host", "cidr4"] } }).adapter;
    expect(facet(wild, hostsOnly, proxy)).toBe("router via the router's proxy");
    expect(facet(wild, hostsOnly, { ...proxy, ...failed("router") })).toBe(why);
    expect(facet(wild, hostsOnly, { ...proxy, ...failed("provider") })).toBe(why);
    // A router failure leaves the provider's own control alone; and another provider's failure is not this one's.
    expect(facet(limited, p, { ...proxy, ...failed("router") })).toBe("provider via p's egress policy");
    expect(facet(limited, probeBox("q").adapter, failed("provider"))).toBe("provider via q's egress policy");
    // An open policy enforces nothing, so nothing is downgraded.
    expect(facet({ mode: "open" }, p, failed("provider"))).toBe("none via undefined");
  });
});

describe("check, recorded; routing reads it", () => {
  it("a leaky provider is skipped after its check fails, says why and when, and is used again once a check passes", async () => {
    let leaky = true;
    const p = probeBox("p", { leaky: () => leaky });
    const q = probeBox("q");
    const { router, clock } = routerWith([p.adapter, q.adapter]);
    const first = await router.environments.check("offline", { providers: ["p", "q"] });
    expect(first.providers.map((x) => [x.provider, x.status, x.failed])).toEqual([
      ["p", "checked", 7],
      ["q", "checked", 0],
    ]);
    // Every box killed.
    expect(p.killed).toEqual(p.created);
    expect(q.killed).toEqual(q.created);
    const recorded = await router.environments.checks({ provider: "p" });
    expect(recorded.map((r) => [r.facet, r.result])).toEqual([
      ["start", "pass"],
      ["network", "fail"],
    ]);
    expect(recorded.find((r) => r.facet === "network")).toMatchObject({ enforcement: "provider", mode: "none", environment: "offline", failed: expect.arrayContaining([{ check: "blocked", target: "example.com:443", expect: "blocked", detail: "reachable" }]) });

    clock.t += 3600_000;
    const plan = await router.environments.plan("offline");
    const why = 'environment offline: network "none": its last network check failed on 2026-12-01: blocked example.com:443: expected blocked';
    expect(plan.route.skipped).toContainEqual({ provider: "p", reason: why });
    expect(plan.route.ordered.map((e) => e.provider)).toEqual(["q"]);
    expect(plan.providers.find((x) => x.provider === "p")!.lastCheck).toEqual({ checkedAt: "2026-12-01T10:00:00.000Z", environment: "offline", network: "fail", downgraded: why.replace('environment offline: network "none": ', "") });
    expect(plan.providers.find((x) => x.provider === "q")!.lastCheck).toMatchObject({ network: "pass" });
    expect(plan.providers.find((x) => x.provider === "p")!.plan.problem).toBe(why);
    // Any environment that needs the provider's egress control: limited too. Open doesn't.
    expect((await router.plan({ environment: "locked" })).skipped).toContainEqual({ provider: "p", reason: why.replace("offline", "locked").replace('"none"', '"limited"') });
    expect((await router.plan({ environment: "open" })).ordered.map((e) => e.provider).sort()).toEqual(["p", "q"]);
    await expect(router.create({ environment: "offline", providers: ["p"] })).rejects.toThrow(/its last network check failed/);

    // Fixed: a check still makes its box there (recorded results left out for it), passes, and clears it.
    leaky = false;
    const again = await router.environments.check("offline");
    expect(again.providers.map((x) => [x.provider, x.status, x.failed])).toEqual([
      ["p", "checked", 0],
      ["q", "checked", 0],
    ]);
    expect((await router.environments.plan("offline")).route.ordered.map((e) => e.provider).sort()).toEqual(["p", "q"]);
  });

  it("--no-record (record: false) leaves the ledger alone; a result older than maxAgeDays stops downgrading", async () => {
    const p = probeBox("p", { leaky: () => true });
    const { router, clock } = routerWith([p.adapter], { environments: { checks: { maxAgeDays: 7 } } });
    await router.environments.check("offline", { record: false });
    expect(await router.environments.checks()).toEqual([]);
    await router.environments.check("offline");
    expect((await router.plan({ environment: "offline" })).ordered).toEqual([]);
    clock.t += 8 * DAY;
    expect((await router.plan({ environment: "offline" })).ordered.map((e) => e.provider)).toEqual(["p"]);
    // Still listed, with its date.
    expect((await router.environments.checks()).find((r) => r.facet === "network")).toMatchObject({ result: "fail", checkedAt: "2026-12-01T10:00:00.000Z" });
  });

  it("one check box per provider at a time; the box is killed when a probe throws", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const p = probeBox("p", { gate });
    const { router } = routerWith([p.adapter]);
    const slow = router.environments.check("offline");
    await new Promise((r) => setTimeout(r, 20));
    const second = await router.environments.check("offline", { providers: ["p"], record: false });
    expect(second.providers[0]).toMatchObject({ status: "skipped", reason: expect.stringMatching(/^a check is already running on p \(sandbox sbr_/) });
    // Not every create on it: an ordinary box goes ahead.
    const sbx = await router.create({ providers: ["p"] });
    await sbx.kill();
    open();
    expect((await slow).providers[0]!.status).toBe("checked");

    let throws = true;
    const t = probeBox("t", { execThrows: () => throws });
    const r2 = routerWith([t.adapter]).router;
    const failed = await r2.environments.check("offline");
    expect(failed.providers[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/connection reset/) });
    expect(t.killed).toEqual(t.created);
    expect((await r2.environments.checks()).map((r) => [r.facet, r.result])).toEqual([["start", "fail"]]);
    throws = false;
  });
});

describe("scheduled checks", () => {
  it("runs what is due, most overdue first; nothing again until everyHours passed; providers default to routing's (a downgraded one included)", async () => {
    const p = probeBox("p", { leaky: () => true });
    const q = probeBox("q");
    const { router, clock } = routerWith([p.adapter, q.adapter], {
      environments: { checks: { schedule: [{ environment: "offline", everyHours: 24 }, { environment: "locked", providers: ["q"], everyHours: 12 }] } },
    });
    const r1 = await router.environments.runScheduledChecks();
    expect(r1.ran.map((x) => `${x.environment}/${x.provider}`).sort()).toEqual(["locked/q", "offline/p", "offline/q"]);
    expect([r1.passed, r1.failed, r1.deferred, r1.errors]).toEqual([2, 1, 0, []]);
    expect(p.killed).toEqual(p.created);
    expect(q.killed).toEqual(q.created);

    clock.t += 3600_000;
    expect((await router.environments.runScheduledChecks()).ran).toEqual([]);
    // 13 h later: only the 12-hourly one is due.
    clock.t += 12 * 3600_000;
    expect((await router.environments.runScheduledChecks()).ran.map((x) => `${x.environment}/${x.provider}`)).toEqual(["locked/q"]);
    // A day later: p is downgraded in routing, and still checked by the schedule.
    clock.t += 24 * 3600_000;
    expect((await router.plan({ environment: "offline" })).ordered.map((e) => e.provider)).toEqual(["q"]);
    const r4 = await router.environments.runScheduledChecks({ maxProviders: 1 });
    expect(r4.ran).toHaveLength(1);
    expect(r4.deferred).toBe(2);
    // Most overdue first: offline (checked 37 h ago, every 24 h) before locked (24 h ago, every 12 h)... by how far past due.
    expect(r4.ran[0]!.environment).toBe("offline");
  });

  it("budgetMs: none starts once it is spent (0 counts what is due); an unknown environment is an error, not a stop", async () => {
    const p = probeBox("p");
    const { router, clock } = routerWith([p.adapter], {
      environments: { checks: { schedule: [{ environment: "offline", everyHours: 24 }, { environment: "gone", everyHours: 24 }, { environment: "locked", providers: ["p"], everyHours: 24 }] } },
    });
    const none = await router.environments.runScheduledChecks({ budgetMs: 0 });
    expect([none.ran.length, none.deferred]).toEqual([0, 2]);
    expect(none.errors).toEqual([{ environment: "gone", error: 'environment "gone" not found' }]);
    expect(p.created).toEqual([]);
    // Each check takes 10 minutes on this clock: a 5-minute budget lets one start.
    const slow = probeBox("s");
    const s2 = routerWith([slow.adapter], { environments: { checks: { schedule: [{ environment: "offline", everyHours: 24 }, { environment: "locked", providers: ["s"], everyHours: 24 }] } } });
    const orig = slow.adapter.create.bind(slow.adapter);
    slow.adapter.create = async (spec, ctx) => {
      s2.clock.t += 10 * 60_000;
      return orig(spec, ctx);
    };
    const r = await s2.router.environments.runScheduledChecks({ budgetMs: 5 * 60_000 });
    expect([r.ran.length, r.deferred]).toEqual([1, 1]);
    void clock;
  });

  it("due-ness is derived from the records: none, older than everyHours, or not", () => {
    const data = emptyLedger();
    expect(checkDue(data, "offline", "p", 24, T0)).toMatchObject({ due: true });
    recordCheck(data, [{ provider: "p", facet: "start", environment: "offline", version: "1", hash: "h", checkedAt: new Date(T0).toISOString(), result: "pass" }], T0);
    expect(checkDue(data, "offline", "p", 24, T0 + 23 * 3600_000)).toMatchObject({ due: false, last: "2026-12-01T10:00:00.000Z" });
    expect(checkDue(data, "offline", "p", 24, T0 + 24 * 3600_000)).toMatchObject({ due: true });
    expect(checkDue(data, "locked", "p", 24, T0)).toMatchObject({ due: true });
  });
});

describe("surfaces", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  });

  it("GET /v1/environments/checks lists the latest results, filtered by provider", async () => {
    const { router } = routerWith([probeBox("p", { leaky: () => true }).adapter, probeBox("q").adapter]);
    await router.environments.check("offline");
    const server = createServer(router);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/environments/checks`;
    const all = (await (await fetch(base)).json()) as CheckRecord[];
    expect(all.map((r) => `${r.provider}/${r.facet}/${r.result}`).sort()).toEqual(["p/network/fail", "p/start/pass", "q/network/pass", "q/start/pass"]);
    const onlyQ = (await (await fetch(`${base}?provider=q`)).json()) as CheckRecord[];
    expect(onlyQ.every((r) => r.provider === "q")).toBe(true);
  });

  it("hosted config: takes a schedule, at least every 6 hours, on the hosted catalog's providers", () => {
    expect(checkHostedConfig({ environments: { checks: { maxAgeDays: 14, schedule: [{ environment: "ci", providers: ["e2b"], everyHours: 6 }] } } })).toMatchObject({ ok: true });
    expect(checkHostedConfig({ environments: { checks: { schedule: [{ environment: "ci", everyHours: 2 }] } } })).toEqual({ ok: false, message: expect.stringMatching(/^environments\.checks\.schedule\.0\.everyHours: at least 6 on the hosted router/) });
    expect(checkHostedConfig({ environments: { checks: { schedule: [{ environment: "ci", providers: ["docker"], everyHours: 24 }] } } })).toEqual({ ok: false, message: "environments.checks.schedule.0.providers: docker isn't a provider the hosted router runs" });
    expect(checkHostedConfig({ environments: { checks: { schedule: Array.from({ length: 11 }, () => ({ environment: "ci", everyHours: 24 })) } } })).toMatchObject({ ok: false, message: expect.stringMatching(/at most 10/) });
    expect(checkHostedConfig({ environments: { checks: { schedule: [{ environment: "ci" }] } } })).toMatchObject({ ok: false, message: expect.stringMatching(/everyHours/) });
  });
});
