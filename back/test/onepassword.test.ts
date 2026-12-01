// The hosted router's 1Password connection: a service-account token saved per account (sealed
// like a provider key) or sent per request, provider keys and sandbox env as op:// references
// resolved with it, nothing resolved ever stored or shown.
import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { closeAll, fixture, type Fixture } from "./helpers.js";
import { createKey } from "../src/keys.js";
import { LocalSecretBox } from "../src/secrets.js";
import { createHostedServer } from "../src/hosted-router/server.js";
import { defineProvider, type ProviderAdapter } from "../../src/index.js";
import type { ApiError, ConnectionResult, CredentialsView } from "../src/api.js";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
  await closeAll();
});

const box = new LocalSecretBox(randomBytes(32).toString("base64"));
const TOKEN_A = `ops_${"a".repeat(40)}`;
const TOKEN_B = `ops_${"b".repeat(40)}`;
const E2B_KEY = "e2b_from_1password_0123";
const OPENAI = "sk-proj-from-1password-xyz";

/** 1Password as the SDK sees it, per token: what each may read, and every call made. */
function fakeOnePassword() {
  const vaults: Record<string, { title: string; secrets: Record<string, string> }> = {
    [TOKEN_A]: { title: "Sandbox", secrets: { "op://Sandbox/E2B/credential": E2B_KEY, "op://Sandbox/OpenAI/credential": OPENAI } },
    [TOKEN_B]: { title: "Other", secrets: { "op://Other/OpenAI/credential": "sk-proj-account-b-other" } },
  };
  const calls: { token: string; op: string; refs?: string[] }[] = [];
  const load = async () => ({
    DesktopAuth: class {},
    createClient: async ({ auth }: { auth: unknown }) => {
      const token = String(auth);
      const v = vaults[token];
      if (!v) throw Object.assign(new Error("Invalid service account token"), { name: "AuthExpiredError" });
      return {
        secrets: {
          resolveAll: async (refs: string[]) => {
            calls.push({ token, op: "resolveAll", refs });
            return {
              individualResponses: Object.fromEntries(
                refs.map((r) => [r, r in v.secrets ? { content: { secret: v.secrets[r]! } } : { error: { type: "vaultNotFound", message: "no such vault" } }]),
              ),
            };
          },
        },
        environments: { getVariables: async () => ({ variables: [] }) },
        vaults: {
          list: async () => {
            calls.push({ token, op: "vaults.list" });
            return [{ id: "v1", title: v.title }];
          },
        },
        items: { list: async () => [], get: async () => ({ id: "i", title: "i", fields: [], sections: [] }) },
      };
    },
  });
  return { load: load as never, calls };
}

/** A provider in E2B's catalog place, recording the key and env each call got. */
function fakeE2b() {
  let n = 0;
  const calls: { op: string; key: string | undefined; env?: Record<string, string> }[] = [];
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
    async create(spec, ctx) {
      calls.push({ op: "create", key: ctx.env["E2B_API_KEY"], env: spec.env });
      return { providerSandboxId: `box-${++n}` };
    },
    async exec(id, command, o, ctx) {
      calls.push({ op: "exec", key: ctx.env["E2B_API_KEY"], ...(o.env ? { env: o.env } : {}) });
      const out = command.replace(/\$([A-Z_]+)/g, (_, k: string) => o.env?.[k] ?? "");
      return { stdout: out, stderr: "", exitCode: 0 };
    },
    async kill() {},
  });
  return { adapter, calls };
}

async function setup() {
  const f = await fixture({ secrets: box });
  const routerKey = await f.db.tx(async (q) => (await createKey(q, f.accountId, "mcp", "router")).token);
  const op = fakeOnePassword();
  const fake = fakeE2b();
  const server = createHostedServer({ db: f.db, secrets: box, adapters: () => [fake.adapter], log: () => undefined, onePasswordSdk: op.load, version: "test" });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { f, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routerKey, op, fake };
}

async function mcpClient(s: { url: string }, token: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } } }));
  return client;
}

const toolText = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const toolJson = <T>(r: unknown) => JSON.parse(toolText(r)) as T;

async function connect(f: Fixture, token = TOKEN_A, expectedVersion = 0) {
  return f.call<ConnectionResult>("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: token }, expectedVersion } });
}

describe("the 1Password connection (back)", () => {
  it("is sealed, shown only by its last 4 characters, and saved and removed with compare-and-set", async () => {
    const f = await fixture({ secrets: box });
    const before = await f.call<CredentialsView>("GET", "/v1/credentials");
    expect(before.body.onepassword).toMatchObject({ id: "1password", connection: { state: "none", version: 0 } });

    expect((await f.call<ApiError>("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: "not-a-token" }, expectedVersion: 0 } })).status).toBe(400);
    expect((await f.call("PUT", "/v1/onepassword", { body: { values: { OP_SERVICE_ACCOUNT_TOKEN: TOKEN_A, OTHER: "x" }, expectedVersion: 0 } })).status).toBe(400);

    const saved = await connect(f);
    expect(saved.status).toBe(200);
    expect(saved.body.connection).toMatchObject({ state: "active", version: 1, hints: { OP_SERVICE_ACCOUNT_TOKEN: "…aaaa" } });
    const listed = await f.call<CredentialsView>("GET", "/v1/credentials");
    expect(JSON.stringify(listed.body)).not.toContain(TOKEN_A);
    const { rows } = await f.db.query<{ ciphertext: Buffer }>("SELECT ciphertext FROM secret_sources");
    expect(Buffer.from(rows[0]!.ciphertext).toString("utf8")).not.toContain("ops_");

    expect((await connect(f, TOKEN_B, 0)).status).toBe(409);
    expect((await f.call("DELETE", "/v1/onepassword?expectedVersion=1")).status).toBe(200);
    expect((await f.call<CredentialsView>("GET", "/v1/credentials")).body.onepassword.connection).toMatchObject({ state: "removed", version: 2 });
  });

  it("shows a provider key saved as a reference in full: it names where the key is, not the key", async () => {
    const f = await fixture({ secrets: box });
    const saved = await f.call<ConnectionResult>("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "op://Sandbox/E2B/credential" }, expectedVersion: 0 } });
    expect(saved.body.connection).toMatchObject({ state: "active", hints: { E2B_API_KEY: "op://Sandbox/E2B/credential" } });
  });

  it("refuses config that says how to reach 1Password; takes allow", async () => {
    const f = await fixture({ secrets: box });
    expect((await f.call("PUT", "/v1/config", { body: { config: { secrets: { onepassword: { cliPath: "/bin/sh" } } }, expectedVersion: 0 } })).status).toBe(400);
    expect((await f.call("PUT", "/v1/config", { body: { config: { secrets: { onepassword: { allow: ["op://Sandbox/*"], requireAllow: true } } }, expectedVersion: 0 } })).status).toBe(200);
  });
});

describe("the hosted router with 1Password", () => {
  it("routes on a provider key kept in 1Password and puts references into sandboxes, values never stored", async () => {
    const s = await setup();
    await connect(s.f);
    expect((await s.f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "op://Sandbox/E2B/credential" }, expectedVersion: 0 } })).status).toBe(200);

    const client = await mcpClient(s, s.routerKey);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["list_secret_refs", "onepassword_status", "connect_1password", "remove_1password"]));

    const made = toolJson<{ id: string }>(await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 600, env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } } }));
    expect(s.fake.calls[0]).toEqual({ op: "create", key: E2B_KEY, env: { OPENAI_API_KEY: OPENAI } });
    const run = toolJson<{ stdout: string }>(await client.callTool({ name: "run_command", arguments: { id: made.id, command: "echo $T", env: { T: "op://Sandbox/OpenAI/credential" } } }));
    expect(run.stdout).toBe("echo ***");
    await client.close();

    // Neither the ledger nor the dashboard's tables hold a resolved value.
    for (const table of ["router_ledgers", "sandboxes", "provider_credentials", "secret_sources"]) {
      const { rows } = await s.f.db.query(`SELECT * FROM ${table}`);
      const dump = JSON.stringify(rows, (_k, v: unknown) => (v && typeof v === "object" && (v as { type?: string }).type === "Buffer" ? Buffer.from((v as { data: number[] }).data).toString("latin1") : v));
      expect(dump, table).not.toContain(E2B_KEY);
      expect(dump, table).not.toContain(OPENAI);
    }
    // One read per reference: the second request reused the account's cache.
    const reads = s.op.calls.filter((c) => c.op === "resolveAll").flatMap((c) => c.refs);
    expect(reads.filter((r) => r === "op://Sandbox/E2B/credential")).toHaveLength(1);
  });

  it("requireAllow with no allow refuses a caller reference before 1Password is asked", async () => {
    const s = await setup();
    await connect(s.f);
    expect((await s.f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "plain_key_0123456789" }, expectedVersion: 0 } })).status).toBe(200);
    expect((await s.f.call("PUT", "/v1/config", { body: { config: { secrets: { onepassword: { requireAllow: true } } }, expectedVersion: 0 } })).status).toBe(200);
    const client = await mcpClient(s, s.routerKey);
    const r = await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 600, env: { K: "op://Sandbox/OpenAI/credential" } } });
    expect(r.isError).toBe(true);
    expect(toolText(r)).toContain("secrets.onepassword.allow");
    expect(s.op.calls.filter((c) => c.op === "resolveAll")).toHaveLength(0);
    expect(s.fake.calls).toHaveLength(0);
    await client.close();
  });

  it("a reference with no 1Password connection says how to add one; the provider is benched, not the request broken", async () => {
    const s = await setup();
    await s.f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "op://Sandbox/E2B/credential" }, expectedVersion: 0 } });
    const client = await mcpClient(s, s.routerKey);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("list_secret_refs");
    const r = await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 600 } });
    expect(r.isError).toBe(true);
    expect(toolText(r)).toContain("no 1Password connection");
    expect(s.fake.calls).toHaveLength(0);
    await client.close();
  });

  it("uses the X-1Password-Token header for that request only, over a saved token, and never stores it", async () => {
    const s = await setup();
    await connect(s.f, TOKEN_A);
    await s.f.call("PUT", "/v1/credentials/e2b", { body: { values: { E2B_API_KEY: "plain_key_0123456789" }, expectedVersion: 0 } });

    const withB = await mcpClient(s, s.routerKey, { "x-1password-token": TOKEN_B });
    const made = toolJson<{ id: string }>(await withB.callTool({ name: "create_sandbox", arguments: { timeoutSec: 600, env: { K: "op://Other/OpenAI/credential" } } }));
    expect(s.fake.calls.at(-1)!.env).toEqual({ K: "sk-proj-account-b-other" });
    await withB.close();
    expect(s.op.calls.every((c) => c.token === TOKEN_B)).toBe(true);

    const { rows } = await s.f.db.query<{ hints: Record<string, string> }>("SELECT hints FROM secret_sources");
    expect(rows).toEqual([{ hints: { OP_SERVICE_ACCOUNT_TOKEN: "…aaaa" } }]);
    expect(made.id).toMatch(/^sbr_/);

    const bad = await fetch(`${s.url}/v1/providers`, { headers: { authorization: `Bearer ${s.routerKey}`, "x-1password-token": "nope" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("x-1password-token");
  });

  it("connect_1password checks the token with 1Password before saving it", async () => {
    const s = await setup();
    const client = await mcpClient(s, s.f.admin);
    const wrong = await client.callTool({ name: "connect_1password", arguments: { token: `ops_${"z".repeat(40)}`, expectedVersion: 0 } });
    expect(wrong.isError).toBe(true);
    expect(toolText(wrong)).toContain("1Password didn't accept this token");
    const ok = toolJson<{ connection: { state: string; version: number }; vaults: string[] }>(await client.callTool({ name: "connect_1password", arguments: { token: TOKEN_A, expectedVersion: 0 } }));
    expect(ok).toMatchObject({ connection: { state: "active", version: 1 }, vaults: ["Sandbox"] });
    expect(toolJson<{ connection: { version: number } }>(await client.callTool({ name: "onepassword_status", arguments: {} })).connection.version).toBe(1);
    expect(toolJson<{ connection: { state: string } }>(await client.callTool({ name: "remove_1password", arguments: { expectedVersion: 1 } })).connection.state).toBe("removed");
    await client.close();
  });
});
