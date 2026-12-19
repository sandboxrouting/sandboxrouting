// Environments through every surface but the CLI: the REST routes (reads, plans, writes behind
// environments.restWrites with compare-and-set), `environment` on create, route and jobs, the
// remote client over those routes, and the MCP tools (mayUse, the default environment, drafts).

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  connectRouter,
  createMcpServer,
  createServer,
  diffEnvironments,
  FileEnvironmentStore,
  MemoryEnvironmentStore,
  MemoryLedger,
  SandboxRouter,
  SandboxRouterError,
  widenings,
  type EnvironmentSpec,
  type EnvironmentStore,
} from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

const shells: LocalShell[] = [];
const servers: Server[] = [];
const temps: string[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
});
afterAll(async () => {
  for (const s of shells.splice(0)) await s.cleanup();
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});

const PY: EnvironmentSpec = {
  name: "py",
  description: "Python, set up",
  env: { PYTHONUNBUFFERED: "1" },
  network: { mode: "open" },
  setup: { script: 'echo ready > "$HOME/ready"' },
  metadata: { team: "ml" },
};
const CI: EnvironmentSpec = { name: "ci-small", cpu: 1 };
const NET: EnvironmentSpec = { name: "net", maxTimeoutSec: 600, network: { mode: "limited", allow: ["pypi.org"] } };

function makeRouter(o: { store?: EnvironmentStore; config?: object } = {}) {
  const p = localShellProvider({ id: "shell" });
  shells.push(p);
  const environments = o.store ?? new MemoryEnvironmentStore([PY, CI, NET]);
  const r = new SandboxRouter({
    providers: [p],
    ledger: new MemoryLedger(),
    env: {},
    environments,
    bringUp: { pollMs: 50 },
    config: { providers: { shell: { freeTier: { kind: "unlimited" } } }, ...o.config },
  });
  return { r, p, store: environments };
}

async function serve(r: SandboxRouter) {
  const server = createServer(r).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : undefined) as any };
  };
  return { base, call };
}

async function mcp(r: SandboxRouter) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(r).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const body = (res.content as { text: string }[])[0]!.text;
    return { isError: Boolean(res.isError), body, json: () => JSON.parse(body) };
  };
  return { client, call };
}

describe("REST: /v1/environments", () => {
  it("lists, reads (by name, ?version= and name@version) and plans; unknown ones are 404", async () => {
    const { r } = makeRouter();
    const { call } = await serve(r);
    const list = await call("GET", "/environments");
    expect(list.status).toBe(200);
    expect(list.body.map((e: { name: string }) => e.name)).toEqual(["ci-small", "net", "py"]);
    expect(Object.keys(list.body[2]).sort()).toEqual(["description", "hash", "name", "version"]);

    const got = await call("GET", "/environments/py");
    expect(got.status).toBe(200);
    expect(Object.keys(got.body).sort()).toEqual(["hash", "name", "spec", "version"]);
    expect(got.body.spec.setup.script).toContain("echo ready");
    expect((await call("GET", `/environments/py?version=${got.body.version}`)).body.hash).toBe(got.body.hash);
    expect((await call("GET", `/environments/py@${got.body.version}`)).status).toBe(200);
    expect((await call("GET", "/environments/py?version=000000000000")).status).toBe(404);
    expect((await call("GET", "/environments/nope")).body).toEqual({ error: 'environment "nope" not found' });
    expect((await call("GET", `/environments/py@${got.body.version}?version=${got.body.version}`)).status).toBe(400);

    const plan = await call("POST", "/environments/py/plan", { spec: { cpu: 2 } });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ name: "py", version: got.body.version });
    expect(plan.body.providers).toEqual([{ provider: "shell", plan: expect.objectContaining({ setup: { via: "on-create", detached: true }, env: { via: "create" } }) }]);
    expect(plan.body.route.ordered.map((e: { provider: string }) => e.provider)).toEqual(["shell"]);
    expect((await call("POST", "/environments/py/plan", {})).status).toBe(200);
    expect((await call("POST", "/environments/nope/plan", {})).status).toBe(400);
    expect((await call("POST", "/environments/py/plan", { spec: { environment: "ci-small" } })).status).toBe(400);
    expect((await call("POST", "/environments/py/plan", { spec: { setup: { script: "x" } } })).body.error).toMatch(/setup is the environment's own/);
  });

  it("refuses writes unless config environments.restWrites is on: 405 with a clear error", async () => {
    const { r, store } = makeRouter();
    const { call } = await serve(r);
    const put = await call("PUT", "/environments/new-one", { spec: { cpu: 1 }, baseVersion: null });
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET");
    expect(put.body).toMatchObject({ kind: "unsupported" });
    expect(put.body.error).toMatch(/environments\.restWrites/);
    // It doesn't send the person back to the command that just failed (`sbr environment edit` over SBR_ROUTER_URL).
    expect(put.body.error).not.toMatch(/sbr environment/);
    expect((await call("DELETE", "/environments/py")).status).toBe(405);
    expect(await store.get("new-one")).toBeUndefined();
    expect(await store.get("py")).toBeDefined();
  });

  it("with restWrites: PUT is a compare-and-set (201; 409 with the current version when stale), DELETE too", async () => {
    const { r, store } = makeRouter({ config: { environments: { restWrites: true } } });
    const { call } = await serve(r);
    const made = await call("PUT", "/environments/web", { spec: { image: "node:22", network: { mode: "limited", allow: ["registry.npmjs.org"] } }, baseVersion: null });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: "web", spec: { name: "web", image: "node:22" } });
    // A second create of the same name, or an edit from a stale version, changes nothing.
    const again = await call("PUT", "/environments/web", { spec: { image: "node:20" } });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ kind: "conflict", current: made.body.version });
    const edited = await call("PUT", "/environments/web", { spec: { image: "node:24" }, baseVersion: made.body.version });
    expect(edited.status).toBe(201);
    const stale = await call("PUT", "/environments/web", { spec: { image: "node:18" }, baseVersion: made.body.version });
    expect(stale.status).toBe(409);
    expect(stale.body.current).toBe(edited.body.version);
    expect((await store.get("web"))!.spec.image).toBe("node:24");
    // The old version stays resolvable for boxes made from it.
    expect((await call("GET", `/environments/web?version=${made.body.version}`)).body.spec.image).toBe("node:22");

    // References only, no file paths, a matching name.
    expect((await call("PUT", "/environments/bad", { spec: { secrets: { K: { value: "plain" } } } })).body.error).toMatch(/reference/);
    expect((await call("PUT", "/environments/bad", { spec: { files: { a: { path: "/etc/passwd" } } } })).status).toBe(400);
    expect((await call("PUT", "/environments/bad", { spec: { setup: { script: { file: "/etc/shadow" } } } })).status).toBe(400);
    expect((await call("PUT", "/environments/bad", { spec: { name: "other" } })).body.error).toMatch(/saved as "bad"/);
    expect((await call("PUT", "/environments/Bad", { spec: {} })).status).toBe(400);
    expect((await call("PUT", "/environments/bad", {})).status).toBe(400);
    expect((await call("PUT", "/environments/bad", { spec: {}, baseVersion: 3 })).status).toBe(400);

    expect((await call("DELETE", `/environments/web?baseVersion=${made.body.version}`)).status).toBe(409);
    expect((await call("DELETE", "/environments/web")).body).toEqual({ name: "web", deleted: true });
    expect((await call("DELETE", "/environments/web")).status).toBe(404);
  });

  it("a router whose store takes no writes answers 501 even with restWrites", async () => {
    const { r } = makeRouter({ store: new FileEnvironmentStore({ definitions: { py: {} } }), config: { environments: { restWrites: true } } });
    const { call } = await serve(r);
    const put = await call("PUT", "/environments/x", { spec: {} });
    expect(put.status).toBe(501);
  });
});

describe("REST: environment on create, route and jobs", () => {
  it("route checks the caller's spec like create: names only, no router metadata", async () => {
    const { r } = makeRouter();
    const { call } = await serve(r);
    const ok = await call("POST", "/route", { environment: "py" });
    expect(ok.status).toBe(200);
    expect(ok.body.ordered.map((e: { provider: string }) => e.provider)).toEqual(["shell"]);
    const inline = await call("POST", "/route", { environment: { name: "x", files: { a: { path: "/etc/passwd" } } } });
    expect(inline.status).toBe(400);
    expect(inline.body.error).toMatch(/inline definitions are for the SDK only/);
    expect((await call("POST", "/route", { metadata: { "sandboxrouting.owner": "me" } })).status).toBe(400);
    expect((await call("POST", "/route", { environment: "nope" })).body.error).toBe('environment "nope" not found');
  });

  it("creates from an environment, set up before it is returned", async () => {
    const { r } = makeRouter();
    const { call } = await serve(r);
    const made = await call("POST", "/sandboxes", { environment: "py" });
    expect(made.status).toBe(201);
    expect(made.body.environment).toMatch(/^py@[0-9a-f]{12}$/);
    const read = await fetch(`${(await serve(r)).base}/v1/sandboxes/${made.body.id}/files?path=ready`);
    expect((await read.text()).trim()).toBe("ready");
  });

  it("a job's sandbox.environment is pinned to the version it named at submit, through POST /v1/jobs", async () => {
    const { r, store } = makeRouter();
    const { call } = await serve(r);
    const before = (await store.get("py"))!;
    const job = await call("POST", "/jobs?wait=1", { sandbox: { environment: "py" }, steps: [{ run: 'cat "$HOME/ready"' }] });
    expect(job.status).toBe(200);
    expect(job.body.state).toBe("succeeded");
    expect((await r.ledger.read()).jobs[job.body.id]!.spec.sandbox!.environment).toBe(`py@${before.version}`);
    const box = await r.get(job.body.placements[0].sandboxId);
    expect(box?.environment).toBe(`py@${before.version}`);
    expect((await call("POST", "/jobs", { sandbox: { environment: { name: "x" } }, steps: [{ run: "true" }] })).status).toBe(400);
    expect((await call("POST", "/jobs", { sandbox: { environment: "nope" }, steps: [{ run: "true" }] })).body.error).toBe('environment "nope" not found');
  });
});

describe("remote client: environments over REST", () => {
  it("lists, gets, plans, saves (compare-and-set), deletes, and creates from one", async () => {
    const { r } = makeRouter({ config: { environments: { restWrites: true } } });
    const { base } = await serve(r);
    const remote = await connectRouter({ url: base, env: {}, retryDelayMs: 1 });
    expect((await remote.environments.list()).map((e) => e.name)).toEqual(["ci-small", "net", "py"]);
    const py = (await remote.environments.get("py"))!;
    expect(py.spec.metadata).toEqual({ team: "ml" });
    expect((await remote.environments.get(`py@${py.version}`))!.hash).toBe(py.hash);
    expect(await remote.environments.get("nope")).toBeUndefined();
    const plan = await remote.environments.plan("py", { cpu: 2 });
    expect(plan.route.ordered.map((e) => e.provider)).toEqual(["shell"]);

    const saved = await remote.environments.save("tiny", { cpu: 1 }, { baseVersion: null });
    expect(saved.name).toBe("tiny");
    await expect(remote.environments.save("tiny", { cpu: 2 }, { baseVersion: null })).rejects.toMatchObject({ kind: "conflict" });
    const next = await remote.environments.save("tiny", { cpu: 2 }, { baseVersion: saved.version });
    expect(next.spec.cpu).toBe(2);
    expect(await remote.environments.delete("tiny")).toBe(true);
    expect(await remote.environments.delete("tiny")).toBe(false);

    const sbx = await remote.create({ environment: "py" });
    expect((await sbx.info())?.environment).toBe(`py@${py.version}`);
    expect((await sbx.commands.run('cat "$HOME/ready"')).stdout.trim()).toBe("ready");
    await sbx.kill();
  });
});

describe("MCP: environment tools", () => {
  it("lists only the environments mayUse allows, with what is set up and what the network allows", async () => {
    const { r } = makeRouter({ config: { environments: { mcp: { mayUse: ["p*"] } } } });
    const { client, call } = await mcp(r);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_environments", "get_environment", "plan_environment"]));
    expect(names).not.toContain("propose_environment_change");
    const create = (await client.listTools()).tools.find((t) => t.name === "create_sandbox")!;
    expect(JSON.stringify(create.inputSchema)).toMatch(/set up already/);

    const list = (await call("list_environments")).json();
    expect(list).toEqual([expect.objectContaining({ name: "py", network: { mode: "open" }, setUp: expect.objectContaining({ setupScript: true }), variables: ["PYTHONUNBUFFERED"] })]);
    expect((await call("get_environment", { name: "py" })).json().spec.name).toBe("py");
    const refused = await call("get_environment", { name: "ci-small" });
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatch(/isn't one an MCP client may use here \(environments\.mcp\.mayUse: p\*\)/);
    expect((await call("plan_environment", { name: "ci-small" })).isError).toBe(true);
    const plan = (await call("plan_environment", { name: "py", spec: { cpu: 2 } })).json();
    expect(plan.order).toEqual([{ provider: "shell", lane: expect.any(String) }]);
    expect(plan.providers[0].plan.setup.via).toBe("on-create");
  });

  it("create_sandbox and run_job take an environment, within mayUse; an invalid request names how a person widens it", async () => {
    const { r } = makeRouter({ config: { environments: { mcp: { mayUse: ["py", "net"] } } } });
    const { call } = await mcp(r);
    const made = await call("create_sandbox", { environment: "py" });
    expect(made.isError).toBe(false);
    const body = made.json();
    expect(body.sandbox.environment).toMatch(/^py@/);
    expect(body.environment).toMatchObject({ name: "py", network: { mode: "open" }, bringUp: { state: "done" } });

    const other = await call("create_sandbox", { environment: "ci-small" });
    expect(other.isError).toBe(true);
    expect(other.body).toMatch(/ci-small isn't one an MCP client may use/);
    const job = await call("run_job", { sandbox: { environment: "ci-small" }, steps: [{ run: "true" }] });
    expect(job.isError).toBe(true);
    expect(job.body).toMatch(/ci-small isn't one an MCP client may use/);
    const ran = await call("run_job", { sandbox: { environment: "py" }, steps: [{ run: 'cat "$HOME/ready"' }] });
    expect(ran.json()).toMatchObject({ state: "succeeded", lastResult: { stdoutTail: "ready\n" } });

    // A request that would widen the environment is refused, with who can widen it.
    const wider = await call("create_sandbox", { environment: "net", timeoutSec: 3600 });
    expect(wider.isError).toBe(true);
    expect(wider.body).toMatch(/^invalid: environment net: timeoutSec.*\(only a person can widen environment net \(they edit its definition\); ask them\)$/s);
    // Anything else is said as it is.
    expect((await call("create_sandbox", { environment: "py", providers: ["elsewhere"] })).body).not.toMatch(/widen/);
  });

  it("can't opt out of the router's default environment", async () => {
    const { r } = makeRouter({ config: { environments: { default: "py" } } });
    const { call } = await mcp(r);
    const out = await call("create_sandbox", { environment: "" });
    expect(out.isError).toBe(true);
    expect(out.body).toMatch(/can't opt out of it/);
    const made = (await call("create_sandbox", {})).json();
    expect(made.sandbox.environment).toMatch(/^py@/);
  });

  it("propose_environment_change, with mayPropose: a draft no box can use until a person promotes it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sbr-env-mcp-"));
    temps.push(dir);
    const store = new FileEnvironmentStore({ dir, versionsDir: join(dir, ".versions") });
    await store.save("py", { network: { mode: "limited", allow: ["pypi.org"] } }, { baseVersion: null });
    const { r } = makeRouter({ store, config: { environments: { mcp: { mayPropose: true, mayUse: ["py"] } } } });
    const { client, call } = await mcp(r);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("propose_environment_change");

    const before = (await store.get("py"))!;
    const proposed = await call("propose_environment_change", { name: "py", spec: { network: { mode: "limited", allow: ["pypi.org", "api.openai.com"] } } });
    expect(proposed.isError).toBe(false);
    expect(proposed.json()).toMatchObject({ widens: ["network may reach api.openai.com"], next: expect.stringMatching(/sbr environment promote py/) });
    expect((await readdir(dir)).sort()).toEqual([".versions", "py.draft.json", "py.json"]);
    // The draft changes nothing: the store and the routes still see the old version.
    expect((await store.get("py"))!.hash).toBe(before.hash);
    expect((await call("get_environment", { name: "py" })).json().spec.network.allow).toEqual(["pypi.org"]);
    // Not for names it may not use, and no values.
    expect((await call("propose_environment_change", { name: "prod", spec: {} })).isError).toBe(true);
    expect((await call("propose_environment_change", { name: "py", spec: { secrets: { K: { value: "v" } } } })).body).toMatch(/reference/);

    const promoted = await r.environments.promote("py");
    expect(promoted.spec.network!.allow).toEqual(["pypi.org", "api.openai.com"]);
    expect((await store.get("py"))!.hash).toBe(promoted.hash);
    expect((await readdir(dir)).sort()).toEqual([".versions", "py.json"]);
    await expect(r.environments.promote("py")).rejects.toThrow(/no draft/);
  });
});

describe("diff and widenings", () => {
  it("lists changed fields by key, and what the newer version allows that the older didn't", () => {
    const a: EnvironmentSpec = { name: "e", image: "a", env: { A: "1", B: "2" }, network: { mode: "limited", allow: ["*.example.com"], deny: ["10.0.0.0/8"] }, minIsolation: "microvm" };
    const b: EnvironmentSpec = {
      name: "e",
      image: "b",
      env: { A: "1", C: "op://V/I/f" },
      network: { mode: "limited", allow: ["api.example.com", "evil.test"], presets: ["npm"], minEnforcement: "advisory" },
      secrets: { K: { ref: "op://V/K/f", preset: "openai" } },
      minIsolation: "container",
    };
    expect(diffEnvironments(a, b).map((c) => c.path)).toEqual(["env.B", "env.C", "image", "minIsolation", "network.allow", "network.deny", "network.minEnforcement", "network.presets", "secrets.K"]);
    expect(widenings(a, b)).toEqual([
      "network may reach evil.test",
      "network may reach the hosts of preset npm",
      "network no longer refuses 10.0.0.0/8",
      "network may be advisory only (nothing stops code that ignores the proxy)",
      "secret K (op://V/K/f), sent to preset openai",
      "variable C reads op://V/I/f",
      "isolation floor lowered from microvm to container",
    ]);
    expect(widenings(b, b)).toEqual([]);
    expect(widenings({ name: "e", network: { mode: "none" } }, { name: "e", network: { mode: "limited" } })).toEqual(['network goes from "none" to "limited"', "network may use any DNS resolver"]);
    expect(widenings(undefined, { name: "e", setup: { script: "x" } })).toEqual(["network is open: any host", "a setup script, run as root"]);
  });

  it("a store with no writes says so", async () => {
    const r = new SandboxRouter({ providers: [], ledger: new MemoryLedger(), env: {} });
    await expect(r.environments.save("x", {}, { baseVersion: null })).rejects.toThrow(SandboxRouterError);
  });
});

describe("FileEnvironmentStore writes: the directory form, compare-and-set", () => {
  it("saves with the script beside the definition, refuses a stale base or a config name, removes both files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sbr-env-writes-"));
    temps.push(dir);
    const store = new FileEnvironmentStore({ dir, definitions: { pinned: { cpu: 1 } } });
    const v1 = await store.save("app", { setup: { script: "make\n" } }, { baseVersion: null });
    expect((await readdir(dir)).sort()).toEqual(["app.json", "app.setup.sh"]);
    expect((await store.get("app"))!.hash).toBe(v1.hash);
    await expect(store.save("app", { cpu: 2 }, { baseVersion: null })).rejects.toMatchObject({ kind: "conflict", current: v1.version });
    await expect(store.save("app", { cpu: 2 }, { baseVersion: "000000000000" })).rejects.toMatchObject({ kind: "conflict" });
    const v2 = await store.save("app", { cpu: 2, setup: { script: "make test\n" } }, { baseVersion: v1.version });
    expect((await store.get("app"))!.spec.setup!.script).toBe("make test\n");
    expect(JSON.parse((await store.readSource("app"))!.text).setup.script).toEqual({ file: "app.setup.sh" });
    // Two saves from one process at once: one wins, the other is a conflict, never a lost update.
    const both = await Promise.allSettled([store.save("app", { cpu: 3 }, { baseVersion: v2.version }), store.save("app", { cpu: 4 }, { baseVersion: v2.version })]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(store.save("pinned", { cpu: 2 }, { baseVersion: null })).rejects.toThrow(/defined in the config file/);
    await expect(store.saveDraft("pinned", {})).rejects.toThrow(/defined in the config file/);
    const src = await store.readSource("app");
    await expect(store.writeSource("app", "{ not json", { baseVersion: src!.version })).rejects.toThrow(/app\.json/);
    await expect(store.remove("app", { baseVersion: v1.version })).rejects.toMatchObject({ kind: "conflict" });
    expect(await store.remove("app")).toBe(true);
    expect(await readdir(dir)).toEqual([]);
    expect(await store.remove("app")).toBe(false);
    // A store with no directory takes no writes.
    await expect(new FileEnvironmentStore({}).save("x", {}, { baseVersion: null })).rejects.toMatchObject({ kind: "unsupported" });
  });
});
