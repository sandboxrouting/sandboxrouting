// Environments on back: compare-and-set saves with a 409 that shows how it stands, member scope
// seen only by its owner, router keys limited to their allow list and never editing, drafts
// nobody can use until a person promotes them, events written with every change, and the
// database refusing a secret's value whatever the code above it does.
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, fixture, memberSession, type Fixture } from "./helpers.js";
import { PostgresEnvironmentStore, globMatch } from "../src/environments.js";
import { specChanges } from "../src/environment-diff.js";
import { ENVIRONMENT_KEY, environmentHash, widenings as widening, type EnvironmentSpec } from "../src/router.js";
import type { Principal } from "../src/plugins.js";
import { ENVIRONMENT_KEY as ROUTER_ENVIRONMENT_KEY } from "../src/hosted-router/from-router.js";
import type { ApiError, CreatedKey, EnvironmentDeleted, EnvironmentEventsView, EnvironmentSaved, EnvironmentVersionsView, EnvironmentView, EnvironmentsView, KeysView } from "../src/api.js";

afterEach(closeAll);

const PY: Omit<EnvironmentSpec, "name"> = {
  description: "Python with the repo",
  image: "python:3.12-slim",
  cpu: 2,
  env: { PYTHONUNBUFFERED: "1", HF_TOKEN: "op://Sandbox/HF/token" },
  secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } },
  network: { mode: "limited", allow: ["pypi.org"] },
};

type Put = EnvironmentSaved & ApiError;
const put = (f: Fixture, name: string, body: Record<string, unknown>, token?: string) => f.call<Put>("PUT", `/v1/environments/${name}`, { body, ...(token === undefined ? {} : { token }) });

async function routerKey(f: Fixture, environments?: string[]) {
  const made = await f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "agent", scope: "router", ...(environments ? { environments } : {}) } });
  expect(made.status).toBe(201);
  return made.body;
}

it("names the environment metadata key as the router does", () => {
  expect(ENVIRONMENT_KEY).toBe(ROUTER_ENVIRONMENT_KEY);
});

describe("saving: compare-and-set on the current version", () => {
  it("creates at version 1 with the router's hash, refuses a stale base with how it stands, and counts on", async () => {
    const f = await fixture();
    const first = await put(f, "py-ci", { spec: PY, baseVersion: 0, note: "first" });
    expect(first.status).toBe(201);
    expect(first.body.environment).toMatchObject({ name: "py-ci", scope: "account", version: 1, currentVersion: 1, status: "published", note: "first", createdBy: "key admin" });
    expect(first.body.environment.hash).toBe(environmentHash({ ...PY, name: "py-ci" } as EnvironmentSpec));
    expect(first.body.environment.spec).toMatchObject({ name: "py-ci", image: "python:3.12-slim" });

    const stale = await put(f, "py-ci", { spec: { ...PY, cpu: 4 }, baseVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: "stale", environment: { version: 1, spec: { cpu: 2 } } });

    const second = await put(f, "py-ci", { spec: { ...PY, cpu: 4 }, baseVersion: 1 });
    expect(second).toMatchObject({ status: 201, body: { outcome: "saved", environment: { version: 2, currentVersion: 2 } } });
    // The same content again makes no version.
    const same = await put(f, "py-ci", { spec: { ...PY, cpu: 4 }, baseVersion: 2 });
    expect(same).toMatchObject({ status: 200, body: { outcome: "unchanged", environment: { version: 2 } } });

    // By name, number and hash.
    expect((await f.call<EnvironmentView>("GET", "/v1/environments/py-ci")).body).toMatchObject({ version: 2, spec: { cpu: 4 } });
    expect((await f.call<EnvironmentView>("GET", "/v1/environments/py-ci?version=1")).body).toMatchObject({ version: 1, spec: { cpu: 2 } });
    expect((await f.call<EnvironmentView>("GET", `/v1/environments/py-ci?version=${first.body.environment.hash}`)).body.version).toBe(1);
    expect((await f.call("GET", "/v1/environments/py-ci?version=9")).status).toBe(404);
    expect((await f.call("GET", "/v1/environments/py-ci?version=x")).status).toBe(400);
    const versions = await f.call<EnvironmentVersionsView>("GET", "/v1/environments/py-ci/versions");
    expect(versions.body.versions.map((v) => [v.version, v.current])).toEqual([
      [2, true],
      [1, false],
    ]);
  });

  it("of two saves from the same version, one wins and the other gets 409", async () => {
    const f = await fixture();
    await put(f, "race", { spec: {}, baseVersion: 0 });
    const [a, b] = await Promise.all([put(f, "race", { spec: { cpu: 1 }, baseVersion: 1 }), put(f, "race", { spec: { cpu: 2 }, baseVersion: 1 })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await f.call<EnvironmentView>("GET", "/v1/environments/race")).body.version).toBe(2);
  });

  it("checks the definition with the router's schema: no values, no unknown keys, the path's name", async () => {
    const f = await fixture();
    const value = await put(f, "x", { spec: { secrets: { K: { value: "sk-live-123" } } }, baseVersion: 0 });
    expect(value.status).toBe(400);
    expect(value.body.error.message).toMatch(/reference/);
    expect(JSON.stringify(value.body)).not.toContain("sk-live-123");
    expect((await put(f, "x", { spec: { imagee: "typo" }, baseVersion: 0 })).status).toBe(400);
    expect((await put(f, "x", { spec: { name: "y" }, baseVersion: 0 })).status).toBe(400);
    expect((await put(f, "Not_A_Name", { spec: {}, baseVersion: 0 })).status).toBe(400);
    expect((await put(f, "x", { spec: { network: { mode: "limited", allow: ["https://x.example/path"] } }, baseVersion: 0 })).status).toBe(400);
  });

  it("the database refuses a secret's value, and a spec whose name isn't the row's, whatever the code does", async () => {
    const f = await fixture();
    await put(f, "sealed", { spec: {}, baseVersion: 0 });
    const insert = (spec: unknown) =>
      f.db.query("INSERT INTO environment_versions (account_id, name, version, spec, hash, created_by, status) VALUES ($1, 'sealed', 9, $2, 'abcdefabcdef', 'test', 'published')", [
        f.accountId,
        JSON.stringify(spec),
      ]);
    await expect(insert({ name: "sealed", secrets: { K: { ref: "op://a/b/c", value: "sk-live" } } })).rejects.toThrow(/check constraint/i);
    await expect(insert({ name: "other" })).rejects.toThrow(/check constraint/i);
    // Deeper, or under an array (migration 0010), and a `secrets` that isn't an object at all.
    for (const secrets of [[{ value: "sk-live" }], { K: [{ value: "sk-live" }] }, { K: { x: { value: "sk-live" } } }, { K: { x: [[{ value: "sk-live" }]] } }, { K: { value: null } }, "sk-live"]) {
      await expect(insert({ name: "sealed", secrets }), JSON.stringify(secrets)).rejects.toThrow(/check constraint/i);
    }
    // A binding named "value" is a variable name, not a value.
    await insert({ name: "sealed", secrets: { K: { ref: "op://a/b/c" }, value: { ref: "op://a/v/c", hosts: ["api.x.com"] } } });
  });

  it("refuses environment definitions in the routing config: they live on their own page", async () => {
    const f = await fixture();
    const res = await f.call<ApiError>("PUT", "/v1/config", { body: { config: { environments: { definitions: { a: {} } } }, expectedVersion: 0 } });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Environments page/);
    expect((await f.call("PUT", "/v1/config", { body: { config: { environments: { default: "py-ci" } }, expectedVersion: 0 } })).status).toBe(200);
  });
});

describe("deleting", () => {
  it("is compare-and-set, keeps the versions for boxes made from them, and the name can be made again", async () => {
    const f = await fixture();
    await put(f, "gone", { spec: { cpu: 1 }, baseVersion: 0 });
    expect((await f.call("DELETE", "/v1/environments/gone?baseVersion=0")).status).toBe(409);
    expect((await f.call("DELETE", "/v1/environments/gone")).status).toBe(400);
    const del = await f.call<EnvironmentDeleted>("DELETE", "/v1/environments/gone?baseVersion=1");
    expect(del).toMatchObject({ status: 200, body: { name: "gone", deleted: true, version: 1 } });
    expect((await f.call("GET", "/v1/environments/gone")).status).toBe(404);
    expect((await f.call<EnvironmentsView>("GET", "/v1/environments")).body.environments).toEqual([]);

    // A box made from gone@1 can still find it.
    const store = new PostgresEnvironmentStore(f.db, { accountId: f.accountId });
    expect(await store.get("gone")).toBeUndefined();
    expect(await store.get("gone@1")).toMatchObject({ name: "gone", version: "1", spec: { cpu: 1 } });

    // Made again from nothing (base 0): the count goes on.
    const again = await put(f, "gone", { spec: { cpu: 3 }, baseVersion: 0 });
    expect(again).toMatchObject({ status: 201, body: { environment: { version: 2 } } });
  });
});

describe("scopes", () => {
  it("a member-scoped environment is its owner's: other members and admin keys don't see it, and can't take its name", async () => {
    const f = await fixture();
    const alice = await memberSession(f.db, f.accountId, "alice");
    const bob = await memberSession(f.db, f.accountId, "bob");
    const mine = await put(f, "alice-box", { spec: { cpu: 1 }, baseVersion: 0, scope: "member" }, alice.token);
    expect(mine).toMatchObject({ status: 201, body: { environment: { scope: "member", createdBy: "alice" } } });
    await put(f, "shared", { spec: {}, baseVersion: 0 }, alice.token);

    const names = async (token?: string) => (await f.call<EnvironmentsView>("GET", "/v1/environments", token === undefined ? {} : { token })).body.environments.map((e) => e.name);
    expect(await names(alice.token)).toEqual(["alice-box", "shared"]);
    expect(await names(bob.token)).toEqual(["shared"]);
    expect(await names()).toEqual(["shared"]);
    expect((await f.call("GET", "/v1/environments/alice-box", { token: bob.token })).status).toBe(404);
    expect((await put(f, "alice-box", { spec: {}, baseVersion: 0 }, bob.token)).status).toBe(409);
    expect((await f.call("DELETE", "/v1/environments/alice-box?baseVersion=1", { token: bob.token })).status).toBe(404);

    // An API key can't own one, and an existing environment keeps its scope.
    expect((await put(f, "keyed", { spec: {}, baseVersion: 0, scope: "member" })).status).toBe(400);
    expect((await put(f, "alice-box", { spec: { cpu: 2 }, baseVersion: 1, scope: "account" }, alice.token)).status).toBe(400);

    // The router's store for each caller sees the same.
    const asBob = new PostgresEnvironmentStore(f.db, { principal: { accountId: f.accountId, via: "session", credentialId: await sessionId(f, bob.userId), scope: "admin" } });
    expect((await asBob.list()).map((e) => e.name)).toEqual(["shared"]);
    expect(await asBob.get("alice-box")).toBeUndefined();
  });
});

async function sessionId(f: Fixture, userId: string) {
  return (await f.db.query<{ id: string }>("SELECT id FROM sessions WHERE user_id = $1", [userId])).rows[0]!.id;
}

describe("router keys", () => {
  it("see and use only the environments their allow list names, and never change one", async () => {
    const f = await fixture();
    for (const name of ["py-ci", "py-gpu", "node-ci"]) await put(f, name, { spec: {}, baseVersion: 0 });
    const key = await routerKey(f, ["py-*"]);
    expect(key.key.environments).toEqual(["py-*"]);
    const all = await routerKey(f);
    expect(all.key.environments).toEqual(["*"]);
    expect((await f.call<KeysView>("GET", "/v1/keys")).body.keys.find((k) => k.id === key.key.id)?.environments).toEqual(["py-*"]);

    const list = await f.call<EnvironmentsView>("GET", "/v1/environments", { token: key.token });
    expect(list.body).toMatchObject({ mayEdit: false });
    expect(list.body.environments.map((e) => e.name)).toEqual(["py-ci", "py-gpu"]);
    expect((await f.call<EnvironmentsView>("GET", "/v1/environments", { token: all.token })).body.environments).toHaveLength(3);
    expect((await f.call("GET", "/v1/environments/node-ci", { token: key.token })).status).toBe(404);
    expect((await f.call("GET", "/v1/environments/py-ci", { token: key.token })).status).toBe(200);

    expect((await put(f, "py-ci", { spec: { cpu: 9 }, baseVersion: 1 }, key.token)).status).toBe(403);
    expect((await f.call("DELETE", "/v1/environments/py-ci?baseVersion=1", { token: key.token })).status).toBe(403);

    // The store the hosted router resolves `environment` with, for this key.
    const store = new PostgresEnvironmentStore(f.db, { principal: { accountId: f.accountId, via: "key", credentialId: key.key.id, scope: "router" } });
    expect((await store.list()).map((e) => e.name)).toEqual(["py-ci", "py-gpu"]);
    expect(await store.get("node-ci")).toBeUndefined();
    expect(await store.get("py-ci@1")).toMatchObject({ name: "py-ci", version: "1" });
    // Narrowing the key applies to its next request: nothing is cached.
    await f.db.query("UPDATE api_keys SET environments = '{py-ci}' WHERE id = $1", [key.key.id]);
    expect((await store.list()).map((e) => e.name)).toEqual(["py-ci"]);
  });

  it("only router keys take an allow list, of names and globs", async () => {
    const f = await fixture();
    expect((await f.call("POST", "/v1/keys", { body: { name: "a", scope: "admin", environments: ["x"] } })).status).toBe(400);
    expect((await f.call("POST", "/v1/keys", { body: { name: "r", scope: "router", environments: ["Not Valid"] } })).status).toBe(400);
    const none = await routerKey(f, []);
    expect(none.key.environments).toEqual([]);
    await expect(f.db.query("UPDATE api_keys SET environments = '{\"bad glob\"}' WHERE id = $1", [none.key.id])).rejects.toThrow(/check constraint/i);
    expect(globMatch("py-*", "py-ci")).toBe(true);
    expect(globMatch("py-*", "node-ci")).toBe(false);
    expect(globMatch("py-?i", "py-ci")).toBe(true);
    expect(globMatch("*", "anything")).toBe(true);
  });
});

describe("drafts", () => {
  it("can't be used until a person promotes one, which is compare-and-set and shows what it widens", async () => {
    const f = await fixture();
    await put(f, "py-ci", { spec: PY, baseVersion: 0 });
    const wider = { ...PY, network: { mode: "limited", allow: ["pypi.org", "evil.example"] } };
    const draft = await put(f, "py-ci", { spec: wider, baseVersion: 1, draft: true, note: "needs evil.example" });
    expect(draft).toMatchObject({ status: 201, body: { environment: { version: 2, status: "draft", currentVersion: 1 } } });
    expect(draft.body.widens).toEqual(["network may reach evil.example"]);
    // A draft of an environment that doesn't exist proposes nothing.
    expect((await put(f, "nope", { spec: {}, baseVersion: 0, draft: true })).status).toBe(404);

    const key = await routerKey(f);
    expect((await f.call("GET", "/v1/environments/py-ci?version=2", { token: key.token })).status).toBe(404);
    expect((await f.call<EnvironmentView>("GET", "/v1/environments/py-ci?version=2")).body.status).toBe("draft");
    expect((await f.call<EnvironmentsView>("GET", "/v1/environments")).body.environments[0]).toMatchObject({ version: 1, drafts: 1 });
    expect((await f.call<EnvironmentsView>("GET", "/v1/environments", { token: key.token })).body.environments[0]).toMatchObject({ version: 1, drafts: 0 });
    const store = new PostgresEnvironmentStore(f.db, { accountId: f.accountId });
    expect(await store.get("py-ci@2")).toBeUndefined();
    expect((await store.get("py-ci"))?.version).toBe("1");

    // A save meanwhile makes the promotion stale.
    await put(f, "py-ci", { spec: { ...PY, cpu: 3 }, baseVersion: 1 });
    const stale = await f.call<ApiError>("POST", "/v1/environments/py-ci/promote", { body: { version: 2, baseVersion: 1 } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.environment?.version).toBe(3);
    expect((await f.call("POST", "/v1/environments/py-ci/promote", { body: { version: 2, baseVersion: 3 } }, )).status).toBe(200);
    expect((await store.get("py-ci"))?.version).toBe("2");
    expect((await f.call("POST", "/v1/environments/py-ci/promote", { body: { version: 2, baseVersion: 2 } })).status).toBe(400);
    expect((await f.call("POST", "/v1/environments/py-ci/promote", { body: { version: 2, baseVersion: 2 }, token: key.token })).status).toBe(403);

    const events = await f.call<EnvironmentEventsView>("GET", "/v1/environments/py-ci/events");
    expect(events.body.events.map((e) => [e.action, e.version])).toEqual([
      ["promote", 2],
      ["update", 3],
      ["draft", 2],
      ["create", 1],
    ]);
    const promote = events.body.events[0]!;
    expect(promote.actor).toBe("key admin");
    expect(promote.widens).toContain("network may reach evil.example");
    expect(promote.changes).toEqual(expect.arrayContaining([{ path: "cpu", before: 3, after: 2 }]));
    // Router keys see what was published, not proposals.
    expect((await f.call<EnvironmentEventsView>("GET", "/v1/environments/py-ci/events", { token: key.token })).body.events.map((e) => e.action)).not.toContain("draft");
  });
});

describe("a deleted environment made again", () => {
  it("keeps its scope, so its old versions stay resolvable for whoever used them", async () => {
    const f = await fixture();
    expect((await f.call("PUT", "/v1/environments/shared", { body: { spec: { image: "a" }, baseVersion: 0 } })).status).toBe(201);
    const key = (await f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "agent", scope: "router" } })).body;
    const store = new PostgresEnvironmentStore(f.db, { principal: { accountId: f.accountId, via: "key", credentialId: key.key.id, scope: "router" } as Principal });
    expect((await f.call("DELETE", "/v1/environments/shared?baseVersion=1")).status).toBe(200);
    expect(await store.get("shared@1")).toBeDefined();

    // A member can't take the name over as their own: the account's versions would follow it.
    const bob = await memberSession(f.db, f.accountId, "bob");
    const mine = await f.call<{ error: { code: string; message: string } }>("PUT", "/v1/environments/shared", { token: bob.token, body: { spec: { image: "b" }, baseVersion: 0, scope: "member" } });
    expect(mine.status).toBe(400);
    expect(mine.body.error.message).toMatch(/shared was account-scoped/);
    expect((await f.call("GET", "/v1/environments/shared?version=1", { token: key.token })).status).toBe(200);
    expect(await store.get("shared@1")).toBeDefined();

    // Made again in its own scope (the default for it), it is the account's as before.
    const again = await f.call<EnvironmentSaved>("PUT", "/v1/environments/shared", { token: bob.token, body: { spec: { image: "b" }, baseVersion: 0 } });
    expect(again.status).toBe(201);
    expect(again.body.environment).toMatchObject({ scope: "account", version: 2 });
    expect((await f.call("GET", "/v1/environments/shared?version=1", { token: key.token })).status).toBe(200);

    // And a member's own deleted environment can't become the account's.
    const alice = await memberSession(f.db, f.accountId, "alice");
    expect((await f.call("PUT", "/v1/environments/private", { token: alice.token, body: { spec: { image: "a" }, baseVersion: 0, scope: "member" } })).status).toBe(201);
    expect((await f.call("DELETE", "/v1/environments/private?baseVersion=1", { token: alice.token })).status).toBe(200);
    expect((await f.call("PUT", "/v1/environments/private", { token: alice.token, body: { spec: { image: "a" }, baseVersion: 0, scope: "account" } })).status).toBe(400);
    expect((await f.call("GET", "/v1/environments/private?version=1")).status).toBe(404);
    const back = await f.call<EnvironmentSaved>("PUT", "/v1/environments/private", { token: alice.token, body: { spec: { image: "b" }, baseVersion: 0 } });
    expect(back.body.environment).toMatchObject({ scope: "member", version: 2 });
  });
});

describe("the diff and the widening summary", () => {
  it("lists changed paths, arrays whole", () => {
    expect(specChanges({ name: "a", cpu: 1, env: { A: "1" }, exclude: ["x"] }, { name: "a", cpu: 2, env: { A: "1", B: "2" }, exclude: ["x", "y"] })).toEqual([
      { path: "cpu", before: 1, after: 2 },
      { path: "env.B", after: "2" },
      { path: "exclude", before: ["x"], after: ["x", "y"] },
    ]);
    expect(specChanges({ a: { b: 1 } }, { a: { b: 1 } })).toEqual([]);
  });

  it("says what the new version allows that the old didn't, and nothing for a narrowing", () => {
    const before = { name: "a", network: { mode: "limited", allow: ["pypi.org"], deny: ["10.0.0.0/8"] }, minIsolation: "microvm", secrets: { K: { ref: "op://a/b/c", hosts: ["api.x.com"] } }, maxTimeoutSec: 600 };
    expect(widening(before, { ...before, network: { mode: "limited", allow: [] } })).toEqual(["network no longer refuses 10.0.0.0/8"]);
    expect(widening(before, { ...before, network: { mode: "none" } })).toEqual([]);
    expect(widening(before, { ...before, network: { mode: "open" } })).toEqual(["network is open: any host", "network no longer refuses 10.0.0.0/8"]);
    expect(
      widening(before, {
        ...before,
        network: { ...before.network, allow: ["pypi.org", "*.github.com"], minEnforcement: "advisory" },
        minIsolation: "container",
        secrets: { K: { ref: "op://a/b/c", hosts: ["api.x.com", "evil.example"] }, NEW: { ref: "op://a/n/c", preset: "openai" } },
        env: { T: "op://a/t/c" },
        maxTimeoutSec: 3600,
      }),
    ).toEqual([
      "network may reach *.github.com",
      "network may be advisory only (nothing stops code that ignores the proxy)",
      "secret K is now sent to evil.example",
      "secret NEW (op://a/n/c), sent to preset openai",
      "variable T reads op://a/t/c",
      "isolation floor lowered from microvm to container",
      "boxes may live up to 3600s (was 600s)",
    ]);
    // A new environment: what it allows at all.
    expect(widening(undefined, { name: "n", network: { mode: "limited", allow: ["a.example"] } })).toEqual([
      'network goes from "none" to "limited"',
      "network may reach a.example",
      "network may use any DNS resolver",
    ]);
    expect(widening(undefined, { name: "n" })).toEqual(["network is open: any host"]);
  });
});

describe("the dashboard's reads", () => {
  it("show and filter jobs by the environment of their box", async () => {
    const f = await fixture();
    const t = "2026-11-01T00:00:00.000Z";
    await f.db.query("INSERT INTO installs (account_id, id) VALUES ($1, 'ins_test_0001')", [f.accountId]);
    await f.db.query(
      `INSERT INTO sandboxes (account_id, id, install_id, provider, state, cpu, memory_mib, created_at, provider_sandbox_id, expires_at, segments, metadata, observed_at, seq)
       VALUES ($1, 'sbr_a', 'ins_test_0001', 'e2b', 'running', 1, 1024, $2, 'p-1', '2099-01-01T00:00:00Z', $3::jsonb, $4::jsonb, $2, 1)`,
      [f.accountId, t, JSON.stringify([{ start: t }]), JSON.stringify({ "sandboxrouting.environment": "py-ci@3" })],
    );
    const job = (id: string, box: unknown, placements: unknown[]) =>
      f.db.query(
        `INSERT INTO jobs (account_id, id, install_id, state, version, cursor, steps, migrations, created_at, updated_at, lease_until, box, placements, observed_at, seq)
         VALUES ($1, $2, 'ins_test_0001', 'running', 1, 0, 1, 0, $3, $3, '2099-01-01T00:00:00Z', $4::jsonb, $5::jsonb, $3, 1)`,
        [f.accountId, id, t, JSON.stringify(box), JSON.stringify(placements)],
      );
    const placed = { sandboxId: "sbr_a", provider: "e2b", placedAt: t };
    await job("job_a", { sandboxId: "sbr_a", provider: "e2b", placedAt: t }, [placed]);
    await job("job_b", { sandboxId: "sbr_none", provider: "e2b", placedAt: t }, [{ ...placed, sandboxId: "sbr_none" }]);
    const all = await f.call<{ jobs: { id: string; environment: string | null }[] }>("GET", "/v1/jobs");
    expect(Object.fromEntries(all.body.jobs.map((j) => [j.id, j.environment]))).toEqual({ job_a: "py-ci@3", job_b: null });
    expect((await f.call<{ jobs: { id: string }[] }>("GET", "/v1/jobs?environment=py-ci")).body.jobs.map((j) => j.id)).toEqual(["job_a"]);
    expect((await f.call<{ jobs: unknown[] }>("GET", "/v1/jobs?environment=py-ci@2")).body.jobs).toEqual([]);
  });
});
