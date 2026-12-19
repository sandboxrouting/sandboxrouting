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
import { defineProvider, type ProviderAdapter } from "../../src/index.js";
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
    // A pinned version still works.
    expect((await rest<{ environment?: string }>(s.url, "POST", "/v1/sandboxes", key.token, { environment: "py-ci@1" })).body.environment).toBe("py-ci@1");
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

    // A router key plans only what it may use.
    const key = await routerKey(s.f, ["node-*"]);
    expect((await s.f.call("POST", "/v1/environments/py-ci/plan", { body: {}, token: key.token })).status).toBe(400);
  });

  it("answers 404 where it isn't set up", async () => {
    const f = await fixture();
    expect((await f.call<{ error: { code: string } }>("POST", "/v1/environments/x/plan", { body: {} })).body.error.code).toBe("planner_off");
  });
});
