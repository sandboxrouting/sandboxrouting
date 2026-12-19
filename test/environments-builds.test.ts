// Prepared builds: the lifecycle (builds.ts, one transition function), the cache key, and the
// router end to end against the local shell provider made preparable (a "snapshot" copies the
// box's directory; a create from it copies it back): prepare, lazy builds, starting from a build,
// the secret-baking check, retries with backoff, and the sweep's retire, delete and orphan GC.

import { afterEach, describe, expect, it } from "vitest";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  artifactName,
  backoffMs,
  buildKey,
  buildStatus,
  claimable,
  prepareHash,
  transitionBuild,
  type BuildRecord,
} from "../src/core/environments/builds.js";
import { MemoryEnvironmentStore, MemoryLedger, SandboxRouter, type EnvironmentSpec, type Ledger, type PreparedArtifact, type PrepareRequest, type ProviderAdapter } from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

const T0 = Date.UTC(2026, 11, 1, 12);
const tier = { kind: "monthly-credit" as const, usd: 30 };

// ------------------------------------------------------------------ the lifecycle

const planned = { key: "py@0123456789ab/a", environment: "py", version: "v1", hash: "0123456789ab", provider: "a", artifact: "sbr-py-0123456789ab", via: "snapshot" as const, prepareVersion: "1" };

describe("build lifecycle", () => {
  it("queued → building (lease) → snapshotted → ready → retired → gone", () => {
    let b = transitionBuild(undefined, { type: "queue", build: planned }, T0)!;
    expect(b).toMatchObject({ state: "queued", attempts: 0 });
    b = transitionBuild(b, { type: "claim", owner: "me", leaseSec: 60, maxAttempts: 3 }, T0)!;
    expect(b).toMatchObject({ state: "building", attempts: 1, lease: { owner: "me", until: new Date(T0 + 60_000).toISOString() } });
    // Someone else's events don't take.
    expect(transitionBuild(b, { type: "built", owner: "other", ref: "x", buildMs: 1 }, T0)).toBe(b);
    b = transitionBuild(b, { type: "snapshotted", owner: "me", ref: "img:1", bytes: 10 }, T0 + 1)!;
    expect(b).toMatchObject({ state: "building", ref: "img:1", bytes: 10 });
    b = transitionBuild(b, { type: "built", owner: "me", ref: "img:1", buildMs: 5, setupMs: 3 }, T0 + 2)!;
    expect(b).toMatchObject({ state: "ready", ref: "img:1", buildMs: 5, setupMs: 3 });
    expect(b).not.toHaveProperty("lease");
    // A lease that ran out no longer holds.
    expect(transitionBuild({ ...b, state: "building", lease: { owner: "me", until: new Date(T0).toISOString() } }, { type: "built", owner: "me", ref: "y", buildMs: 1 }, T0 + 1)!.state).toBe("building");
    b = transitionBuild(b, { type: "used" }, T0 + 3)!;
    expect(b.usedAt).toBe(new Date(T0 + 3).toISOString());
    b = transitionBuild(b, { type: "retire", reason: "superseded" }, T0 + 4)!;
    expect(b.state).toBe("retired");
    expect(transitionBuild(b, { type: "queue", build: planned, reset: true }, T0)).toBe(b);
    expect(transitionBuild(b, { type: "deleted" }, T0 + 5)).toBeUndefined();
  });

  it("failures back off and stop at maxBuildAttempts; an uncacheable one is never claimed", () => {
    let b = transitionBuild(undefined, { type: "queue", build: planned }, T0)!;
    for (let i = 1; i <= 3; i++) {
      const now = T0 + i * 10 * 3_600_000;
      expect(claimable(b, now, 3)).toBe(true);
      b = transitionBuild(b, { type: "claim", owner: "me", leaseSec: 60, maxAttempts: 3 }, now)!;
      b = transitionBuild(b, { type: "failed", owner: "me", error: `boom ${i}` }, now)!;
      expect(b).toMatchObject({ state: "failed", attempts: i, notBefore: new Date(now + backoffMs(i)).toISOString() });
      expect(claimable(b, now, 3)).toBe(false); // backing off
      expect(buildStatus(b, now, { prepareVersion: "1", maxAttempts: 3 }).status).toBe(i < 3 ? "retrying" : "failed");
    }
    expect(claimable(b, T0 + 100 * 3_600_000, 3)).toBe(false); // out of attempts
    // A person asking again starts over.
    b = transitionBuild(b, { type: "queue", build: planned, reset: true }, T0)!;
    expect(b).toMatchObject({ state: "queued", attempts: 0 });
    b = transitionBuild(transitionBuild(b, { type: "claim", owner: "me", leaseSec: 60, maxAttempts: 3 }, T0)!, { type: "failed", owner: "me", error: "x", uncacheable: "writes a secret" }, T0)!;
    expect(claimable(b, T0 + 100 * 3_600_000, 3)).toBe(false);
    expect(buildStatus(b, T0, { prepareVersion: "1", maxAttempts: 3 })).toMatchObject({ status: "failed", why: "not cacheable: writes a secret" });
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(9)).toBe(3_600_000);
  });

  it("a lapsed lease goes back to the queue, or to failed once out of attempts; a queued build with no artifact retires to gone", () => {
    const claimed = transitionBuild(transitionBuild(undefined, { type: "queue", build: planned }, T0), { type: "claim", owner: "me", leaseSec: 60, maxAttempts: 3 }, T0)!;
    expect(transitionBuild(claimed, { type: "leaseLapsed", maxAttempts: 3 }, T0 + 59_000)).toBe(claimed);
    expect(transitionBuild(claimed, { type: "leaseLapsed", maxAttempts: 3 }, T0 + 61_000)).toMatchObject({ state: "queued", lastError: expect.stringContaining("lease") });
    expect(transitionBuild(claimed, { type: "leaseLapsed", maxAttempts: 1 }, T0 + 61_000)!.state).toBe("failed");
    expect(transitionBuild(transitionBuild(undefined, { type: "queue", build: planned }, T0), { type: "retire", reason: "x" }, T0)).toBeUndefined();
    expect(transitionBuild(claimed, { type: "retire", reason: "x" }, T0)).toBe(claimed); // never while building
  });

  it("stale is derived on read: the provider's expiry, the adapter's prepare version", () => {
    const ready: BuildRecord = { ...planned, state: "ready", ref: "r", attempts: 1, createdAt: "", updatedAt: "", expiresAt: new Date(T0 + 1000).toISOString() };
    expect(buildStatus(ready, T0, { prepareVersion: "1", maxAttempts: 3 })).toMatchObject({ status: "ready", usable: true });
    expect(buildStatus(ready, T0 + 1000, { prepareVersion: "1", maxAttempts: 3 })).toMatchObject({ status: "stale", usable: false });
    expect(buildStatus(ready, T0, { prepareVersion: "2", maxAttempts: 3 })).toMatchObject({ status: "stale", why: expect.stringContaining("prepare version") });
  });
});

// ------------------------------------------------------------------ the cache key

describe("the cache key", () => {
  const router = new SandboxRouter({ env: {} });
  const base: EnvironmentSpec = { name: "py", image: "python:3.12-slim", setup: { script: "pip install x" }, files: { "a.txt": { content: "a" } } };
  const key = async (spec: EnvironmentSpec, provider = "a", version = "1", req = {}) => prepareHash(await router.resolveRequest({ ...req, environment: spec }), provider, version);

  it("changes with what goes into the artifact, and only that", async () => {
    const k = await key(base);
    expect(k).toMatch(/^[0-9a-f]{12}$/);
    expect(await key({ ...base, description: "x", cpu: 4, env: { A: "1" }, setup: { ...base.setup, ready: { command: "true" }, timeoutSec: 5 } })).toBe(k);
    expect(await key({ ...base, repos: [{ url: "https://github.com/o/r", ref: "main" }] })).toBe(k); // a branch is fetched fresh
    expect(await key({ ...base, setup: { script: "pip install y" } })).not.toBe(k);
    expect(await key({ ...base, files: { "a.txt": { content: "b" } } })).not.toBe(k);
    expect(await key({ ...base, image: "python:3.13-slim" })).not.toBe(k);
    expect(await key({ ...base, repos: [{ url: "https://github.com/o/r", ref: "a".repeat(40) }] })).not.toBe(k);
    expect(await key({ ...base, setup: { ...base.setup, network: { mode: "limited", allow: ["pypi.org"] } } })).not.toBe(k);
    expect(await key(base, "b")).not.toBe(k);
    expect(await key(base, "a", "2")).not.toBe(k);
    expect(await key(base, "a", "1", { image: "python:3.13-slim" })).not.toBe(k); // the request's image counts
    expect(buildKey("py", k, "a")).toBe(`py@${k}/a`);
  });

  it("artifact names: sbr-<env>-<hash12>, the name shortened to fit, never the hash", () => {
    expect(artifactName("python-ci", "0123456789ab")).toBe("sbr-python-ci-0123456789ab");
    const long = artifactName("a".repeat(64), "0123456789ab");
    expect(long.length).toBe(63);
    expect(long.endsWith("-0123456789ab")).toBe(true);
    expect(artifactName("ab-cd", "0123456789ab", undefined, 21)).toBe("sbr-ab-c-0123456789ab");
    expect(artifactName("ab-cd", "0123456789ab", undefined, 20)).toBe("sbr-ab-0123456789ab");
  });
});

// ------------------------------------------------------------------ the router, end to end

const shells: LocalShell[] = [];
const temps: string[] = [];
afterEach(async () => {
  for (const s of shells.splice(0)) await s.cleanup();
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});

interface Preparable extends LocalShell {
  artifacts: Map<string, string>;
  snapshots: number;
  deleted: string[];
  /** Throws after the snapshot is made, as a crash would, when set. */
  onSnapshot?: () => Promise<void>;
}

/**
 * The local shell provider with preparation: a snapshot copies the box's directory under its
 * name; a create from it copies it back. The canary search runs on the box's own directory (the
 * host's /etc and /root aren't the box's).
 */
async function preparable(id: string, o: { rate?: number } = {}): Promise<Preparable> {
  const store = await mkdtemp(join(tmpdir(), `sbr-artifacts-${id}-`));
  temps.push(store);
  const artifacts = new Map<string, string>();
  const shell = localShellProvider({ id, tier, ...(o.rate ? { rate: o.rate } : {}) });
  shells.push(shell);
  const create = shell.create.bind(shell);
  const exec = shell.exec.bind(shell);
  const p = Object.assign(shell, {
    artifacts,
    snapshots: 0,
    deleted: [] as string[],
    info: { ...shell.info, prepareVersion: "1" },
    async create(spec: Parameters<ProviderAdapter["create"]>[0], ctx: Parameters<ProviderAdapter["create"]>[1]) {
      const made = await create(spec, ctx);
      if (spec.prepared) {
        const from = artifacts.get(spec.prepared.ref);
        if (!from) throw Object.assign(new Error(`no artifact ${spec.prepared.ref}`), { status: 404 });
        await cp(from, shell.dirs.get(made.providerSandboxId)!, { recursive: true });
      }
      return made;
    },
    async exec(sid: string, command: string, opts: Parameters<ProviderAdapter["exec"]>[2], ctx: Parameters<ProviderAdapter["exec"]>[3]) {
      return exec(sid, command.includes("SBR_NEEDLE_0_A") ? command.replaceAll(`/etc "$HOME" /root /tmp/sbr-env`, `"$HOME"`) : command, opts, ctx);
    },
    async snapshotForReuse(sid: string, name: string) {
      const ref = `${name}:${++p.snapshots}`;
      const dir = join(store, ref);
      await cp(shell.dirs.get(sid)!, dir, { recursive: true });
      artifacts.set(ref, dir);
      await p.onSnapshot?.();
      return { ref, bytes: 1234 };
    },
    async deletePrepared(ref: string) {
      p.deleted.push(ref);
      const dir = artifacts.get(ref);
      artifacts.delete(ref);
      if (dir) await rm(dir, { recursive: true, force: true });
    },
    async listPrepared(prefix: string): Promise<PreparedArtifact[]> {
      return [...artifacts.keys()].filter((r) => r.startsWith(prefix)).map((ref) => ({ ref, name: ref.slice(0, ref.lastIndexOf(":")) }));
    },
  }) as Preparable;
  return p;
}

function routerWith(providers: ProviderAdapter[], envs: EnvironmentSpec[], o: { ledger?: Ledger; clock?: { t: number }; config?: Record<string, unknown>; prepare?: "lazy" | "explicit" } = {}) {
  const clock = o.clock ?? { t: T0 };
  const store = new MemoryEnvironmentStore(envs);
  const r = new SandboxRouter({
    providers,
    ledger: o.ledger ?? new MemoryLedger(),
    env: {},
    environments: store,
    now: () => clock.t,
    bringUp: { pollMs: 20, now: Date.now },
    config: o.config ?? {},
    ...(o.prepare ? { prepare: o.prepare } : {}),
  });
  return { r, store, clock };
}

const counted: EnvironmentSpec = {
  name: "py",
  files: { "cfg.txt": { content: "v1\n" } },
  // Each run of the script adds a line: a box started from a build has exactly one.
  setup: { script: "echo run >> setup-runs.txt; echo installed > deps.txt", ready: { command: "test -f deps.txt", intervalSec: 0.05 } },
};

describe("preparation through the router", () => {
  it("prepare --wait builds once; later creates start from it, skip setup, and rank first in their lane", async () => {
    const a = await preparable("a");
    const b = localShellProvider({ id: "b", tier, rate: 0.000001 }); // cheaper, can't prepare
    shells.push(b);
    const { r, store } = routerWith([a, b], [counted]);
    const v = (await store.get("py"))!;

    const report = await r.environments.prepare("py", { wait: true });
    expect(report.skipped).toEqual([]);
    expect(report.builds).toHaveLength(1);
    const build = report.builds[0]!;
    expect(build).toMatchObject({ provider: "a", status: "ready", usable: true, current: true, attempts: 1, bytes: 1234, environment: "py", version: v.hash });
    expect(build.setupMs).toBeGreaterThanOrEqual(0);
    expect(build.key).toBe(`py@${build.hash}/a`);
    expect(build.artifact).toBe(`sbr-py-${build.hash}-${(await r.ledger.read()).id}`);
    expect((await r.ledger.read()).id).toMatch(/^[0-9a-f]{8}$/);
    // The build box and the check box are recorded, labelled, and over.
    const boxes = Object.values((await r.ledger.read()).sandboxes);
    expect(boxes).toHaveLength(2);
    for (const x of boxes) {
      expect(x.metadata["sandboxrouting.purpose"]).toBe("prepare");
      expect(x.state).toBe("stopped");
    }
    // The build box got no variables at create: they went per exec.
    expect(a.specs.get(a.created[0]!)!.env).toEqual({});
    expect(a.specs.get(a.created[1]!)!.prepared).toEqual({ ref: build.ref });

    // Routing: `a` holds the build, so it goes first even though `b` is cheaper.
    const plan = await r.plan({ environment: "py" });
    expect(plan.ordered.map((e) => e.provider)).toEqual(["a", "b"]);
    expect(plan.ordered[0]!.why).toContain("prepared");
    const ep = await r.environments.plan("py");
    expect(ep.providers.find((p) => p.provider === "a")!.plan).toMatchObject({ start: { via: "prepared", ref: build.ref }, setup: { via: "prepared" } });

    const sbx = await r.create({ environment: "py" });
    expect(sbx.provider).toBe("a");
    const home = a.dirs.get(sbx.providerSandboxId)!;
    expect(await readFile(join(home, "setup-runs.txt"), "utf8")).toBe("run\n"); // the build's run only
    expect(await readFile(join(home, "cfg.txt"), "utf8")).toBe("v1\n");
    expect(a.specs.get(sbx.providerSandboxId)!.prepared).toEqual({ ref: build.ref });
    const rec = (await r.ledger.read()).sandboxes[sbx.id]!;
    expect(rec.environment).toMatchObject({ start: "prepared", bringUp: { state: "done" } });
    expect(rec.environment!.bringUp).not.toHaveProperty("setupMs");
    expect((await r.environments.builds("py"))[0]!.usedAt).toBe(new Date(T0).toISOString());
  });

  it("lazy: a create on a provider without a build sets up on create and queues one; runBuilds makes it; a one-shot router queues nothing", async () => {
    const a = await preparable("a");
    const explicit = routerWith([a], [counted]);
    await explicit.r.create({ environment: "py" });
    expect((await explicit.r.ledger.read()).environmentBuilds).toEqual({});

    const { r } = routerWith([a], [counted], { prepare: "lazy" });
    const first = await r.create({ environment: "py" });
    expect((await r.ledger.read()).sandboxes[first.id]!.environment!.start).toBe("default");
    const [queued] = await r.environments.builds("py");
    expect(queued).toMatchObject({ status: "queued", provider: "a" });
    expect(a.snapshots).toBe(0); // nothing ran inside the create
    const ran = await r.environments.runBuilds();
    expect(ran.map((x) => x.status)).toEqual(["ready"]);
    const second = await r.create({ environment: "py" });
    expect((await r.ledger.read()).sandboxes[second.id]!.environment!.start).toBe("prepared");
    // Config wins over the router's default.
    const off = routerWith([a], [counted], { prepare: "lazy", config: { environments: { prepare: "explicit" } } });
    expect(off.r.prepareMode).toBe("explicit");
    // setup.cacheable: false is never prepared.
    const nc = routerWith([a], [{ ...counted, setup: { ...counted.setup, cacheable: false } }], { prepare: "lazy" });
    await nc.r.create({ environment: "py" });
    expect((await nc.r.ledger.read()).environmentBuilds).toEqual({});
    await expect(nc.r.environments.prepare("py")).rejects.toThrow(/cacheable is false/);
  });

  it("a setup that writes a secret to disk fails the build for good, and deletes the artifact", async () => {
    const a = await preparable("a");
    const leaky: EnvironmentSpec = { name: "leaky", env: { TOKEN: "s3cret-value" }, setup: { script: "printenv > .env-dump" } };
    const { r } = routerWith([a], [leaky]);
    const report = await r.environments.prepare("leaky", { wait: true });
    expect(report.builds[0]).toMatchObject({ status: "failed", usable: false, uncacheable: expect.stringContaining("secret"), lastError: expect.stringContaining(".env-dump") });
    expect(a.artifacts.size).toBe(0);
    expect(a.deleted).toHaveLength(1);
    const again = await r.environments.prepare("leaky", { wait: true });
    expect(again.skipped).toEqual([{ provider: "a", reason: expect.stringContaining("not cacheable") }]);
    // A clean setup with the same variables passes: they were never in the box's own environment.
    const clean = routerWith([a], [{ ...leaky, setup: { script: 'test "$TOKEN" = s3cret-value && echo ok > done.txt' } }]);
    expect((await clean.r.environments.prepare("leaky", { wait: true })).builds[0]!.status).toBe("ready");
  });

  it("a failing setup retries with backoff up to maxBuildAttempts; creates keep setting up on create meanwhile", async () => {
    const a = await preparable("a");
    const { r, clock } = routerWith([a], [{ name: "bad", setup: { script: "exit 3" } }], { config: { environments: { maxBuildAttempts: 2 } } });
    const [b1] = (await r.environments.prepare("bad", { wait: true })).builds;
    expect(b1).toMatchObject({ status: "retrying", attempts: 1, lastError: expect.stringContaining("exited 3") });
    expect(await r.environments.runBuilds()).toEqual([]); // backing off
    clock.t += backoffMs(1);
    const [b2] = await r.environments.runBuilds();
    expect(b2).toMatchObject({ status: "failed", attempts: 2 });
    clock.t += 10 * 3_600_000;
    expect(await r.environments.runBuilds()).toEqual([]);
    expect(a.artifacts.size).toBe(0);
  });

  it("a crash between the snapshot and its ledger write leaves no orphan after a sweep", async () => {
    const a = await preparable("a");
    const ledger = new MemoryLedger();
    const clock = { t: T0 };
    const dying = routerWith([a], [counted], { ledger, clock });
    // The process dies right after the provider made the artifact: nothing after it runs.
    a.onSnapshot = () => new Promise<void>(() => undefined);
    void dying.r.environments.prepare("py", { wait: true });
    for (let i = 0; i < 200 && a.artifacts.size === 0; i++) await new Promise((ok) => setTimeout(ok, 10));
    expect(a.snapshots).toBe(1);
    expect(a.artifacts.size).toBe(1);
    const [stuck] = Object.values((await ledger.read()).environmentBuilds);
    expect(stuck).toMatchObject({ state: "building" });
    expect(stuck).not.toHaveProperty("ref");

    // Another router on the same ledger, after the lease ran out.
    a.onSnapshot = undefined;
    clock.t = Date.parse(stuck!.lease!.until) + 1;
    const next = routerWith([a], [counted], { ledger, clock });
    await next.r.sweep({ remote: true });
    const builds = Object.values((await ledger.read()).environmentBuilds);
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({ state: "ready", attempts: 2 }); // re-queued, then built again by the sweep
    // Every artifact the provider holds is one a record knows.
    expect([...a.artifacts.keys()]).toEqual([builds[0]!.ref]);
    expect(a.deleted).toEqual([`sbr-py-${builds[0]!.hash}-${(await ledger.read()).id}:1`]);
  });

  it("the sweep retires superseded builds after the grace period, deletes them, and leaves others' artifacts alone", async () => {
    const a = await preparable("a");
    const { r, store, clock } = routerWith([a], [counted], { config: { environments: { retireAfterSec: 3600 } } });
    const [old] = (await r.environments.prepare("py", { wait: true })).builds;
    // Artifacts named like ours but for an environment this router doesn't know are someone else's.
    a.artifacts.set("sbr-other-0123456789ab:9", "/nonexistent");
    store.put({ ...counted, setup: { ...counted.setup, script: "echo v2 > deps.txt" } });
    await r.sweep({ remote: true });
    let builds = await r.environments.builds("py");
    expect(builds.find((x) => x.key === old!.key)).toMatchObject({ status: "ready", current: false });
    // The new version's builds aren't made by a sweep unless queued.
    expect(builds).toHaveLength(1);
    clock.t += 3600_000;
    await r.sweep({ remote: true });
    builds = await r.environments.builds("py");
    expect(builds).toEqual([]);
    expect(a.deleted).toEqual([old!.ref]);
    expect(a.artifacts.has("sbr-other-0123456789ab:9")).toBe(true);
    expect(existsSync(join(tmpdir(), "nonexistent"))).toBe(false);
  });

  it("maxPreparedPerProvider: the least recently used ready builds are retired past the cap", async () => {
    const a = await preparable("a");
    const envs = ["e1", "e2", "e3"].map((name) => ({ ...counted, name }));
    const { r, clock } = routerWith([a], envs, { config: { environments: { maxPreparedPerProvider: 2 } } });
    for (const e of envs) {
      await r.environments.prepare(e.name, { wait: true });
      clock.t += 1000;
    }
    await r.create({ environment: "e1" }); // used most recently
    await r.sweep({ remote: true });
    const left = Object.values((await r.ledger.read()).environmentBuilds).map((b) => b.environment).sort();
    expect(left).toEqual(["e1", "e3"]);
  });

  it("a repository at a branch is fetched fresh on a box started from a build; one at a full commit is baked", async () => {
    const a = await preparable("a");
    const archives: string[] = [];
    // A tar.gz of one top directory with VERSION; the content says which fetch it was.
    const { execFileSync } = await import("node:child_process");
    const tgz = async (label: string) => {
      const dir = await mkdtemp(join(tmpdir(), "sbr-repo-"));
      temps.push(dir);
      execFileSync("sh", ["-c", `mkdir -p top && echo ${label} > top/VERSION && tar czf a.tgz top`], { cwd: dir });
      return new Uint8Array(await readFile(join(dir, "a.tgz")));
    };
    let n = 0;
    const fetchFn = (async (url: string) => {
      archives.push(String(url));
      return new Response(await tgz(`fetch-${++n}`));
    }) as typeof fetch;
    const sha = "c".repeat(40);
    const env: EnvironmentSpec = {
      name: "repo",
      repos: [
        { url: "https://github.com/o/moving", ref: "main" },
        { url: "https://github.com/o/pinned", ref: sha },
      ],
      setup: { script: "cat VERSION > ../seen.txt" },
    };
    const store = new MemoryEnvironmentStore([env]);
    const r = new SandboxRouter({ providers: [a], ledger: new MemoryLedger(), env: {}, environments: store, now: () => T0, bringUp: { pollMs: 20, fetch: fetchFn } });
    await r.environments.prepare("repo", { wait: true });
    // The build box fetched both; the check box, started from the artifact, only the moving one.
    expect(archives.map((u) => u.split("/")[4])).toEqual(["moving", "pinned", "moving"]);
    const sbx = await r.create({ environment: "repo" });
    expect(archives).toHaveLength(4);
    expect(archives[3]).toContain("/o/moving/");
    const home = a.dirs.get(sbx.providerSandboxId)!;
    expect(await readFile(join(home, "moving/VERSION"), "utf8")).toBe("fetch-4\n");
    expect(await readFile(join(home, "pinned/VERSION"), "utf8")).toMatch(/^fetch-[12]\n$/);
  });

  it("network: the build box runs with the setup network; a box from the build gets the runtime one at create, nothing to narrow", async () => {
    const a = await preparable("a");
    const created: Parameters<ProviderAdapter["create"]>[0][] = [];
    const nets: string[] = [];
    const create = a.create.bind(a);
    a.create = (spec, ctx) => (created.push(spec), create(spec, ctx));
    a.setNetwork = async (_id, n) => void nets.push(`${n.mode} ${n.allow.map((e) => e.text).join(",")}`);
    a.info = { ...a.info, egress: { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", liveUpdate: true, enforced: "outside" } };
    const env: EnvironmentSpec = {
      ...counted,
      network: { mode: "limited", allow: ["pypi.org"] },
      setup: { ...counted.setup!, network: { mode: "limited", allow: ["pypi.org", "files.pythonhosted.org"] } },
    };
    const { r } = routerWith([a], [env]);
    expect((await r.environments.prepare("py", { wait: true })).builds[0]!.status).toBe("ready");
    const allow = (s: (typeof created)[number]) => s.compiledNetwork?.allow.map((e) => e.text);
    // The build box: the setup network for its whole life, never narrowed (nothing hands it over).
    expect(created[0]!.prepared).toBeUndefined();
    expect(allow(created[0]!)).toEqual(["files.pythonhosted.org", "pypi.org"]);
    // The check box and a create: started from the artifact, with the runtime network at create.
    const sbx = await r.create({ environment: "py" });
    for (const s of created.slice(1)) {
      expect(s.prepared).toBeDefined();
      expect(allow(s)).toEqual(["pypi.org"]);
    }
    expect(nets).toEqual([]);
    const rec = (await r.ledger.read()).sandboxes[sbx.id]!;
    expect(rec.environment).toMatchObject({ start: "prepared", network: { mode: "limited", enforcement: "provider" } });
    // The plan for a prepared start leaves the setup network out: setup won't run there.
    const plan = await r.environments.plan("py");
    expect(plan.providers[0]!.plan.network).toMatchObject({ mode: "limited", enforcement: "provider" });
  });

  it("a provider with only buildPrepared gets the recipe: base, Dockerfile, files and script, no variables", async () => {
    const shell = localShellProvider({ id: "r", tier, capabilities: ["extendTimeout", "customImage"] });
    shells.push(shell);
    const requests: PrepareRequest[] = [];
    const recipe = Object.assign(shell, {
      info: { ...shell.info, prepareVersion: "1" },
      async buildPrepared(req: PrepareRequest) {
        requests.push(req);
        return { ref: `tpl:${req.name}`, bytes: 42 };
      },
      async deletePrepared() {},
    }) as ProviderAdapter;
    const env: EnvironmentSpec = { name: "rec", image: "node:22", env: { TOKEN: "s3cret" }, files: { "a.txt": { content: "hi\n" } }, setup: { script: "npm ci" } };
    const { r } = routerWith([recipe], [env]);
    const report = await r.environments.prepare("rec", { wait: true });
    expect(report.skipped).toEqual([]);
    expect(report.builds[0]).toMatchObject({ provider: "r", status: "ready", via: "recipe", ref: `tpl:${report.builds[0]!.artifact}`, bytes: 42 });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.base).toEqual({ image: "node:22" });
    expect(req.script).toBe("npm ci");
    expect(new TextDecoder().decode(req.files["a.txt"]!.content)).toBe("hi\n");
    expect(req.dockerfile.split("\n")[0]).toBe("FROM node:22");
    expect(JSON.stringify(req)).not.toContain("s3cret");
    expect(req.metadata).toMatchObject({ "sandboxrouting.purpose": "prepare", "sandboxrouting.environment": `rec@${report.version.slice(0, 12)}` });
    // No box was made to build it.
    expect(shell.created).toHaveLength(0);
    const sbx = await r.create({ environment: "rec" });
    expect(shell.specs.get(sbx.providerSandboxId)!.prepared).toEqual({ ref: `tpl:${req.name}` });
  });

  it("REST: POST /v1/environments/{ref}/prepare queues (202) or waits (200); GET …/builds lists", async () => {
    const a = await preparable("a");
    const { r } = routerWith([a], [counted]);
    const { createServer } = await import("../src/server/http.js");
    const server = createServer(r);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/environments/py`;
      const bad = await fetch(`${base}/prepare`, { method: "POST", body: JSON.stringify({ providers: "a" }) });
      expect(bad.status).toBe(400);
      const queued = await fetch(`${base}/prepare`, { method: "POST", body: JSON.stringify({ providers: ["a"] }) });
      expect(queued.status).toBe(202);
      expect(((await queued.json()) as { builds: { status: string }[] }).builds.map((b) => b.status)).toEqual(["queued"]);
      const waited = await fetch(`${base}/prepare`, { method: "POST", body: JSON.stringify({ wait: true }) });
      expect(waited.status).toBe(200);
      const list = await fetch(`${base}/builds`);
      expect(list.status).toBe(200);
      expect(((await list.json()) as { provider: string; status: string }[]).map((b) => [b.provider, b.status])).toEqual([["a", "ready"]]);
    } finally {
      server.close();
    }
  });
});
