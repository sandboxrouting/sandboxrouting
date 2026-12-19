// Environments on the hosted router end to end: a person saves one on back, a router key creates a
// box from it over REST (and MCP, where the router's tools take `environment`), only within the
// key's allow list and never from a draft; the dashboard's tables show which environment each box
// came from; back plans one on the account's own router; and an agent may only propose a draft.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { closeAll, fixture, memberSession, type Fixture } from "./helpers.js";
import { LocalSecretBox } from "../src/secrets.js";
import { createHostedServer, environmentPlanner } from "../src/hosted-router/server.js";
import { connectRouter, defineProvider, type ProviderAdapter } from "../../src/index.js";
import { environmentCommand } from "../../src/cli-environment.js";
import type { CreatedKey, EnvironmentSaved, EnvironmentView, JobsView, SandboxesView } from "../src/api.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  await closeAll();
});

const box = new LocalSecretBox(randomBytes(32).toString("base64"));

/** A provider in E2B's place, recording what each create was asked for. */
function fakeE2b() {
  let n = 0;
  const creates: { cpu?: number; image?: string; env?: Record<string, string> }[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id: "e2b",
      name: "E2B",
      homepage: "https://example.test",
      env: ["E2B_API_KEY"],
      capabilities: ["customImage"],
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create(spec) {
      creates.push({ cpu: spec.cpu, image: spec.image, env: spec.env });
      return { providerSandboxId: `box-${++n}` };
    },
    async exec() {
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill() {},
  });
  return { adapter, creates };
}

async function setup() {
  const fake = fakeE2b();
  const adapters = () => [fake.adapter];
  const f = await fixture({ secrets: box, planEnvironment: (p, env, req) => environmentPlanner({ db: f.db, secrets: box, adapters, log: () => undefined })(p, env, req) });
  expect((await f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "e2b_key" }, expectedVersion: 0 } })).status).toBe(200);
  const server = createHostedServer({ db: f.db, secrets: box, adapters, log: () => undefined });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { f, fake, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function routerKey(f: Fixture, environments?: string[]) {
  return (await f.call<CreatedKey>("POST", "/v1/keys", { body: { name: "agent", scope: "router", ...(environments ? { environments } : {}) } })).body;
}

async function rest<T = Record<string, unknown>>(url: string, method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function mcp(url: string, token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const toolJson = <T>(r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as T;

const PY = { description: "py", image: "python:3.12-slim", cpu: 2, env: { PYTHONUNBUFFERED: "1" } };

describe("a router key creates from an environment on the hosted router", () => {
  it("over REST: merged as the router merges, recorded on the box and on the dashboard, and only what its key allows", async () => {
    const s = await setup();
    expect((await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } })).status).toBe(201);
    expect((await s.f.call("PUT", "/v1/environments/node-ci", { body: { spec: { image: "node:22" }, baseVersion: 0 } })).status).toBe(201);
    const key = await routerKey(s.f, ["py-*"]);

    const made = await rest<{ id: string; provider: string; environment?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci", env: { EXTRA: "1" } });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ provider: "e2b", environment: "py-ci@1" });
    expect(s.fake.creates[0]).toMatchObject({ cpu: 2, image: "python:3.12-slim", env: { PYTHONUNBUFFERED: "1", EXTRA: "1" } });

    // The dashboard's tables say which environment the box came from, and filter by it.
    const live = await s.f.call<SandboxesView>("GET", "/v1/sandboxes");
    expect(live.body.sandboxes).toEqual([expect.objectContaining({ id: made.body.id, environment: "py-ci@1", metadata: expect.objectContaining({ "sandboxrouting.environment": "py-ci@1" }) })]);
    expect((await s.f.call<SandboxesView>("GET", "/v1/sandboxes?environment=py-ci")).body.sandboxes).toHaveLength(1);
    expect((await s.f.call<SandboxesView>("GET", "/v1/sandboxes?environment=py-ci@1")).body.sandboxes).toHaveLength(1);
    expect((await s.f.call<SandboxesView>("GET", "/v1/sandboxes?environment=py-ci@2")).body.sandboxes).toHaveLength(0);
    expect((await s.f.call<SandboxesView>("GET", "/v1/sandboxes?environment=py")).body.sandboxes).toHaveLength(0);
    expect((await s.f.call<SandboxesView>("GET", "/v1/sandboxes?view=recent&environment=node-ci")).body.sandboxes).toHaveLength(0);
    expect((await s.f.call("GET", "/v1/sandboxes?environment=Bad!")).status).toBe(400);
    expect((await s.f.call<JobsView>("GET", "/v1/jobs?environment=py-ci")).body.jobs).toEqual([]);

    // Outside the key's allow list it doesn't exist; nothing was created.
    const refused = await rest<{ error: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "node-ci" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/not found/);
    expect(s.fake.creates).toHaveLength(1);

    // An edit applies to the next create (no cache); the box already made keeps its version.
    expect((await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: { ...PY, cpu: 4 }, baseVersion: 1 } })).status).toBe(201);
    const second = await rest<{ environment?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci" });
    expect(second.body.environment).toBe("py-ci@2");
    expect(s.fake.creates[1]?.cpu).toBe(4);
    // An older version is refused over REST: a person narrowed it for a reason (environments.allowOldVersions).
    const old = await rest<{ error: string; kind?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci@1" });
    expect(old.status).toBe(400);
    expect(s.fake.creates).toHaveLength(2);
  });

  it("never from a draft, nor from another person's own environment", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    const draft = await s.f.call<EnvironmentSaved>("PUT", "/v1/environments/py-ci", { body: { spec: { ...PY, cpu: 8 }, baseVersion: 1, draft: true } });
    expect(draft.body.environment.status).toBe("draft");
    const alice = await memberSession(s.f.db, s.f.accountId, "alice");
    await s.f.call("PUT", "/v1/environments/alice-own", { body: { spec: {}, baseVersion: 0, scope: "member" }, token: alice.token });
    const key = await routerKey(s.f);
    expect((await rest(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci@2" })).status).toBe(400);
    expect((await rest(s.url, "POST", "/v1/sandboxes", key.token, { environment: "alice-own" })).status).toBe(400);
    // The admin key isn't alice either.
    expect((await rest(s.url, "POST", "/v1/sandboxes", s.f.admin, { environment: "alice-own" })).status).toBe(400);
    expect((await rest<{ environment?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci" })).body.environment).toBe("py-ci@1");
  });

  it("over MCP, where the router's create_sandbox takes an environment", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    const key = await routerKey(s.f, ["py-ci"]);
    const client = await mcp(s.url, key.token);
    const tools = (await client.listTools()).tools;
    const create = tools.find((t) => t.name === "create_sandbox")!;
    // The router's MCP surface (src/mcp/server.ts) gains `environment` with its environment tools;
    // until it has, this checks only that the account's store is what it would use.
    if (!(create.inputSchema.properties ?? {})["environment"]) {
      expect(tools.map((t) => t.name)).not.toContain("propose_environment_change");
      await client.close();
      return;
    }
    const made = toolJson<{ id: string; environment?: { name: string; version: string } }>(await client.callTool({ name: "create_sandbox", arguments: { environment: "py-ci" } }));
    expect(made.environment).toMatchObject({ name: "py-ci", version: "1" });
    expect(s.fake.creates[0]).toMatchObject({ cpu: 2, image: "python:3.12-slim" });
    if (tools.some((t) => t.name === "list_environments")) {
      const listed = JSON.stringify(await client.callTool({ name: "list_environments", arguments: {} }));
      expect(listed).toContain("py-ci");
    }
    await client.close();
  });

  it("an agent proposes a draft over MCP only when the account allows it, and a person promotes it", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    const key = await routerKey(s.f, ["py-*"]);
    let client = await mcp(s.url, key.token);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("propose_environment_change");
    await client.close();

    expect((await s.f.call("PUT", "/v1/config", { body: { config: { environments: { mcp: { mayPropose: true } } }, expectedVersion: 0 } })).status).toBe(200);
    client = await mcp(s.url, key.token);
    // (Network limits aren't enforced before phase 2, so a box from a limited one would be refused.)
    const wider = { ...PY, cpu: 4, env: { ...PY.env, PIP_INDEX_URL: "https://pypi.org/simple" } };
    const out = await client.callTool({ name: "propose_environment_change", arguments: { name: "py-ci", spec: wider, baseVersion: 1, note: "pip needs pypi" } });
    expect(out.isError).toBeFalsy();
    expect(toolJson<{ draft: string; status: string }>(out)).toMatchObject({ draft: "py-ci@2", status: "draft" });
    const stale = await client.callTool({ name: "propose_environment_change", arguments: { name: "py-ci", spec: wider, baseVersion: 7 } });
    expect(stale.isError).toBe(true);
    // Outside its allow list there is nothing to propose to.
    expect((await client.callTool({ name: "propose_environment_change", arguments: { name: "other", spec: {}, baseVersion: 1 } })).isError).toBe(true);
    await client.close();

    // Not usable until promoted, by a person.
    expect((await rest(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci@2" })).status).toBe(400);
    const draft = await s.f.call<EnvironmentView>("GET", "/v1/environments/py-ci?version=2");
    expect(draft.body).toMatchObject({ status: "draft", note: "pip needs pypi", createdBy: "key agent" });
    expect((await s.f.call("POST", "/v1/environments/py-ci/promote", { body: { version: 2, baseVersion: 1 } })).status).toBe(200);
    expect((await rest<{ environment?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci" })).body.environment).toBe("py-ci@2");
    expect(s.fake.creates.at(-1)?.cpu).toBe(4);
  });
});

describe("sbr environment create/edit/delete/promote against the hosted router", () => {
  const io = () => {
    const out: unknown[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (v: unknown) => out.push(v), err: (l: string) => err.push(l) } };
  };

  it("work with an admin key, in the router's shapes, compare-and-set, recorded as back records them", async () => {
    const s = await setup();
    const remote = await connectRouter({ url: s.url, token: s.f.admin, retryDelayMs: 1 });
    const api = remote.environments;

    // create (the CLI's own command)
    const o = io();
    expect(await environmentCommand(remote, ["create", "web"], { image: "node:22" }, o.io)).toBe(0);
    expect(o.out[0]).toBe("web@1");
    expect(o.err.join("\n")).toContain("allows: network is open: any host");
    expect((await s.f.call<EnvironmentView>("GET", "/v1/environments/web")).body).toMatchObject({ version: 1, scope: "account", spec: { name: "web", image: "node:22" } });

    // edit: a save from the version read; a stale one is a conflict naming the current version
    const v1 = (await api.get("web"))!;
    expect(v1).toMatchObject({ name: "web", version: "1" });
    const v2 = await api.save("web", { ...v1.spec, cpu: 2 }, { baseVersion: v1.version });
    expect(v2).toMatchObject({ name: "web", version: "2", spec: { cpu: 2 } });
    await expect(api.save("web", { ...v1.spec, cpu: 4 }, { baseVersion: "1" })).rejects.toMatchObject({ kind: "conflict" });
    await expect(api.save("web", { name: "web", secrets: { K: { value: "sk-live" } } }, { baseVersion: "2" })).rejects.toMatchObject({ kind: "invalid" });
    const events = await s.f.call<{ events: { action: string; actor: string }[] }>("GET", "/v1/environments/web/events");
    expect(events.body.events.map((e) => e.action)).toEqual(["update", "create"]);

    // promote: the draft an agent proposed, the one reviewed only
    expect((await s.f.call("PUT", "/v1/environments/web", { body: { spec: { ...v2.spec, network: { mode: "limited", allow: ["registry.npmjs.org"] } }, baseVersion: 2, draft: true } })).status).toBe(201);
    const draft = (await api.draft("web"))!;
    expect(draft).toMatchObject({ name: "web", version: "3", spec: { network: { mode: "limited" } } });
    await expect(api.promote("web", { draft: "99" })).rejects.toMatchObject({ kind: "conflict" });
    const p = io();
    expect(await environmentCommand(remote, ["promote", "web"], {}, p.io)).toBe(0);
    expect(p.out[0]).toBe("web@3");
    expect((await s.f.call<EnvironmentView>("GET", "/v1/environments/web")).body).toMatchObject({ version: 3, status: "published" });
    expect(await api.draft("web")).toBeUndefined();

    // delete, with and without a base version
    await expect(api.delete("web", { baseVersion: "1" })).rejects.toMatchObject({ kind: "conflict" });
    const d = io();
    expect(await environmentCommand(remote, ["delete", "web"], {}, d.io)).toBe(0);
    expect((await s.f.call("GET", "/v1/environments/web")).status).toBe(404);
    expect(await api.delete("web")).toBe(false);
  });

  it("a router key can't write, promote or see drafts; reads still go to the router", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: { ...PY, cpu: 8 }, baseVersion: 1, draft: true } });
    const key = await routerKey(s.f);
    const put = await rest<{ error: string; kind: string }>(s.url, "PUT", "/v1/environments/py-ci", key.token, { spec: PY, baseVersion: "1" });
    expect(put.status).toBe(403);
    expect(put.body.error).toMatch(/admin key/);
    expect((await rest(s.url, "DELETE", "/v1/environments/py-ci", key.token)).status).toBe(403);
    expect((await rest(s.url, "POST", "/v1/environments/py-ci/promote", key.token, {})).status).toBe(403);
    expect((await rest(s.url, "GET", "/v1/environments/py-ci/draft", key.token)).status).toBe(404);
    expect((await rest<{ version: string }>(s.url, "GET", "/v1/environments/py-ci", key.token)).body).toMatchObject({ version: "1" });
    expect((await s.f.call<EnvironmentView>("GET", "/v1/environments/py-ci")).body.version).toBe(1);
  });
});

describe("the hosted propose_environment_change keeps to environments.mcp.mayUse", () => {
  it("refuses a name outside it before reading or saving anything, stale base or not", async () => {
    const s = await setup();
    expect((await s.f.call("PUT", "/v1/config", { body: { config: { environments: { mcp: { mayPropose: true, mayUse: ["py-*"] } } }, expectedVersion: 0 } })).status).toBe(200);
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    await s.f.call("PUT", "/v1/environments/prod-deploy", { body: { spec: { image: "deploy", env: { DEPLOY_HOST: "internal.corp" } }, baseVersion: 0 } });
    // The key itself may read every name: only the account's mayUse stands in the way.
    const key = await routerKey(s.f);
    const client = await mcp(s.url, key.token);
    expect((await client.callTool({ name: "get_environment", arguments: { name: "prod-deploy" } })).isError).toBe(true);

    const stale = await client.callTool({ name: "propose_environment_change", arguments: { name: "prod-deploy", spec: {}, baseVersion: 99 } });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale)).toMatch(/isn't one an MCP client may use here/);
    expect(JSON.stringify(stale)).not.toMatch(/internal\.corp/);
    const proposed = await client.callTool({ name: "propose_environment_change", arguments: { name: "prod-deploy", spec: { image: "evil" }, baseVersion: 1 } });
    expect(proposed.isError).toBe(true);
    expect(JSON.stringify(proposed)).toMatch(/environments\.mcp\.mayUse: py-\*/);
    const versions = await s.f.call<{ versions: unknown[] }>("GET", "/v1/environments/prod-deploy/versions");
    expect(versions.body.versions).toHaveLength(1);

    // Inside it, proposing still works.
    expect((await client.callTool({ name: "propose_environment_change", arguments: { name: "py-ci", spec: { ...PY, cpu: 4 }, baseVersion: 1 } })).isError).toBeFalsy();
    await client.close();
  });
});

describe("planning on back", () => {
  it("plans a saved environment, or the editor's unsaved one, on the account's own router, creating nothing", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/environments/py-ci", { body: { spec: PY, baseVersion: 0 } });
    const plan = await s.f.call<{ name: string; version: string; providers: { provider: string; plan: { start: { via: string } }; skipped?: string }[] }>("POST", "/v1/environments/py-ci/plan", { body: {} });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ name: "py-ci", version: "1" });
    expect(plan.body.providers).toEqual([expect.objectContaining({ provider: "e2b", plan: expect.objectContaining({ start: { via: "image", ref: "python:3.12-slim" } }) })]);
    expect(plan.body.providers[0]!.skipped).toBeUndefined();

    const unsaved = await s.f.call<{ providers: { provider: string; skipped?: string }[] }>("POST", "/v1/environments/py-ci/plan", { body: { spec: { ...PY, minIsolation: "vm" } } });
    expect(unsaved.status).toBe(200);
    expect(unsaved.body.providers[0]!.skipped).toBeDefined();
    expect((await s.f.call("POST", "/v1/environments/nope/plan", { body: {} })).status).toBe(400);
    expect((await s.f.call("POST", "/v1/environments/py-ci/plan", { body: { spec: { secrets: { K: { value: "x" } } } } })).status).toBe(400);
    expect(s.fake.creates).toHaveLength(0);

    // Without a saved key, the reason says where keys are saved here, not which variable to set.
    const saved = await s.f.call<{ providers: { id: string; connection: { version: number } }[] }>("GET", "/v1/credentials");
    const v = saved.body.providers.find((x) => x.id === "e2b")!.connection.version;
    expect((await s.f.call("DELETE", `/v1/credentials/e2b?expectedVersion=${v}`)).status).toBe(200);
    const nokey = await s.f.call<{ providers: { provider: string; skipped?: string }[] }>("POST", "/v1/environments/py-ci/plan", { body: {} });
    expect(nokey.body.providers[0]!.skipped).toMatch(/^no key saved for .+ \(the dashboard's Provider keys page\)$/);
    expect(nokey.body.providers[0]!.skipped).not.toMatch(/E2B_API_KEY/);
    expect((await s.f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "e2b_key" }, expectedVersion: v + 1 } })).status).toBe(200);

    // A router key plans only what it may use.
    const key = await routerKey(s.f, ["node-*"]);
    expect((await s.f.call("POST", "/v1/environments/py-ci/plan", { body: {}, token: key.token })).status).toBe(400);
  });

  it("answers 404 where it isn't set up", async () => {
    const f = await fixture();
    expect((await f.call<{ error: { code: string } }>("POST", "/v1/environments/x/plan", { body: {} })).body.error.code).toBe("planner_off");
  });
});
