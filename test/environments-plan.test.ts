// Compiling an environment for a provider: the facets and their skip reasons, as `sbr route`
// shows them (assess), and router.environments.{list,get,plan}.

import { describe, expect, it } from "vitest";
import { checkCallerSpec, environmentPlan, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, type EnvironmentSpec, type ResolvedSpec } from "../src/index.js";
import { fakeProvider } from "./fake.js";

const tier = { kind: "monthly-credit" as const, usd: 30 };

function setup(envs: EnvironmentSpec[], config: object = {}) {
  const a = fakeProvider({ id: "alpha", tier, capabilities: ["customImage"] });
  const b = fakeProvider({ id: "beta", tier });
  Object.assign(b.info, { maxExecSec: 30, detached: false });
  const c = fakeProvider({ id: "gamma", tier });
  Object.assign(c.info, { maxExecSec: 30 });
  const store = new MemoryEnvironmentStore(envs);
  const router = new SandboxRouter({ providers: [a, b, c], ledger: new MemoryLedger(), env: {}, config, environments: store });
  return { router, store, a, b, c };
}

const skips = (p: { skipped: { provider: string; reason: string }[] }) => Object.fromEntries(p.skipped.map((s) => [s.provider, s.reason]));

describe("environmentPlan facets", () => {
  const base = (over: Partial<ResolvedSpec>): ResolvedSpec => ({ cpu: 1, memoryMiB: 1024, timeoutSec: 300, env: {}, metadata: {}, ...over });
  const applied = (name: string, extra: object = {}) => ({ name, version: "abc", hash: "abc", ref: `${name}@abc`, ...extra });
  const { a, b, c } = setup([]);

  it("start: a template, an image on a customImage provider, else the default", () => {
    expect(environmentPlan(base({ environment: applied("py"), template: { alpha: "tpl" } }), a).start).toEqual({ via: "template", ref: "tpl" });
    expect(environmentPlan(base({ environment: applied("py"), image: "python:3.12" }), a).start).toEqual({ via: "image", ref: "python:3.12" });
    const noImage = environmentPlan(base({ environment: applied("py"), image: "python:3.12" }), c);
    expect(noImage.problem).toBe("environment py: cannot run an arbitrary image (give a template for it instead)");
    expect(environmentPlan(base({ environment: applied("py") }), c)).toMatchObject({ start: { via: "default" }, network: { mode: "open", enforcement: "none" }, env: { via: "create" } });
  });

  it("network: open is fine everywhere; limited, none and deny lists need a provider that can enforce them", () => {
    expect(environmentPlan(base({ environment: applied("py"), network: { mode: "open" } }), a).problem).toBeUndefined();
    expect(environmentPlan(base({ environment: applied("py"), network: { mode: "limited", allow: ["x.example.com"] } }), a).problem).toBe(
      'environment py: network "limited": alpha can\'t limit egress',
    );
    expect(environmentPlan(base({ environment: applied("py"), network: { mode: "none" } }), a).problem).toMatch(/network "none"/);
    expect(environmentPlan(base({ environment: applied("py"), network: { mode: "open", deny: ["x.example.com"] } }), a).problem).toMatch(/deny list/);
    // A request's own network, with no environment: the same verdict, without the prefix.
    expect(environmentPlan(base({ network: { mode: "none" } }), a).problem).toBe('network "none": alpha can\'t limit egress');
  });

  it("setup: detached where the provider keeps detached processes; else it must fit one command", () => {
    const long = base({ environment: applied("py", { setup: { script: "sleep 100", timeoutSec: 600 } }) });
    expect(environmentPlan(long, c)).toMatchObject({ setup: { via: "on-create", detached: true } });
    expect(environmentPlan(long, c).problem).toBeUndefined();
    expect(environmentPlan(long, b).problem).toBe("environment py: setup may run 600s, over beta's 30s per command, and it can't keep a detached process");
    const short = base({ environment: applied("py", { setup: { script: "true", timeoutSec: 20 } }) });
    expect(environmentPlan(short, b)).toMatchObject({ setup: { via: "on-create", detached: false } });
    expect(environmentPlan(short, b).problem).toBeUndefined();
    // The default time limit (900 s) is over beta's 30 s too.
    expect(environmentPlan(base({ environment: applied("py", { setup: { script: "true" } }) }), b).problem).toMatch(/setup may run 900s/);
  });

  it("repos: archives from GitHub, git elsewhere, and what neither can do yet", () => {
    const repos = (r: object[]) => environmentPlan(base({ environment: applied("py", { repos: r }) }), a);
    expect(repos([{ url: "https://github.com/acme/app" }]).repos).toEqual({ via: "archive" });
    expect(repos([{ url: "https://github.com/acme/app" }, { url: "https://gitlab.com/acme/lib" }]).repos).toEqual({ via: "git" });
    expect(repos([{ url: "https://gitlab.com/acme/lib", via: "archive" }]).problem).toMatch(/fetches archives from GitHub only; use via "git"/);
    expect(repos([{ url: "https://gitlab.com/acme/lib", auth: { secret: "T" } }]).problem).toMatch(/a clone with auth .* use via "archive"/);
    expect(repos([{ url: "https://github.com/acme/app", auth: { secret: "T" } }]).problem).toBeUndefined();
  });
});

describe("routing with an environment", () => {
  it("skips providers with reasons prefixed by the environment's name", async () => {
    const { router } = setup([
      { name: "py", setup: { script: "pip install x" } },
      { name: "locked-down", network: { mode: "limited", allow: ["pypi.org"] } },
    ]);
    const plan = await router.plan({ environment: "py" });
    expect(plan.ordered.map((e) => e.provider).sort()).toEqual(["alpha", "gamma"]);
    expect(skips(plan)).toEqual({ beta: "environment py: setup may run 900s, over beta's 30s per command, and it can't keep a detached process" });
    const ld = await router.plan({ environment: "locked-down" });
    expect(ld.ordered).toEqual([]);
    expect(skips(ld)).toEqual({
      alpha: 'environment locked-down: network "limited": alpha can\'t limit egress',
      beta: 'environment locked-down: network "limited": beta can\'t limit egress',
      gamma: 'environment locked-down: network "limited": gamma can\'t limit egress',
    });
  });

  it("the merged fields route like any request: providers, image, isolation", async () => {
    const { router } = setup([{ name: "py", image: "python:3.12", providers: ["alpha", "gamma"] }]);
    const plan = await router.plan({ environment: "py" });
    expect(plan.ordered.map((e) => e.provider)).toEqual(["alpha"]);
    expect(skips(plan)).toEqual({ beta: "not in the request's provider list", gamma: "cannot run an arbitrary image (give a template for it instead)" });
    const all = await router.planAll({ environment: "py" });
    for (const p of Object.values(all)) expect(p.ordered.map((e) => e.provider)).toEqual(["alpha"]);
  });

  it("an unknown environment, or a version that doesn't exist, is invalid and names it", async () => {
    const { router } = setup([{ name: "py" }]);
    await expect(router.plan({ environment: "nope" })).rejects.toMatchObject({ kind: "invalid", message: 'environment "nope" not found' });
    await expect(router.plan({ environment: "py@000000000000" })).rejects.toMatchObject({ kind: "invalid", message: 'environment "py@000000000000" not found' });
    await expect(router.create({ environment: "nope" })).rejects.toMatchObject({ kind: "invalid" });
    expect((await router.ledger.read()).sandboxes).toEqual({});
  });

  it("config's default environment applies to a request with none; environment \"\" opts out", async () => {
    const { router } = setup([{ name: "only-alpha", providers: ["alpha"] }], { environments: { default: "only-alpha" } });
    expect((await router.plan({})).ordered.map((e) => e.provider)).toEqual(["alpha"]);
    expect((await router.plan({ environment: "" })).ordered.map((e) => e.provider).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("a request's network that would widen the environment's is invalid; a bad one too", async () => {
    const { router } = setup([{ name: "ld", network: { mode: "limited", allow: ["pypi.org"] } }]);
    await expect(router.plan({ environment: "ld", network: { mode: "open" } })).rejects.toThrow(/environment ld: network: mode "open" is wider/);
    await expect(router.plan({ network: { mode: "sideways" } as never })).rejects.toMatchObject({ kind: "invalid" });
  });

  it("an inline environment (the SDK's) routes; REST and MCP may name environments only", async () => {
    const { router } = setup([]);
    const plan = await router.plan({ environment: { name: "adhoc", providers: ["gamma"] } });
    expect(plan.ordered.map((e) => e.provider)).toEqual(["gamma"]);
    expect(() => checkCallerSpec({ environment: { name: "adhoc", files: { x: { path: "/etc/passwd" } } } })).toThrow(/inline definitions are for the SDK only/);
    expect(() => checkCallerSpec({ environment: "py@3f2c9a1e7b4d" })).not.toThrow();
  });

  it("resolve() refuses a request whose environment isn't merged", () => {
    const { router } = setup([]);
    expect(() => router.resolve({ environment: "py" })).toThrow(/resolveRequest/);
    expect(router.resolve({ environment: "" })).not.toHaveProperty("environment");
  });
});

describe("router.environments", () => {
  it("lists, gets and plans", async () => {
    const { router, store } = setup([{ name: "py", description: "Python", setup: { script: "true" } }]);
    const [summary] = await router.environments.list();
    expect(summary).toMatchObject({ name: "py", description: "Python" });
    expect(summary!.version).toBe(summary!.hash);
    expect((await router.environments.get("py"))?.spec.setup?.script).toBe("true");
    expect(await router.environments.get("nope")).toBeUndefined();
    const report = await router.environments.plan("py");
    expect(report).toMatchObject({ name: "py", hash: summary!.hash });
    const by = Object.fromEntries(report.providers.map((p) => [p.provider, p]));
    expect(by["alpha"]).toMatchObject({ plan: { setup: { via: "on-create", detached: true } } });
    expect(by["alpha"]).not.toHaveProperty("skipped");
    expect(by["beta"]!.plan.problem).toMatch(/setup may run 900s/);
    expect(by["beta"]!.skipped).toBe(by["beta"]!.plan.problem);
    expect(report.route.ordered.map((e) => e.provider).sort()).toEqual(["alpha", "gamma"]);
    // A new version is what a later plan sees; the old one stays resolvable by hash.
    store.put({ name: "py", setup: { script: "false" } });
    expect((await router.environments.plan("py")).hash).not.toBe(summary!.hash);
    expect((await router.environments.plan(`py@${summary!.hash}`)).hash).toBe(summary!.hash);
  });
});
