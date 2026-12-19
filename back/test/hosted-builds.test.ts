// Prepared builds on the hosted router: the router's build records live in environment_builds
// (written in the ledger's transaction, under its lock), back shows and queues them for the
// dashboard's Builds tab, a create from an environment with setup queues one (lazy by default),
// and the sweep runs queued builds, a few per account, none once its time budget is spent.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { closeAll, fixture, type Fixture } from "./helpers.js";
import { LocalSecretBox } from "../src/secrets.js";
import { createHostedServer, environmentBuilder, type HostedOptions, type SweepResult } from "../src/hosted-router/server.js";
import { PostgresLedger } from "../src/hosted-router/ledger.js";
import { defineProvider, type ProviderAdapter } from "../../src/index.js";
import type { BuildRecord } from "../../src/core/environments/builds.js";
import type { CreatedKey, EnvironmentBuildsView, EnvironmentPrepareView } from "../src/api.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  await closeAll();
});

const box = new LocalSecretBox(randomBytes(32).toString("base64"));

/** A provider in E2B's place that builds templates from a recipe, recording what it built and what each create started from. */
function preparingE2b() {
  let n = 0;
  const built: string[] = [];
  const deleted: string[] = [];
  const creates: { prepared?: string; image?: string }[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id: "e2b",
      name: "E2B",
      homepage: "https://example.test",
      env: ["E2B_API_KEY"],
      capabilities: ["customImage"],
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      prepareVersion: "1",
    },
    async create(spec) {
      creates.push({ ...(spec.prepared ? { prepared: spec.prepared.ref } : {}), ...(spec.image ? { image: spec.image } : {}) });
      return { providerSandboxId: `box-${++n}` };
    },
    // Enough of a shell for a bring-up: setup starts detached and exits 0.
    async exec(_id, cmd) {
      const stdout = cmd.includes("echo started") ? "started\n" : cmd.includes("setup.exit 2>/dev/null") ? "0\n" : "/root\n";
      return { stdout, stderr: "", exitCode: 0 };
    },
    async kill() {},
    async buildPrepared(req) {
      built.push(req.name);
      return { ref: `tpl-${req.name}`, bytes: 4096 };
    },
    async deletePrepared(ref) {
      deleted.push(ref);
    },
  });
  return { adapter, built, deleted, creates };
}

async function setup(hosted: Partial<HostedOptions> = {}) {
  const fake = preparingE2b();
  const adapters = () => [fake.adapter];
  const holder: { f?: Fixture } = {};
  const builder = () => environmentBuilder({ db: holder.f!.db, secrets: box, adapters, log: () => undefined });
  const f = (holder.f = await fixture({
    secrets: box,
    environmentBuilds: { builds: (p, e) => builder().builds(p, e), prepare: (p, e, providers) => builder().prepare(p, e, providers) },
  }));
  expect((await f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "e2b_key" }, expectedVersion: 0 } })).status).toBe(200);
  const server = createHostedServer({ db: f.db, secrets: box, adapters, sweepToken: "sweep-token", log: () => undefined, bringUpPollMs: 10, ...hosted });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sweep = async () => (await rest<SweepResult>(url, "POST", "/internal/sweep", "sweep-token")).body;
  return { f, fake, url, sweep };
}

async function rest<T = Record<string, unknown>>(url: string, method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

const WEB = { image: "node:22", setup: { script: "npm ci" } };

describe("environment_builds is where the hosted router's build records live", () => {
  async function ledgerFixture() {
    const f = await fixture();
    expect((await f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } })).status).toBe(201);
    return { f, ledger: new PostgresLedger(f.db, f.accountId) };
  }
  const t0 = "2026-12-01T10:00:00.000Z";
  const queued = (over: Partial<BuildRecord> = {}): BuildRecord => ({
    key: "web@abcdefabcdef/e2b",
    environment: "web",
    version: "1",
    hash: "abcdefabcdef",
    provider: "e2b",
    artifact: "sbr-web-abcdefabcdef",
    state: "queued",
    via: "recipe",
    prepareVersion: "1",
    attempts: 0,
    createdAt: t0,
    updatedAt: t0,
    ...over,
  });

  it("written in the ledger's transaction, read back whole, and kept out of the ledger's JSON", async () => {
    const { f, ledger } = await ledgerFixture();
    await ledger.update((d) => {
      d.environmentBuilds["web@abcdefabcdef/e2b"] = queued();
    });
    const rows = (await f.db.query<{ state: string; version: string }>("SELECT state, version FROM environment_builds WHERE account_id = $1", [f.accountId])).rows;
    expect(rows).toEqual([{ state: "queued", version: "1" }]);
    const json = (await f.db.query<{ data: { environmentBuilds: unknown } }>("SELECT data FROM router_ledgers WHERE account_id = $1", [f.accountId])).rows[0]!.data;
    expect(json.environmentBuilds).toEqual({});
    expect((await ledger.read()).environmentBuilds).toEqual({ "web@abcdefabcdef/e2b": queued() });

    // building (with its lease and, after `snapshotted`, its ref), then ready with every field.
    const building = queued({ state: "building", attempts: 1, lease: { owner: "router-1", until: "2026-12-01T11:00:00.000Z" }, ref: "tpl-1", updatedAt: "2026-12-01T10:01:00.000Z" });
    await ledger.update((d) => {
      d.environmentBuilds[building.key] = building;
    });
    expect((await ledger.read()).environmentBuilds[building.key]).toEqual(building);
    const ready: BuildRecord = {
      ...queued(),
      state: "ready",
      attempts: 1,
      ref: "tpl-1",
      bytes: 123_456_789_012,
      buildMs: 4200,
      setupMs: 3000,
      expiresAt: "2027-01-01T00:00:00.000Z",
      readyAt: "2026-12-01T10:02:00.000Z",
      usedAt: "2026-12-01T10:03:00.000Z",
      sandboxId: "sbx_1",
      updatedAt: "2026-12-01T10:03:00.000Z",
    };
    await ledger.update((d) => {
      d.environmentBuilds[ready.key] = ready;
    });
    expect((await ledger.read()).environmentBuilds[ready.key]).toEqual(ready);

    // Gone from the map: gone from the table.
    await ledger.update((d) => {
      delete d.environmentBuilds[ready.key];
    });
    expect((await f.db.query("SELECT 1 FROM environment_builds WHERE account_id = $1", [f.accountId])).rows).toHaveLength(0);
  });

  it("a write the table refuses (a building build without a lease) rolls back the whole ledger write", async () => {
    const { f, ledger } = await ledgerFixture();
    await expect(
      ledger.update((d) => {
        d.marks.push({ provider: "e2b", kind: "quota", until: "2026-12-02T00:00:00.000Z", at: t0 } as never);
        d.environmentBuilds["web@abcdefabcdef/e2b"] = queued({ state: "building" });
      }),
    ).rejects.toThrow(/check constraint/i);
    expect((await ledger.read()).marks).toEqual([]);
    expect((await f.db.query("SELECT 1 FROM environment_builds WHERE account_id = $1", [f.accountId])).rows).toHaveLength(0);
  });

  it("builds a ledger saved in its JSON before the table move over at its next write", async () => {
    const { f, ledger } = await ledgerFixture();
    await ledger.update((d) => {
      d.archivedUsd["2026-11"] = { e2b: 1 };
    });
    await f.db.query(`UPDATE router_ledgers SET data = jsonb_set(data, '{environmentBuilds}', $2::jsonb) WHERE account_id = $1`, [
      f.accountId,
      JSON.stringify({ "web@abcdefabcdef/e2b": queued() }),
    ]);
    expect(Object.keys((await ledger.read()).environmentBuilds)).toEqual(["web@abcdefabcdef/e2b"]);
    await ledger.update((d) => {
      d.archivedUsd["2026-11"] = { e2b: 2 };
    });
    expect((await f.db.query("SELECT state FROM environment_builds WHERE account_id = $1", [f.accountId])).rows).toEqual([{ state: "queued" }]);
    const json = (await f.db.query<{ data: { environmentBuilds: unknown } }>("SELECT data FROM router_ledgers WHERE account_id = $1", [f.accountId])).rows[0]!.data;
    expect(json.environmentBuilds).toEqual({});
  });
});

describe("prepared builds on the hosted router", () => {
  it("back queues them (admin), shows them (any key), the sweep runs them, and the next create starts from the build", async () => {
    const s = await setup();
    expect((await s.f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } })).status).toBe(201);
    const key = (await s.f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "ci", scope: "router" } })).body;

    expect((await s.f.call<EnvironmentBuildsView>("GET", "/v1/environments/web/builds")).body.builds).toEqual([]);
    expect((await s.f.call("POST", "/v1/environments/web/prepare", { body: {}, token: key.token })).status).toBe(403);
    expect((await s.f.call("POST", "/v1/environments/web/prepare", { body: { providers: ["Bad!"] } })).status).toBe(400);
    expect((await s.f.call("POST", "/v1/environments/nope/prepare", { body: {} })).status).toBe(404);

    const prepared = await s.f.call<EnvironmentPrepareView>("POST", "/v1/environments/web/prepare", { body: {} });
    expect(prepared.status).toBe(202);
    expect(prepared.body).toMatchObject({ name: "web", version: "1", skipped: [], builds: [{ provider: "e2b", state: "queued", status: "queued", current: true, usable: false }] });
    // Queued only: nothing was built inside the request.
    expect(s.fake.built).toEqual([]);

    const swept = await s.sweep();
    expect(swept.builds).toEqual({ ran: 1, ready: 1, failed: 0, deferred: 0 });
    expect(s.fake.built).toHaveLength(1);

    const view = await s.f.call<EnvironmentBuildsView>("GET", "/v1/environments/web/builds", { token: key.token });
    expect(view.status).toBe(200);
    expect(view.body.builds).toEqual([
      expect.objectContaining({ provider: "e2b", state: "ready", status: "ready", usable: true, current: true, bytes: 4096, attempts: 1, lastError: null, version: "1" }),
    ]);
    // References and timings only: nobody's lease, no artifact internals.
    expect(Object.keys(view.body.builds[0]!).sort()).toEqual(
      ["attempts", "buildMs", "bytes", "createdAt", "current", "expiresAt", "hash", "lastError", "provider", "readyAt", "state", "status", "updatedAt", "usable", "usedAt", "version", "why"].sort(),
    );

    const made = await rest<{ id: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "web" });
    expect(made.status).toBe(201);
    expect(s.fake.creates.at(-1)).toMatchObject({ prepared: `tpl-${s.fake.built[0]}` });
  });

  it("the hosted router's own prepare: admin keys only, queued only (wait is refused), and router keys still read builds", async () => {
    const s = await setup();
    expect((await s.f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } })).status).toBe(201);
    const key = (await s.f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "ci", scope: "router" } })).body;

    const byKey = await rest<{ error: string; kind: string }>(s.url, "POST", "/v1/environments/web/prepare", key.token, {});
    expect(byKey.status).toBe(403);
    expect(byKey.body.error).toMatch(/admin key/);
    // A build runs as long as its setup does: never inside a hosted request.
    const waiting = await rest<{ error: string; kind: string }>(s.url, "POST", "/v1/environments/web/prepare", s.f.admin, { wait: true });
    expect(waiting.status).toBe(400);
    expect(waiting.body.error).toMatch(/sweep runs them/);
    expect(s.fake.built).toEqual([]);

    const queued = await rest<{ name: string; builds: { provider: string; status: string }[] }>(s.url, "POST", "/v1/environments/web/prepare", s.f.admin, {});
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ name: "web", builds: [{ provider: "e2b", status: "queued" }] });
    expect(s.fake.built).toEqual([]);
    // As the router answers it elsewhere: naming an environment that doesn't exist is an invalid request.
    const nope = await rest<{ error: string }>(s.url, "POST", "/v1/environments/nope/prepare", s.f.admin, {});
    expect(nope.status).toBe(400);
    expect(nope.body.error).toMatch(/not found/);

    const builds = await rest<unknown[]>(s.url, "GET", "/v1/environments/web/builds", key.token);
    expect(builds.status).toBe(200);
    expect(builds.body).toEqual([expect.objectContaining({ provider: "e2b", status: "queued" })]);
  });

  it("a create from an environment with setup queues its build (lazy by default); the sweep's per-account cap and time budget hold the rest back", async () => {
    const s = await setup({ buildsPerAccount: 1 });
    await s.f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } });
    await s.f.call("PUT", "/v1/environments/api", { body: { spec: { image: "python:3.12-slim", setup: { script: "pip install -r requirements.txt" } }, baseVersion: 0 } });
    const key = (await s.f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "ci", scope: "router" } })).body;

    // No build yet: set up on create, and its build queued for later.
    expect((await rest(s.url, "POST", "/v1/sandboxes", key.token, { environment: "web" })).status).toBe(201);
    expect(s.fake.creates.at(-1)).toEqual({ image: "node:22" });
    expect((await rest(s.url, "POST", "/v1/sandboxes", key.token, { environment: "api" })).status).toBe(201);
    const queuedBuilds = (await s.f.db.query<{ name: string; state: string }>("SELECT name, state FROM environment_builds WHERE account_id = $1 ORDER BY name", [s.f.accountId])).rows;
    expect(queuedBuilds).toEqual([
      { name: "api", state: "queued" },
      { name: "web", state: "queued" },
    ]);

    // One per account per sweep: the older first.
    expect((await s.sweep()).builds).toMatchObject({ ran: 1, ready: 1 });
    expect((await s.sweep()).builds).toMatchObject({ ran: 1, ready: 1 });
    expect((await s.f.db.query("SELECT name FROM environment_builds WHERE account_id = $1 AND state = 'ready'", [s.f.accountId])).rows).toHaveLength(2);
    expect((await s.sweep()).builds).toMatchObject({ ran: 0 });
  });

  it("a sweep whose time budget is spent starts no build and says which accounts wait", async () => {
    const s = await setup({ buildBudgetMs: 0 });
    await s.f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } });
    expect((await s.f.call("POST", "/v1/environments/web/prepare", { body: { providers: ["e2b"] } })).status).toBe(202);
    expect((await s.sweep()).builds).toEqual({ ran: 0, ready: 0, failed: 0, deferred: 1 });
    expect(s.fake.built).toEqual([]);
  });

  it("an environment's edit to its setup needs a new build: the sweep runs it, and the old one is no longer current", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/web", { body: { spec: WEB, baseVersion: 0 } });
    await s.f.call("POST", "/v1/environments/web/prepare", { body: {} });
    await s.sweep();
    await s.f.call("PUT", "/v1/environments/web", { body: { spec: { ...WEB, setup: { script: "npm ci && npm run build" } }, baseVersion: 1 } });
    await s.f.call("POST", "/v1/environments/web/prepare", { body: {} });
    await s.sweep();
    const builds = (await s.f.call<EnvironmentBuildsView>("GET", "/v1/environments/web/builds")).body.builds;
    expect(builds.map((b) => [b.version, b.state, b.current])).toEqual([
      ["2", "ready", true],
      ["1", "ready", false],
    ]);
  });

  it("without the builder (no SBR_KMS_KEY), back's build routes answer 404", async () => {
    const f = await fixture();
    expect((await f.call<{ error: { code: string } }>("GET", "/v1/environments/web/builds")).status).toBe(404);
    expect((await f.call("POST", "/v1/environments/web/prepare", { body: {} })).status).toBe(404);
  });
});
