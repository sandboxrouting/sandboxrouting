// The hosted broker end to end: the hosted router grants a sandbox its brokered secrets in the
// database, the broker service reads the grant when the sandbox calls the API through it, adds the
// key read with the account's saved 1Password connection and scrubs it from the answer. Every
// thing a grant stands on is re-checked on each request, and the sweep revokes what a crash left.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { closeAll, fixture } from "./helpers.js";
import { createKey, revokeKey } from "../src/keys.js";
import { LocalSecretBox } from "../src/secrets.js";
import { createHostedServer } from "../src/hosted-router/server.js";
import { createBrokerServer, type BrokerAuditEvent } from "../src/hosted-broker/server.js";
import { extendGrant, hashGrantToken, insertGrant, liveGrant } from "../src/hosted-router/grants.js";
import { HOSTED_NO_PROXY, HostedBrokerClient } from "../src/hosted-router/broker.js";
import { defineProvider, type ProviderAdapter } from "../../src/index.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await closeAll();
});

const box = new LocalSecretBox(randomBytes(32).toString("base64"));
const TOKEN_A = `ops_${"a".repeat(40)}`;
const TOKEN_B = `ops_${"b".repeat(40)}`;
const OPENAI = "sk-proj-from-1password-xyz";
const OPENAI_REF = "op://Sandbox/OpenAI/credential";

/** 1Password as the SDK sees it: what each token may read. */
function fakeOnePassword() {
  const vaults: Record<string, Record<string, string>> = {
    [TOKEN_A]: { [OPENAI_REF]: OPENAI },
    [TOKEN_B]: { "op://Other/OpenAI/credential": "sk-proj-other" },
  };
  const load = async () => ({
    DesktopAuth: class {},
    createClient: async ({ auth }: { auth: unknown }) => {
      const v = vaults[String(auth)];
      if (!v) throw Object.assign(new Error("Invalid service account token"), { name: "AuthExpiredError" });
      return {
        secrets: {
          resolveAll: async (refs: string[]) => ({
            individualResponses: Object.fromEntries(refs.map((r) => [r, r in v ? { content: { secret: v[r]! } } : { error: { type: "vaultNotFound", message: "no such vault" } }])),
          }),
        },
        environments: { getVariables: async () => ({ variables: [] }) },
        vaults: { list: async () => [{ id: "v1", title: "Sandbox" }] },
        items: { list: async () => [], get: async () => ({ id: "i", title: "i", fields: [], sections: [] }) },
      };
    },
  });
  return load as never;
}

/** A provider in E2B's catalog place that injects nothing itself, so brokered keys take the gateway. */
function fakeProvider() {
  let n = 0;
  const created: Record<string, string>[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id: "e2b",
      name: "E2B",
      homepage: "https://example.test",
      env: ["E2B_API_KEY"],
      capabilities: [],
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create(spec) {
      created.push({ ...spec.env });
      return { providerSandboxId: `box-${++n}` };
    },
    async exec() {
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill() {},
  });
  return { adapter, created };
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The API a sandbox calls (api.openai.com's place): records what reached it and echoes the key back. */
async function fakeApi() {
  const seen: { path: string; headers: IncomingHttpHeaders }[] = [];
  const url = await listen(
    createServer((req, res) => {
      seen.push({ path: req.url ?? "", headers: req.headers });
      const body = JSON.stringify({ echo: req.headers.authorization ?? null });
      res.writeHead(200, { "content-type": "application/json", "x-echo": String(req.headers.authorization ?? "") }).end(body);
    }),
  );
  return { url, seen };
}

async function setup(o: { saveConnection?: boolean; guard?: boolean } = {}) {
  const f = await fixture({ secrets: box });
  const { token: routerKey, key } = await f.db.tx((q) => createKey(q, f.accountId, "mcp", "router"));
  expect((await f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "e2b_key" }, expectedVersion: 0 } })).status).toBe(200);
  if (o.saveConnection !== false) {
    expect((await f.call("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: TOKEN_A }, expectedVersion: 0 } })).status).toBe(200);
  }
  const load = fakeOnePassword();
  const api = await fakeApi();
  const audit: BrokerAuditEvent[] = [];
  const brokerUrl = await listen(
    createBrokerServer({ db: f.db, secrets: box, onePasswordSdk: load, upstream: () => api.url, ...(o.guard ? {} : { lookup: false as const }), audit: (e) => audit.push(e), log: () => undefined }),
  );
  const provider = fakeProvider();
  const routerUrl = await listen(createHostedServer({ db: f.db, secrets: box, adapters: () => [provider.adapter], onePasswordSdk: load, brokerUrl, sweepToken: "sweep-token", log: () => undefined, version: "test" }));
  const rest = async <T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${routerUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${routerKey}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  return { f, routerKey, keyId: key.id, routerUrl, brokerUrl, api, audit, provider, rest };
}

type S = Awaited<ReturnType<typeof setup>>;

/** Creates a sandbox with OPENAI_API_KEY brokered; returns its id and the env the box got. */
async function createBrokered(s: S, secrets: Record<string, unknown> = { OPENAI_API_KEY: { ref: OPENAI_REF } }, headers: Record<string, string> = {}) {
  const made = await s.rest<{ id: string; error?: string }>("POST", "/v1/sandboxes", { timeoutSec: 600, secrets }, headers);
  return { status: made.status, id: made.body.id, error: made.body.error, env: s.provider.created.at(-1) };
}

/** What the sandbox's SDK does: calls its base URL with the placeholder as the key. */
async function callApi(env: Record<string, string>, path = "/models") {
  const res = await fetch(`${env["OPENAI_BASE_URL"]}${path}`, { headers: { authorization: `Bearer ${env["OPENAI_API_KEY"]}` } });
  return { status: res.status, headers: res.headers, body: (await res.json()) as { echo?: string; error?: string } };
}

describe("a brokered key on the hosted router", () => {
  it("reaches the API through the hosted broker, and never the box, the answer or the database", async () => {
    const s = await setup();
    const made = await createBrokered(s);
    expect(made.status).toBe(201);
    const env = made.env!;
    expect(env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    expect(env["OPENAI_BASE_URL"]).toMatch(new RegExp(`^${s.brokerUrl}/g/sbr_gt_[A-Za-z0-9_-]+/OPENAI_API_KEY/v1$`));
    expect(JSON.stringify(env)).not.toContain(OPENAI);

    const got = await callApi(env);
    expect(got.status).toBe(200);
    // The API got the real key; the box gets the placeholder back, in the body and the headers.
    expect(s.api.seen[0]).toMatchObject({ path: "/v1/models", headers: { authorization: `Bearer ${OPENAI}` } });
    expect(got.body.echo).toBe(`Bearer ${env["OPENAI_API_KEY"]}`);
    expect(got.headers.get("x-echo")).toBe(`Bearer ${env["OPENAI_API_KEY"]}`);
    expect(s.audit).toContainEqual(expect.objectContaining({ type: "request", account: s.f.accountId, grant: made.id, name: "OPENAI_API_KEY", path: "/v1/models", status: 200 }));

    // The table keeps the reference and the token's hash: no value, no token.
    const token = /\/g\/([^/]+)\//.exec(env["OPENAI_BASE_URL"]!)![1]!;
    const { rows } = await s.f.db.query("SELECT * FROM broker_grants");
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(rows);
    expect(dump).toContain(OPENAI_REF);
    expect(dump).not.toContain(OPENAI);
    expect(dump).not.toContain(token);
    expect(JSON.stringify(s.audit)).not.toContain(token);

    // Killing the sandbox revokes its grant at once.
    expect((await s.rest("DELETE", `/v1/sandboxes/${made.id}`)).status).toBe(200);
    expect((await callApi(env)).status).toBe(403);
    expect((await s.f.db.query("SELECT state FROM broker_grants")).rows).toEqual([{ state: "revoked" }]);
  });

  it("stops working when the key that made it is revoked, the account is disabled, the reference leaves the allow list or the connection goes", async () => {
    const s = await setup();
    const env = (await createBrokered(s)).env!;
    expect((await callApi(env)).status).toBe(200);

    // Narrowing the account's allow list applies to the next request.
    expect((await s.f.call("PUT", "/v1/config", { body: { config: { secrets: { onepassword: { allow: ["op://Elsewhere/*"] } } }, expectedVersion: 0 } })).status).toBe(200);
    expect((await callApi(env)).status).toBe(403);
    expect((await s.f.call("PUT", "/v1/config", { body: { config: {}, expectedVersion: 1 } })).status).toBe(200);
    expect((await callApi(env)).status).toBe(200);

    // A connection replaced by one that can't read the reference: 424, and nothing forwarded.
    const before = s.api.seen.length;
    expect((await s.f.call("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: TOKEN_B }, expectedVersion: 1 } })).status).toBe(200);
    expect((await callApi(env)).status).toBe(424);
    expect(s.api.seen.length).toBe(before);
    expect((await s.f.call("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: TOKEN_A }, expectedVersion: 2 } })).status).toBe(200);
    expect((await callApi(env)).status).toBe(200);

    await s.f.db.tx((q) => revokeKey(q, s.f.accountId, s.keyId));
    const revoked = await callApi(env);
    expect(revoked.status).toBe(403);
    expect(revoked.body.error).toContain("revoked");

    await s.f.db.query("UPDATE accounts SET status = 'disabled', disabled_at = now() WHERE id = $1", [s.f.accountId]);
    expect((await callApi(env)).status).toBe(403);
  });

  it("expires by the database's clock, and an extended grant works again", async () => {
    const s = await setup();
    const made = await createBrokered(s);
    await s.f.db.query("UPDATE broker_grants SET expires_at = now() - interval '1 second'");
    expect((await callApi(made.env!)).status).toBe(403);
    expect(await extendGrant(s.f.db, s.f.accountId, made.id, Date.now() + 60_000)).toBe(true);
    expect((await callApi(made.env!)).status).toBe(200);
  });

  it("is checked against the account's saved connection when it is made: a header token isn't kept, so it can't carry one", async () => {
    const s = await setup({ saveConnection: false });
    const made = await createBrokered(s, undefined, { "x-1password-token": TOKEN_A });
    expect(made.status).toBe(400);
    expect(made.error).toContain("saved on the account");
    expect(s.provider.created).toHaveLength(0);
    expect((await s.f.db.query("SELECT 1 FROM broker_grants")).rows).toHaveLength(0);
  });

  it("refuses a reference the saved connection can't read before any box is made", async () => {
    const s = await setup();
    const made = await createBrokered(s, { OPENAI_API_KEY: { ref: "op://Other/OpenAI/credential" } });
    expect(made.status).toBe(400);
    expect(made.error).toContain("saved connection");
    expect(s.provider.created).toHaveLength(0);
    expect((await s.f.db.query("SELECT 1 FROM broker_grants")).rows).toHaveLength(0);
  });

  it("never connects to an internal address a binding names", async () => {
    const s = await setup({ guard: true });
    const made = await createBrokered(s, { INTERNAL_TOKEN: { ref: OPENAI_REF, hosts: ["169.254.169.254"], baseUrlEnv: "INTERNAL_URL" } });
    expect(made.status).toBe(201);
    const res = await fetch(`${made.env!["INTERNAL_URL"]}/computeMetadata/v1/`);
    expect(res.status).toBe(403);
    expect(s.api.seen).toHaveLength(0);
  });
});

describe("grants in the database", () => {
  it("can't hold a value: the table refuses one", async () => {
    const s = await setup();
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    const secret = { name: "X", hosts: ["api.example.com"], header: "Authorization", format: "{value}", placeholder: "sbr_ph_0123456789" };
    await expect(
      s.f.db.tx((q) => insertGrant(q, { accountId: s.f.accountId, id: "sbr_x", tokenHash: hashGrantToken("t"), expiresAt: Date.now() + 60_000, principal, secrets: [{ ...secret, ref: OPENAI_REF, value: OPENAI } as never] })),
    ).rejects.toThrow(/check/i);
    await expect(s.f.db.tx((q) => insertGrant(q, { accountId: s.f.accountId, id: "sbr_x", tokenHash: hashGrantToken("t"), expiresAt: Date.now() + 60_000, principal, secrets: [secret as never] }))).rejects.toThrow(/check/i);
  });

  it("a network policy rides beside the references (migration 0008): no secrets only with one, and never a value", async () => {
    const s = await setup();
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    const network = { mode: "limited" as const, allow: ["pypi.org"], deny: ["169.254.169.254"], dns: true };
    const grant = (id: string, o: { secrets?: never[]; network?: typeof network | Record<string, unknown> }) =>
      s.f.db.tx((q) => insertGrant(q, { accountId: s.f.accountId, id, tokenHash: hashGrantToken(id), expiresAt: Date.now() + 60_000, principal, secrets: o.secrets ?? [], ...(o.network ? { network: o.network as typeof network } : {}) }));
    expect(await grant("sbr_net", { network })).toBe(true);
    expect((await liveGrant(s.f.db, hashGrantToken("sbr_net")))!.network).toEqual(network);
    await expect(grant("sbr_empty", {})).rejects.toThrow(/check/i);
    await expect(grant("sbr_badmode", { network: { mode: "wide" } })).rejects.toThrow(/check/i);
    await expect(grant("sbr_val", { network, secrets: [{ name: "X", ref: OPENAI_REF, value: OPENAI, hosts: ["a.example"], header: "Authorization", format: "{value}", placeholder: "sbr_ph_0123456789" } as never] })).rejects.toThrow(/check/i);
    // A gateway grant reads back with no network.
    const made = await createBrokered(s);
    const row = await s.f.db.query<{ network: unknown }>("SELECT network FROM broker_grants WHERE id = $1", [made.id]);
    expect(row.rows[0]!.network).toBeNull();
  });

  it("the hosted broker is no forward proxy: it says why, and refuses a grant that asks for one", async () => {
    const s = await setup();
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    const client = new HostedBrokerClient({ db: s.f.db, accountId: s.f.accountId, url: "https://broker.example", principal, savedSecrets: async () => ({ configured: true }) as never });
    expect(client.proxy).toEqual({ unavailable: HOSTED_NO_PROXY });
    expect(HOSTED_NO_PROXY).toMatch(/Cloud Run.*neither CONNECT nor raw TCP/);
    await expect(client.grant({ id: "sbr_p", expiresAt: Date.now() + 60_000, secrets: [], network: { mode: "none", allow: [], deny: [], dns: false }, proxy: true })).rejects.toThrow(HOSTED_NO_PROXY);
  });

  it("a revoked grant is never made active again", async () => {
    const s = await setup();
    const made = await createBrokered(s);
    expect((await s.rest("DELETE", `/v1/sandboxes/${made.id}`)).status).toBe(200);
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    const again = await s.f.db.tx((q) =>
      insertGrant(q, { accountId: s.f.accountId, id: made.id, tokenHash: hashGrantToken("again"), expiresAt: Date.now() + 60_000, principal, secrets: [{ name: "OPENAI_API_KEY", ref: OPENAI_REF, hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_0123456789" }] }),
    );
    expect(again).toBe(false);
    expect(await liveGrant(s.f.db, hashGrantToken("again"))).toBeUndefined();
  });

  it("the sweep revokes grants whose sandbox ended without a revoke, keeps live ones, and forgets old ones", async () => {
    const s = await setup();
    const live = await createBrokered(s);
    // A grant left by a create that died after granting: its sandbox never reached the ledger as live.
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    await s.f.db.tx((q) =>
      insertGrant(q, { accountId: s.f.accountId, id: "sbr_orphan", tokenHash: hashGrantToken("orphan"), expiresAt: Date.now() + 600_000, principal, secrets: [{ name: "OPENAI_API_KEY", ref: OPENAI_REF, hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_0123456789" }] }),
    );
    // And one revoked long ago.
    await s.f.db.tx((q) =>
      insertGrant(q, { accountId: s.f.accountId, id: "sbr_old", tokenHash: hashGrantToken("old"), expiresAt: Date.now() + 600_000, principal, secrets: [{ name: "OPENAI_API_KEY", ref: OPENAI_REF, hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_0123456789" }] }),
    );
    await s.f.db.query("UPDATE broker_grants SET state = 'revoked', revoked_at = now() - interval '8 days' WHERE id = 'sbr_old'");

    const res = await fetch(`${s.routerUrl}/internal/sweep`, { method: "POST", headers: { authorization: "Bearer sweep-token" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { grants: unknown }).grants).toEqual({ revoked: 1, forgotten: 1 });
    const { rows } = await s.f.db.query<{ id: string; state: string }>("SELECT id, state FROM broker_grants");
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      { id: live.id, state: "active" },
      { id: "sbr_orphan", state: "revoked" },
    ]));
    expect((await callApi(live.env!)).status).toBe(200);
  });
});
