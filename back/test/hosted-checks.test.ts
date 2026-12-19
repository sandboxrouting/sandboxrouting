// Scheduled checks on the hosted router: POST /internal/checks (the sweep token) runs the checks
// each account's config environments.checks.schedule makes due, a few per account and none once the
// call's time budget is spent; each account's results go in its own ledger, so a provider whose
// network check fails is downgraded for that account only. The account config takes a schedule no
// more often than every 6 hours, on the hosted catalog's providers.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { closeAll, fixture, type Fixture } from "./helpers.js";
import { LocalSecretBox } from "../src/secrets.js";
import { accountRouterDeps, createHostedServer, type ChecksResult, type HostedOptions } from "../src/hosted-router/server.js";
import { accountRouter } from "../src/hosted-router/account.js";
import { defineProvider, type EnvironmentCheckReport, type ProviderAdapter } from "../../src/index.js";
import { createKey } from "../src/keys.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  await closeAll();
});

const box = new LocalSecretBox(randomBytes(32).toString("base64"));

/**
 * A provider in E2B's place that claims its own egress control. Its boxes answer the check's
 * commands; on an account whose key is "leaky" the control leaks (blocked probes get through).
 */
function checkedE2b(o: { gate?: Promise<void> } = {}) {
  let n = 0;
  const created: string[] = [];
  const killed: string[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id: "e2b",
      name: "E2B",
      homepage: "https://example.test",
      env: ["E2B_API_KEY"],
      capabilities: [],
      isolation: "microvm",
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      egress: { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", enforced: "outside", dnsWithAllowlist: "allowed" },
    },
    async create() {
      const id = `box-${++n}`;
      created.push(id);
      return { providerSandboxId: id };
    },
    async exec(_id, cmd, _opts, ctx) {
      const leaky = ctx.env["E2B_API_KEY"] === "leaky";
      if (cmd.includes("os-release")) {
        await o.gate;
        return { stdout: 'PRETTY_NAME="Debian GNU/Linux 12"\n', stderr: "", exitCode: 0 };
      }
      if (cmd.includes("sbr_probe()")) {
        const lines = [...cmd.matchAll(/printf '%s %s\\n' '([a-z]\d+)'/g)].map(([, key]) => `${key} ${key!.startsWith("a") || leaky ? "reachable" : "blocked ConnectionRefusedError: refused"}`);
        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }
      if (cmd.includes("flushed:")) return { stdout: "flushed:\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill(id) {
      killed.push(id);
    },
  });
  return { adapter, created, killed };
}

const SCHEDULE = { environments: { checks: { schedule: [{ environment: "offline", providers: ["e2b"], everyHours: 6 }] } } };

/** An account with e2b's key (`key`), the environment "offline" and, unless `schedule` is false, the schedule. */
async function account(f: Fixture, key: string, schedule = true) {
  expect((await f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: key }, expectedVersion: 0 } })).status).toBe(200);
  expect((await f.call("PUT", "/v1/environments/offline", { body: { spec: { network: { mode: "none" } }, baseVersion: 0 } })).status).toBe(201);
  if (schedule) expect((await f.call("PUT", "/v1/config", { body: { config: SCHEDULE, expectedVersion: 0 } })).status).toBe(200);
}

async function setup(hosted: Partial<HostedOptions> = {}) {
  const fake = checkedE2b();
  const adapters = () => [fake.adapter];
  const a = await fixture({ secrets: box });
  const b = await fixture({ secrets: box, db: a.db });
  const c = await fixture({ secrets: box, db: a.db });
  await account(a, "leaky");
  await account(b, "tight");
  await account(c, "leaky", false);
  const opts: HostedOptions = { db: a.db, secrets: box, adapters, sweepToken: "sweep-token", log: () => undefined, ...hosted };
  const server = createHostedServer(opts);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (token = "sweep-token", method = "POST") => {
    const res = await fetch(`${url}/internal/checks`, { method, headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as ChecksResult };
  };
  const routerOf = (f: Fixture) => accountRouter(accountRouterDeps(opts), { sweep: true, accountId: f.accountId });
  return { a, b, c, fake, call, routerOf };
}

describe("POST /internal/checks", () => {
  it("runs each scheduled account's due checks; a failed network check downgrades the provider for that account only", async () => {
    const s = await setup();
    expect((await s.call("wrong")).status).toBe(401);
    expect((await s.call("sweep-token", "GET")).status).toBe(405);

    const first = await s.call();
    expect(first.status).toBe(200);
    // Two accounts have a schedule; the third doesn't, so nothing of it is checked.
    expect(first.body).toEqual({ accounts: 2, ran: 2, passed: 1, failed: 1, deferred: 0, errors: 0 });
    expect(s.fake.killed.sort()).toEqual(s.fake.created.sort());

    const ra = await s.routerOf(s.a);
    const rb = await s.routerOf(s.b);
    const rc = await s.routerOf(s.c);
    expect((await ra.environments.checks()).find((r) => r.facet === "network")).toMatchObject({ provider: "e2b", result: "fail", enforcement: "provider", environment: "offline" });
    expect((await rb.environments.checks()).find((r) => r.facet === "network")).toMatchObject({ provider: "e2b", result: "pass" });
    expect(await rc.environments.checks()).toEqual([]);

    const pa = await ra.environments.plan("offline");
    expect(pa.route.ordered).toEqual([]);
    expect(pa.route.skipped).toContainEqual({ provider: "e2b", reason: expect.stringMatching(/^environment offline: network "none": its last network check failed on \d{4}-\d{2}-\d{2}: blocked example\.com:443: expected blocked$/) });
    expect(pa.providers[0]!.lastCheck).toMatchObject({ network: "fail", downgraded: expect.stringMatching(/^its last network check failed/) });
    expect((await rb.environments.plan("offline")).route.ordered.map((e) => e.provider)).toEqual(["e2b"]);
    // The unscheduled account with the same leaky key isn't downgraded: it has no failed check of its own.
    expect((await rc.environments.plan("offline")).route.ordered.map((e) => e.provider)).toEqual(["e2b"]);

    // Nothing is due again within 6 hours.
    expect((await s.call()).body).toEqual({ accounts: 2, ran: 0, passed: 0, failed: 0, deferred: 0, errors: 0 });
  });

  it("per-account caps and the call's time budget defer what is left", async () => {
    const capped = await setup({ checksPerAccount: 0 });
    expect((await capped.call()).body).toEqual({ accounts: 2, ran: 0, passed: 0, failed: 0, deferred: 2, errors: 0 });
    expect(capped.fake.created).toEqual([]);
    await closeAll();
    const spent = await setup({ checkBudgetMs: 0 });
    expect((await spent.call()).body).toMatchObject({ ran: 0, deferred: 2 });
    expect(spent.fake.created).toEqual([]);
  });

  it("the account config takes a schedule at least every 6 hours, on the hosted catalog's providers", async () => {
    const f = await fixture({ secrets: box });
    const put = (config: unknown, expectedVersion = 0) => f.call<{ error?: { message: string } }>("PUT", "/v1/config", { body: { config, expectedVersion } });
    const often = await put({ environments: { checks: { schedule: [{ environment: "offline", everyHours: 1 }] } } });
    expect(often.status).toBe(400);
    expect(JSON.stringify(often.body)).toMatch(/at least 6 on the hosted router/);
    const docker = await put({ environments: { checks: { schedule: [{ environment: "offline", providers: ["docker"], everyHours: 24 }] } } });
    expect(docker.status).toBe(400);
    expect(JSON.stringify(docker.body)).toMatch(/docker isn't a provider the hosted router runs/);
    expect((await put({ environments: { checks: { maxAgeDays: 14, schedule: [{ environment: "offline", providers: ["e2b"], everyHours: 12 }] } } })).status).toBe(200);
  });
});

describe("POST /v1/environments/{ref}/check on the hosted router", () => {
  async function checkSetup(o: { gate?: Promise<void> } = {}) {
    const fake = checkedE2b(o);
    const f = await fixture({ secrets: box });
    await account(f, "tight", false);
    const routerKey = await f.db.tx(async (q) => (await createKey(q, f.accountId, "ci", "router")).token);
    const server = createHostedServer({ db: f.db, secrets: box, adapters: () => [fake.adapter], sweepToken: "sweep-token", log: () => undefined });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const check = async (token: string, body: unknown = {}, ref = "offline") => {
      const res = await fetch(`${url}/v1/environments/${ref}/check`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as EnvironmentCheckReport & { error?: string; kind?: string } };
    };
    const mayCheck = async (on: boolean, expectedVersion: number) => expect((await f.call("PUT", "/v1/config", { body: { config: { environments: { mcp: { mayCheck: on } } }, expectedVersion } })).status).toBe(200);
    return { f, fake, url, routerKey, check, mayCheck };
  }

  it("an admin key runs it, recorded in the account's ledger; a router key only once the account sets environments.mcp.mayCheck", async () => {
    const s = await checkSetup();
    const refused = await s.check(s.routerKey);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ kind: "auth", error: expect.stringMatching(/environments\.mcp\.mayCheck/) });
    expect(s.fake.created).toEqual([]);

    const byAdmin = await s.check(s.f.admin, { providers: ["e2b"] });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body).toMatchObject({ name: "offline", version: "1", failed: 0, providers: [{ provider: "e2b", status: "checked", network: { mode: "none", enforcement: "provider" } }] });
    expect(s.fake.killed).toEqual(s.fake.created);
    const recorded = await fetch(`${s.url}/v1/environments/checks?provider=e2b`, { headers: { authorization: `Bearer ${s.routerKey}` } }).then((r) => r.json() as Promise<{ facet: string; result: string }[]>);
    expect(recorded.map((r) => `${r.facet}/${r.result}`).sort()).toEqual(["network/pass", "start/pass"]);

    await s.mayCheck(true, 0);
    const byRouterKey = await s.check(s.routerKey, { record: false });
    expect(byRouterKey.status).toBe(200);
    expect(byRouterKey.body.providers.map((p) => p.provider)).toEqual(["e2b"]);
    expect(s.fake.created).toHaveLength(2);
    await s.mayCheck(false, 1);
    expect((await s.check(s.routerKey)).status).toBe(403);
  });

  it("capped: at most 3 providers per call, only the hosted catalog's; a bad body is 400; one live check box per provider", async () => {
    let open!: () => void;
    const s = await checkSetup({ gate: new Promise<void>((r) => (open = r)) });
    const four = await s.check(s.f.admin, { providers: ["e2b", "daytona", "runloop", "freestyle"] });
    expect(four.status).toBe(400);
    expect(four.body.error).toMatch(/^the hosted router checks at most 3 providers per call .*you named 4: e2b, daytona, runloop, freestyle\. Name at most 3 with providers$/);
    const docker = await s.check(s.f.admin, { providers: ["docker"] });
    expect(docker.status).toBe(400);
    expect(docker.body.error).toBe("docker isn't a provider the hosted router runs");
    expect((await s.check(s.f.admin, { providers: "e2b" })).status).toBe(400);
    expect((await s.check(s.f.admin, { record: 1 })).status).toBe(400);
    expect(s.fake.created).toEqual([]);

    // While one check's box is up on e2b, another request's check of e2b is refused that provider.
    const first = s.check(s.f.admin, { providers: ["e2b"] });
    while (s.fake.created.length === 0) await new Promise((r) => setTimeout(r, 10));
    const second = await s.check(s.f.admin, { providers: ["e2b"], record: false });
    expect(second.status).toBe(200);
    expect(second.body.providers).toEqual([expect.objectContaining({ provider: "e2b", status: "skipped", reason: expect.stringMatching(/^a check is already running on e2b \(sandbox sbr_/) })]);
    open();
    expect((await first).body.providers[0]).toMatchObject({ provider: "e2b", status: "checked" });
    expect(s.fake.created).toHaveLength(1);
  });

  it("the MCP tool check_environment has the same cap", async () => {
    const s = await checkSetup();
    await s.mayCheck(true, 0);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${s.routerKey}` } } }));
    const capped = (await client.callTool({ name: "check_environment", arguments: { name: "offline", providers: ["e2b", "daytona", "runloop", "freestyle"] } })) as { isError?: boolean; content: { text: string }[] };
    expect(capped.isError).toBe(true);
    expect(capped.content[0]!.text).toMatch(/at most 3 providers per call/);
    const ok = (await client.callTool({ name: "check_environment", arguments: { name: "offline" } })) as { isError?: boolean; content: { text: string }[] };
    expect(ok.isError).toBeFalsy();
    expect((JSON.parse(ok.content[0]!.text) as EnvironmentCheckReport).providers.map((p) => p.provider)).toEqual(["e2b"]);
    await client.close();
  });
});
