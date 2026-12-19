// Reconnecting on the hosted router to a box whose provider takes no variables at create: every
// request builds its own router, so the gateway base URLs (which carry the grant's token) that the
// creating request held in memory are gone by the next one. The grant was made readable: its token
// is sealed beside its hash (migration 0011), and the next request's router reads it back by the
// sandbox's id within the account (grantToken), audited, to rebuild them. Refused for a revoked or
// expired grant, another account's, or one not made readable; the table still holds no value.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { closeAll, fixture } from "./helpers.js";
import { createKey } from "../src/keys.js";
import { LocalSecretBox } from "../src/secrets.js";
import { createHostedServer } from "../src/hosted-router/server.js";
import { grantToken, hashGrantToken, insertGrant, revokeGrant } from "../src/hosted-router/grants.js";
import { HostedBrokerClient, type GrantCredentialAudit } from "../src/hosted-router/broker.js";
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
const OPENAI = "sk-proj-from-1password-xyz";
const OPENAI_REF = "op://Sandbox/OpenAI/credential";

function fakeOnePassword() {
  const load = async () => ({
    DesktopAuth: class {},
    createClient: async ({ auth }: { auth: unknown }) => {
      if (String(auth) !== TOKEN_A) throw Object.assign(new Error("Invalid service account token"), { name: "AuthExpiredError" });
      return {
        secrets: { resolveAll: async (refs: string[]) => ({ individualResponses: Object.fromEntries(refs.map((r) => [r, r === OPENAI_REF ? { content: { secret: OPENAI } } : { error: { type: "vaultNotFound", message: "no" } }])) }) },
        environments: { getVariables: async () => ({ variables: [] }) },
        vaults: { list: async () => [{ id: "v1", title: "Sandbox" }] },
        items: { list: async () => [], get: async () => ({ id: "i", title: "i", fields: [], sections: [] }) },
      };
    },
  });
  return load as never;
}

/** A catalog provider that takes no variables at create: the router sends them with every command. */
function perExecProvider() {
  let n = 0;
  const runs: Record<string, string>[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id: "e2b",
      name: "E2B",
      homepage: "https://example.test",
      env: ["E2B_API_KEY"],
      capabilities: [],
      envAtCreate: false,
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create() {
      return { providerSandboxId: `box-${++n}` };
    },
    async exec(_id, command, o) {
      if (command === "probe") runs.push({ ...(o.env ?? {}) });
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill() {},
  });
  return { adapter, runs };
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup() {
  const f = await fixture({ secrets: box });
  const { token: routerKey, key } = await f.db.tx((q) => createKey(q, f.accountId, "mcp", "router"));
  expect((await f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "e2b_key" }, expectedVersion: 0 } })).status).toBe(200);
  expect((await f.call("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: TOKEN_A }, expectedVersion: 0 } })).status).toBe(200);
  const provider = perExecProvider();
  const brokerUrl = "https://broker.example.test";
  const routerUrl = await listen(createHostedServer({ db: f.db, secrets: box, adapters: () => [provider.adapter], onePasswordSdk: fakeOnePassword(), brokerUrl, sweepToken: "sweep-token", log: () => undefined, version: "test" }));
  const rest = async <T = unknown>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${routerUrl}${path}`, { method, headers: { authorization: `Bearer ${routerKey}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  return { f, keyId: key.id, brokerUrl, provider, rest };
}

describe("a box that takes its variables per command, on the hosted router", () => {
  it("a later request's commands get the gateway base URL with the grant's token, read back from the sealed row", async () => {
    const s = await setup();
    const made = await s.rest<{ id: string }>("POST", "/v1/sandboxes", { timeoutSec: 600, secrets: { OPENAI_API_KEY: { ref: OPENAI_REF } } });
    expect(made.status).toBe(201);

    // Each request is a new router: this one has nothing of the create's in memory.
    expect((await s.rest("POST", `/v1/sandboxes/${made.body.id}/exec`, { command: "probe" })).status).toBe(200);
    const env = s.provider.runs.at(-1)!;
    expect(env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    expect(env["OPENAI_BASE_URL"]).toMatch(new RegExp(`^${s.brokerUrl}/g/sbr_gt_[A-Za-z0-9_-]+/OPENAI_API_KEY/v1$`));
    const token = /\/g\/([^/]+)\//.exec(env["OPENAI_BASE_URL"]!)![1]!;

    // The row: the token's hash, and the token sealed (not readable as it is); still no value.
    const { rows } = await s.f.db.query<{ token_hash: string; token_ciphertext: Uint8Array | null; token_kek_id: string | null }>("SELECT token_hash, token_ciphertext, token_kek_id FROM broker_grants");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(hashGrantToken(token));
    expect(rows[0]!.token_ciphertext).not.toBeNull();
    expect(Buffer.from(rows[0]!.token_ciphertext!).toString("latin1")).not.toContain(token);
    const dump = JSON.stringify((await s.f.db.query("SELECT * FROM broker_grants")).rows);
    expect(dump).not.toContain(OPENAI);
    expect(dump).not.toContain(token);
    // The ledger keeps where the token goes, never the token.
    const ledger = JSON.stringify((await s.f.db.query("SELECT data FROM router_ledgers")).rows);
    expect(ledger).not.toContain(token);
    expect(ledger).toContain(`${s.brokerUrl}/g/{grant}/OPENAI_API_KEY/v1`);

    // Killed: revoked, so a later reconnect has no token to read.
    expect((await s.rest("DELETE", `/v1/sandboxes/${made.body.id}`)).status).toBe(200);
    expect(await grantToken(s.f.db, box, s.f.accountId, made.body.id)).toEqual({ refused: `no grant ${made.body.id}: revoked, or never made` });
  });

  it("revoked while the box lives: GET /v1/sandboxes/{id} carries warnings, as sbr serve answers it; commands still run", async () => {
    const s = await setup();
    const made = await s.rest<{ id: string }>("POST", "/v1/sandboxes", { timeoutSec: 600, secrets: { OPENAI_API_KEY: { ref: OPENAI_REF } } });
    expect(made.status).toBe(201);
    const fine = await s.rest<Record<string, unknown>>("GET", `/v1/sandboxes/${made.body.id}`);
    expect(fine.status).toBe(200);
    expect(fine.body).not.toHaveProperty("warnings");

    expect(await s.f.db.tx((q) => revokeGrant(q, s.f.accountId, made.body.id))).toBe(true);
    const one = await s.rest<{ warnings?: string[] }>("GET", `/v1/sandboxes/${made.body.id}`);
    expect(one.status).toBe(200);
    expect(one.body.warnings).toEqual([`commands run without the variables that carry its broker grant (OPENAI_BASE_URL): no grant ${made.body.id}: revoked, or never made`]);
    expect((await s.rest("POST", `/v1/sandboxes/${made.body.id}/exec`, { command: "probe" })).status).toBe(200);
    expect(s.provider.runs.at(-1)!["OPENAI_BASE_URL"]).toBeUndefined();
    // The list never carries it.
    const list = await s.rest<Record<string, unknown>[]>("GET", "/v1/sandboxes");
    expect(list.body.every((b) => !("warnings" in b))).toBe(true);
  });

  it("grantToken: within the account only, refused when expired or not readable; HostedBrokerClient audits each read", async () => {
    const s = await setup();
    const principal = { accountId: s.f.accountId, via: "key" as const, credentialId: s.keyId, scope: "router" as const };
    const audit: GrantCredentialAudit[] = [];
    const client = new HostedBrokerClient({ db: s.f.db, accountId: s.f.accountId, url: s.brokerUrl, principal, box, savedSecrets: async () => ({ configured: true, checkRef: () => undefined, resolve: async (refs: string[]) => new Map(refs.map((r) => [r, { value: OPENAI }])) }) as never, audit: (e) => audit.push(e) });
    const secrets = [{ name: "OPENAI_API_KEY", ref: OPENAI_REF, hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_0123456789ab" }];
    const { token } = await client.grant({ id: "sbr_read", expiresAt: Date.now() + 60_000, secrets, readable: true });
    await client.grant({ id: "sbr_plain", expiresAt: Date.now() + 60_000, secrets });

    expect(await client.credential("sbr_read")).toEqual({ token });
    expect(audit).toEqual([{ type: "credential", account: s.f.accountId, grant: "sbr_read" }]);
    await expect(client.credential("sbr_plain")).rejects.toThrow(/wasn't made readable/);
    // Another account's router sees no such grant.
    const other = await fixture({ secrets: box });
    expect(await grantToken(s.f.db, box, other.accountId, "sbr_read")).toEqual({ refused: "no grant sbr_read: revoked, or never made" });
    // A row whose sealed token was moved onto another grant doesn't open (its AAD names the grant).
    const sealed = await s.f.db.query<{ c: Uint8Array; w: Uint8Array; k: string }>("SELECT token_ciphertext AS c, token_wrapped_key AS w, token_kek_id AS k FROM broker_grants WHERE id = 'sbr_read'");
    const row = sealed.rows[0]!;
    await s.f.db.tx((q) => insertGrant(q, { accountId: s.f.accountId, id: "sbr_moved", tokenHash: hashGrantToken("another-token"), expiresAt: Date.now() + 60_000, principal, secrets, sealedToken: { ciphertext: Buffer.from(row.c), wrapped: Buffer.from(row.w), kekId: row.k } }));
    await expect(grantToken(s.f.db, box, s.f.accountId, "sbr_moved")).rejects.toThrow();

    await s.f.db.query("UPDATE broker_grants SET expires_at = now() - interval '1 second' WHERE id = 'sbr_read'");
    await expect(client.credential("sbr_read")).rejects.toThrow(/has expired/);
    expect(audit.filter((e) => e.type === "refused").map((e) => (e as { reason: string }).reason)).toEqual(["grant sbr_plain wasn't made readable", "grant sbr_read has expired"]);
    expect(JSON.stringify(audit)).not.toContain(token);
  });
});
