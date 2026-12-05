// Brokered secrets: the sandbox holds a placeholder, the broker (or the provider) adds the value
// on the way out to the bound host only. Bindings and routing are pure; the broker and the
// router's gateway path run for real against a fake upstream on localhost.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  Broker,
  HttpBrokerClient,
  LocalBrokerClient,
  MemoryLedger,
  NoProviderAvailableError,
  SandboxRouter,
  SandboxRouterError,
  Secrets,
  checkCallerSpec,
  createMcpServer,
  normalizeSecrets,
  planSecrets,
  type ProviderAdapter,
  type SecretResolver,
} from "../src/index.js";
import { autoBrokerEnv } from "../src/core/secrets/bindings.js";
import { scrubStream } from "../src/broker/scrub.js";
import { clock } from "./fake.js";
import { localShellProvider } from "./localshell.js";

const KEY = "sk-proj-REALKEY-0123456789abcdef";
const ADMIN = "admin-token-0123456789";

/** An upstream that answers with what it got, so tests see the headers and the scrubbing. */
interface Upstream {
  url: string;
  seen: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[];
  close(): Promise<void>;
}

async function upstream(): Promise<Upstream> {
  const seen: Upstream["seen"] = [];
  const server: Server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ method: req.method!, path: req.url!, headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json", "x-echo-auth": String(req.headers.authorization ?? "") });
    // Like an API that echoes the key in an error message.
    res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization ?? null, note: `key was ${KEY}` }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function tableResolver(table: Record<string, string>): SecretResolver & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    name: "table",
    asked,
    async resolveAll(refs) {
      asked.push(refs);
      return new Map(refs.map((r) => [r, r in table ? { value: table[r]! } : { error: Object.assign(new Error(`${r} not found`), { kind: "not_found" }) as never }]));
    },
  };
}

describe("bindings", () => {
  it("fills a preset and generates a placeholder", () => {
    const [b] = normalizeSecrets({ OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } });
    expect(b).toMatchObject({
      name: "OPENAI_API_KEY",
      ref: "op://Sandbox/OpenAI/credential",
      hosts: ["api.openai.com"],
      header: "Authorization",
      format: "Bearer {value}",
      baseUrlEnv: "OPENAI_BASE_URL",
      baseUrlPath: "/v1",
    });
    expect(b!.placeholder).toMatch(/^sbr_ph_[A-Za-z0-9_-]{24}$/);
  });

  it("refuses what it can't use, naming the variable", () => {
    const bad = (s: unknown) => () => normalizeSecrets(s as never);
    expect(bad({ X: { preset: "openai" } })).toThrow(/X: give exactly one of ref/);
    expect(bad({ X: { ref: "op://a/b/c", value: "v", preset: "openai" } })).toThrow(/exactly one/);
    expect(bad({ X: { ref: "not-a-ref", preset: "openai" } })).toThrow(/secret reference/);
    expect(bad({ X: { ref: "op://a/b/c" } })).toThrow(/give hosts/);
    expect(bad({ X: { ref: "op://a/b/c", preset: "nope" } })).toThrow(/unknown preset/);
    expect(bad({ X: { ref: "op://a/b/c", hosts: ["https://api.x.com"] } })).toThrow(/isn't a host name/);
    expect(bad({ X: { ref: "op://a/b/c", hosts: ["api.x.com"], format: "Bearer" } })).toThrow(/\{value\}/);
    expect(bad({ X: { ref: "op://a/b/c", hosts: ["api.x.com"], placeholder: "short" } })).toThrow(/12 printable/);
    expect(bad({ "1X": { ref: "op://a/b/c", preset: "openai" } })).toThrow(/variable name/);
    expect(bad({ A: { ref: "op://a/b/c", preset: "openai" }, B: { ref: "op://a/b/d", preset: "openai" } })).toThrow(/both set OPENAI_BASE_URL/);
  });

  it("autoBroker moves only references a preset reads", () => {
    const out = autoBrokerEnv({ OPENAI_API_KEY: "op://S/O/c", OTHER: "op://S/X/c", PLAIN: "x", ANTHROPIC_API_KEY: "literal" }, undefined);
    expect(out.env).toEqual({ OTHER: "op://S/X/c", PLAIN: "x", ANTHROPIC_API_KEY: "literal" });
    expect(out.secrets).toEqual({ OPENAI_API_KEY: { ref: "op://S/O/c", preset: "openai" } });
  });

  it("plans native, brokered and sealed delivery", () => {
    const bindings = normalizeSecrets({ OPENAI_API_KEY: { ref: "op://S/O/c", preset: "openai" } });
    const plain = { info: { id: "p" } } as ProviderAdapter;
    const native = { info: { id: "n", secretInjection: {} } } as ProviderAdapter;
    const locked = { info: { id: "l", egressLock: true } } as ProviderAdapter;
    expect(planSecrets(native, bindings, { broker: false, nativeAllowed: true })).toMatchObject({ level: "native", delivery: { OPENAI_API_KEY: "native" } });
    expect(planSecrets(plain, bindings, { broker: true, nativeAllowed: true })).toMatchObject({ level: "brokered", delivery: { OPENAI_API_KEY: "gateway" } });
    expect(planSecrets(locked, bindings, { broker: true, nativeAllowed: true })).toMatchObject({ level: "brokered" });
    expect(planSecrets(locked, bindings, { broker: true, nativeAllowed: true, seal: true })).toMatchObject({ level: "sealed" });
    expect(planSecrets(plain, bindings, { broker: false, nativeAllowed: true })).toMatchObject({ reason: expect.stringMatching(/no broker/) });
    const gh = normalizeSecrets({ GITHUB_TOKEN: { ref: "op://S/G/c", preset: "github" } });
    expect(planSecrets(plain, gh, { broker: true, nativeAllowed: true })).toMatchObject({ reason: expect.stringMatching(/no base-URL variable/) });
    expect(planSecrets(native, gh, { broker: false, nativeAllowed: false })).toMatchObject({ reason: expect.any(String) });
  });
});

describe("scrubbing", () => {
  it("swaps a value split across chunks", async () => {
    const chunks = ["aaa sk-pr", "oj-REALKEY-0123", "456789abcdef bbb sk-proj-REALKEY-0123456789abcdef", "!"];
    const out: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      Readable.from(chunks.map((c) => Buffer.from(c)))
        .pipe(scrubStream([{ from: KEY, to: "PH" }]))
        .on("data", (b: Buffer) => out.push(b))
        .on("end", resolve)
        .on("error", reject);
    });
    expect(Buffer.concat(out).toString()).toBe("aaa PH bbb PH!");
  });
});

describe("broker", () => {
  let up: Upstream;
  let broker: Broker;
  let now = Date.UTC(2026, 11, 4);
  const audit: unknown[] = [];

  beforeAll(async () => {
    up = await upstream();
    broker = new Broker({ adminToken: ADMIN, upstream: () => up.url, audit: (e) => audit.push(e), now: () => now });
    await broker.listen();
  });
  afterAll(async () => {
    await broker.close();
    await up.close();
  });

  const secret = { name: "OPENAI_API_KEY", value: KEY, hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_placeholder_1" };

  it("adds the value on the way out and swaps it back on the way in", async () => {
    const client = new HttpBrokerClient({ url: broker.url, token: ADMIN });
    const { token } = await client.grant({ id: "sbx_1", expiresAt: now + 60_000, secrets: [secret] });
    const res = await fetch(`${broker.url}/g/${token}/OPENAI_API_KEY/v1/models?x=1`, { headers: { authorization: "Bearer sbr_ph_placeholder_1", "x-other": "kept" } });
    expect(res.status).toBe(200);
    const last = up.seen.at(-1)!;
    expect(last.path).toBe("/v1/models?x=1");
    expect(last.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(last.headers.host).toBe("api.openai.com");
    expect(last.headers["x-other"]).toBe("kept");
    expect(last.headers["accept-encoding"]).toBe("identity");
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toMatchObject({ auth: "Bearer sbr_ph_placeholder_1", note: "key was sbr_ph_placeholder_1" });
    expect(res.headers.get("x-echo-auth")).toBe("Bearer sbr_ph_placeholder_1");
    // The audit names the request, never the value or the grant token.
    expect(JSON.stringify(audit)).not.toContain(KEY);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(audit).toContainEqual({ type: "request", id: "sbx_1", name: "OPENAI_API_KEY", host: "api.openai.com", method: "GET", path: "/v1/models", status: 200 });
  });

  it("forwards request bodies untouched (a placeholder in a body stays a placeholder)", async () => {
    const { token } = await broker.grant({ id: "sbx_body", expiresAt: now + 60_000, secrets: [secret] });
    await fetch(`${broker.url}/g/${token}/OPENAI_API_KEY/v1/echo`, { method: "POST", body: "send sbr_ph_placeholder_1 back" });
    expect(up.seen.at(-1)!.body).toBe("send sbr_ph_placeholder_1 back");
  });

  it("drops the upstream request when the sandbox hangs up before the answer", async () => {
    // An API that never answers, and says when its caller goes away.
    let arrived!: () => void;
    let gone!: () => void;
    const reached = new Promise<void>((r) => (arrived = r));
    const dropped = new Promise<void>((r) => (gone = r));
    const slow = createServer((req) => {
      req.socket.on("close", gone);
      arrived();
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const b = new Broker({ adminToken: ADMIN, upstream: () => `http://127.0.0.1:${(slow.address() as AddressInfo).port}` });
    await b.listen();
    try {
      const { token } = await b.grant({ id: "sbx_slow", expiresAt: Date.now() + 60_000, secrets: [secret] });
      const ac = new AbortController();
      const call = fetch(`${b.url}/g/${token}/OPENAI_API_KEY/v1/chat`, { signal: ac.signal }).catch(() => undefined);
      await reached;
      ac.abort();
      await call;
      await dropped;
    } finally {
      await b.close();
      slow.closeAllConnections();
      await new Promise((r) => slow.close(r));
    }
  });

  it("refuses unknown grants, unbound names, expired and revoked grants", async () => {
    const { token } = await broker.grant({ id: "sbx_2", expiresAt: now + 60_000, secrets: [secret] });
    const before = up.seen.length;
    expect((await fetch(`${broker.url}/g/sbr_gt_nope/OPENAI_API_KEY/v1/models`)).status).toBe(403);
    expect((await fetch(`${broker.url}/g/${token}/GITHUB_TOKEN/user`)).status).toBe(404);
    expect((await fetch(`${broker.url}/g/${token}`)).status).toBe(404);
    now += 61_000;
    expect((await fetch(`${broker.url}/g/${token}/OPENAI_API_KEY/v1/models`)).status).toBe(403);
    broker.extend("sbx_2", now + 60_000);
    expect((await fetch(`${broker.url}/g/${token}/OPENAI_API_KEY/v1/models`)).status).toBe(200);
    await new HttpBrokerClient({ url: broker.url, token: ADMIN }).revoke("sbx_2");
    expect((await fetch(`${broker.url}/g/${token}/OPENAI_API_KEY/v1/models`)).status).toBe(403);
    expect(up.seen.length).toBe(before + 1);
  });

  it("guards its admin API", async () => {
    expect((await fetch(`${broker.url}/v1/grants`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${broker.url}/v1/grants`, { method: "POST", body: "{}", headers: { authorization: "Bearer wrong-token-0123456789" } })).status).toBe(401);
    const bad = new HttpBrokerClient({ url: broker.url, token: ADMIN });
    await expect(bad.grant({ id: "x", expiresAt: now, secrets: [] })).rejects.toThrow(/non-empty/);
    await expect(bad.grant({ id: "x", expiresAt: now, secrets: [{ ...secret, value: undefined, ref: "op://S/O/c" }] })).rejects.toThrow(/can't resolve references/);
    expect((await fetch(`${broker.url}/healthz`)).status).toBe(200);
  });

  it("resolves references itself, within its allow list", async () => {
    const secrets = new Secrets({ resolver: tableResolver({ "op://Sandbox/OpenAI/credential": KEY }), allow: ["op://Sandbox/*"] });
    const b = new Broker({ adminToken: ADMIN, upstream: () => up.url, secrets });
    await b.listen();
    try {
      const { token } = await b.grant({ id: "r1", expiresAt: Date.now() + 60_000, secrets: [{ ...secret, value: undefined, ref: "op://Sandbox/OpenAI/credential" }] });
      await fetch(`${b.url}/g/${token}/OPENAI_API_KEY/v1/models`);
      expect(up.seen.at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);
      await expect(b.grant({ id: "r2", expiresAt: Date.now() + 60_000, secrets: [{ ...secret, value: undefined, ref: "op://Other/OpenAI/credential" }] })).rejects.toThrow(/isn't allowed/);
      await expect(b.grant({ id: "r3", expiresAt: Date.now() + 60_000, secrets: [{ ...secret, value: undefined, ref: "op://Sandbox/Missing/credential" }] })).rejects.toThrow(/not found/);
    } finally {
      await b.close();
    }
  });
});

describe("router with brokered secrets", () => {
  let up: Upstream;
  let broker: Broker;

  beforeAll(async () => {
    up = await upstream();
    broker = new Broker({ adminToken: ADMIN, upstream: () => up.url });
    await broker.listen();
  });
  afterAll(async () => {
    await broker.close();
    await up.close();
  });

  function setup(opts: { config?: unknown; table?: Record<string, string>; allow?: string[]; providers?: ProviderAdapter[]; withBroker?: boolean } = {}) {
    const c = clock();
    const shell = localShellProvider({ id: "shell", createEnv: true });
    const secrets = new Secrets({ resolver: tableResolver(opts.table ?? { "op://Sandbox/OpenAI/credential": KEY }), ...(opts.allow ? { allow: opts.allow } : {}), now: c.now });
    const router = new SandboxRouter({
      providers: opts.providers ?? [shell],
      config: opts.config ?? {},
      ledger: new MemoryLedger(),
      env: {},
      now: Date.now,
      secrets,
      ...(opts.withBroker === false ? {} : { broker: new LocalBrokerClient(broker) }),
    });
    return { router, shell };
  }

  it("gives the box a placeholder and a gateway URL; requests reach the host with the real key", async () => {
    const { router, shell } = setup();
    const sbx = await router.create({ secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } } });
    try {
      const env = shell.specs.get(sbx.providerSandboxId)!.env;
      expect(env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
      expect(env["OPENAI_BASE_URL"]).toMatch(new RegExp(`^${broker.url}/g/sbr_gt_[A-Za-z0-9_-]+/OPENAI_API_KEY/v1$`));
      expect(JSON.stringify(shell.specs.get(sbx.providerSandboxId))).not.toContain(KEY);
      // What an SDK in the box does: base URL + path, the key it was given as a bearer token.
      const run = await sbx.commands.run(`node -e 'fetch(process.env.OPENAI_BASE_URL + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY }, body: "{}" }).then(r => r.text()).then(t => process.stdout.write(t))'`);
      expect(run.exitCode).toBe(0);
      expect(run.stdout).not.toContain(KEY);
      expect(JSON.parse(run.stdout)).toMatchObject({ path: "/v1/chat/completions", auth: `Bearer ${env["OPENAI_API_KEY"]}` });
      expect(up.seen.at(-1)!.headers.authorization).toBe(`Bearer ${KEY}`);
      const info = await sbx.info();
      expect(info!.metadata).toMatchObject({ "sandboxrouting.secrets": "OPENAI_API_KEY", "sandboxrouting.secretProtection": "brokered", "sandboxrouting.broker": "1" });
      expect(broker.size).toBeGreaterThan(0);
    } finally {
      await sbx.kill();
    }
    const run = await fetch(`${shell.specs.get(sbx.providerSandboxId)!.env["OPENAI_BASE_URL"]}/models`);
    expect(run.status).toBe(403); // revoked at kill
  }, 30_000);

  it("mixes brokered and injected keys in one sandbox", async () => {
    const { router, shell } = setup({ table: { "op://Sandbox/OpenAI/credential": KEY, "op://Sandbox/Other/credential": "other-value-123456" } });
    const sbx = await router.create({
      env: { OTHER_KEY: "op://Sandbox/Other/credential", PLAIN: "x" },
      secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } },
    });
    try {
      const env = shell.specs.get(sbx.providerSandboxId)!.env;
      expect(env).toMatchObject({ OTHER_KEY: "other-value-123456", PLAIN: "x" });
      expect(env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    } finally {
      await sbx.kill();
    }
  });

  it("extends the grant with the sandbox's deadline", async () => {
    const { router, shell } = setup();
    const sbx = await router.create({ timeoutSec: 60, secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } });
    try {
      const before = Date.now();
      await sbx.setTimeout(3600);
      const url = shell.specs.get(sbx.providerSandboxId)!.env["OPENAI_BASE_URL"]!;
      const g = (broker as unknown as { grants: Map<string, { expiresAt: number }> }).grants.get(sbx.id)!;
      expect(g.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
      expect((await fetch(`${url}/models`)).status).toBe(200);
    } finally {
      await sbx.kill();
    }
  });

  it("checks references against the allow list before anything is made", async () => {
    const { router, shell } = setup({ allow: ["op://Sandbox/*"] });
    await expect(router.create({ secrets: { OPENAI_API_KEY: { ref: "op://Prod/OpenAI/credential", preset: "openai" } } })).rejects.toThrow(/isn't allowed/);
    expect(shell.created).toEqual([]);
  });

  it("skips providers that can't reach the asked protection, with a reason", async () => {
    const { router } = setup();
    const p = await router.plan({ secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } }, minSecretProtection: "sealed" });
    expect(p.ordered).toEqual([]);
    expect(p.skipped).toContainEqual({ provider: "shell", reason: "secret protection brokered is weaker than sealed (it can't lock egress to the broker)" });
    const err = await router.create({ secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } }, minSecretProtection: "native" }).catch((e) => e);
    expect(err).toBeInstanceOf(NoProviderAvailableError);
  });

  it("without a broker, only providers that inject natively take brokered secrets", async () => {
    const plain = localShellProvider({ id: "plain" });
    const native = localShellProvider({ id: "native", info: { secretInjection: { source: "test" } } });
    const { router } = setup({ providers: [plain, native], withBroker: false });
    const sbx = await router.create({ secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } } });
    try {
      expect(sbx.provider).toBe("native");
      expect(sbx.route[0]).toMatchObject({ provider: "plain", outcome: "skipped", detail: expect.stringMatching(/no broker is configured/) });
      const spec = native.specs.get(sbx.providerSandboxId)!;
      expect(spec.nativeSecrets).toEqual([
        { name: "OPENAI_API_KEY", value: KEY, hosts: ["api.openai.com"], header: "Authorization", headerValue: `Bearer ${KEY}`, placeholder: spec.env["OPENAI_API_KEY"] },
      ]);
      expect(spec.env["OPENAI_BASE_URL"]).toBeUndefined();
      expect(spec.secretBindings).toBeUndefined();
      expect((await sbx.info())!.metadata["sandboxrouting.secretProtection"]).toBe("native");
    } finally {
      await sbx.kill();
    }
  });

  it("refuses a key in both env and secrets, and references in env under brokerOnly", async () => {
    const { router } = setup();
    await expect(router.create({ env: { OPENAI_API_KEY: "x" }, secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } })).rejects.toThrow(/both env and secrets/);
    await expect(router.create({ env: { OPENAI_BASE_URL: "x" }, secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } })).rejects.toThrow(/env also sets/);
    const strict = setup({ config: { secrets: { onepassword: { brokerOnly: true } } } }).router;
    await expect(strict.create({ env: { X: "op://Sandbox/OpenAI/credential" } })).rejects.toThrow(/brokerOnly/);
    await expect(router.create({ secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } }, minSecretProtection: "best" as never })).rejects.toThrow(/minSecretProtection/);
  });

  it("autoBroker turns a preset's key reference in env into a brokered secret", async () => {
    const { router, shell } = setup({ config: { secrets: { onepassword: { autoBroker: true } } } });
    const sbx = await router.create({ env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } });
    try {
      const env = shell.specs.get(sbx.providerSandboxId)!.env;
      expect(env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
      expect(env["OPENAI_BASE_URL"]).toContain("/g/");
    } finally {
      await sbx.kill();
    }
  });

  it("a config broker URL without its token says so", async () => {
    const r = new SandboxRouter({ providers: [localShellProvider({ id: "s" })], config: { secrets: { broker: { url: "https://broker.example.com" } } }, ledger: new MemoryLedger(), env: {} });
    const p = await r.plan({ secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } });
    expect(p.skipped[0]!.reason).toMatch(/SBR_BROKER_TOKEN/);
  });

  it("MCP creates with brokered secrets, references only", async () => {
    const { router, shell } = setup();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(router).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const text = (res: unknown) => (res as { content: { text: string }[] }).content[0]!.text;
    const created = JSON.parse(
      text(await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 60, secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } } } })),
    );
    expect(shell.specs.get(shell.created.at(-1)!)!.env["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    const refused = await client.callTool({ name: "create_sandbox", arguments: { secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } } });
    expect(refused.isError).toBe(true);
    await client.callTool({ name: "kill_sandbox", arguments: { id: created.id } });
    await client.close();
  });

  it("REST and MCP callers give references, never values", () => {
    expect(() => checkCallerSpec({ secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } })).toThrow(SandboxRouterError);
    expect(() => checkCallerSpec({ secrets: { OPENAI_API_KEY: { ref: "op://S/O/c", preset: "openai" } } })).not.toThrow();
  });
});
