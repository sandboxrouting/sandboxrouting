// Reconnecting to a box whose provider takes no variables at create (`envAtCreate: false`): the
// variables that carry its broker grant (the proxy URL with its password, the gateway base URLs)
// were in the creating process's memory only. The record keeps them with the token written as
// `{grant}`, never the token; another process reads the credential from the broker's admin API
// (`GET /v1/grants/:id/credential`, a grant made `readable` only, audited) and fills it in. When it
// can't (revoked, expired, broker down), commands still run without those variables, and `connect`
// and a process warning say why.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Broker,
  FileLedger,
  HttpBrokerClient,
  LocalBrokerClient,
  MemoryEnvironmentStore,
  MemoryLedger,
  SandboxRouter,
  connectRouter,
  createServer,
  defineProvider,
  generateCa,
  type BrokerClient,
  type Ledger,
  type ProviderAdapter,
  type ProviderEgress,
  type ResolvedSpec,
} from "../src/index.js";

const LOCKABLE: ProviderEgress = { control: "allowlist", match: ["ip", "cidr4", "port"], setAt: "create", dnsWithAllowlist: "blocked", enforced: "outside", source: "test", checked: "2026-12-19" };
const ADMIN = "reconnect-admin-token-0123456789";
const OPENAI = { OPENAI_API_KEY: { preset: "openai", value: "sk-reconnect-0123456789" } };
const NETWORK = { mode: "limited" as const, allow: ["api.openai.com"], dns: false };

interface Recorder extends ProviderAdapter {
  specs: ResolvedSpec[];
  /** The variables each command the test ran got (bring-up's own commands left out). */
  runs: Record<string, string>[];
}

/** A provider that takes no variables at create and records what each command was given. */
function perExecProvider(): Recorder {
  const specs: ResolvedSpec[] = [];
  const runs: Record<string, string>[] = [];
  const files = new Map<string, string>();
  const a = defineProvider({
    info: { id: "p", name: "p", homepage: "https://example.com", env: [], capabilities: [], isolation: "microvm", envAtCreate: false, egress: LOCKABLE, freeTier: { tier: { kind: "monthly-credit", usd: 30 } }, pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 } },
    create: async (spec) => (specs.push(spec), { providerSandboxId: `p-${specs.length}` }),
    exec: async (_id, command, o) => {
      if (command === "probe") runs.push({ ...(o.env ?? {}) });
      return { stdout: command.includes("ca:$store") ? "ca:bundle\n" : "", stderr: "", exitCode: 0 };
    },
    writeFile: async (_id, path, data) => void files.set(path, Buffer.from(data).toString()),
    readFile: async (_id, path) => new TextEncoder().encode(files.get(path) ?? ""),
    kill: async () => undefined,
  });
  return Object.assign(a, { specs, runs });
}

const brokers: Broker[] = [];
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const b of brokers.splice(0)) await b.close();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function proxyBroker() {
  const audit: Record<string, unknown>[] = [];
  const broker = new Broker({ adminToken: ADMIN, proxy: { ca: generateCa() }, audit: (e) => audit.push(e as unknown as Record<string, unknown>) });
  await broker.listen(0, "127.0.0.1");
  brokers.push(broker);
  return { broker, audit };
}

const routerWith = (p: ProviderAdapter, ledger: Ledger, broker: BrokerClient | undefined, extra: Partial<ConstructorParameters<typeof SandboxRouter>[0]> = {}) =>
  new SandboxRouter({ providers: [p], ledger, env: {}, environments: new MemoryEnvironmentStore([]), bringUp: { pollMs: 10 }, ...(broker ? { broker } : {}), ...extra });

/** Another process's client: the broker's admin API over HTTP, as `sbr` elsewhere would reach it. */
const httpClient = (broker: Broker) => new HttpBrokerClient({ url: broker.url, token: ADMIN, proxyUrl: broker.proxyUrl });

describe("the broker's credential read", () => {
  it("answers a live readable grant's credential, audited; refuses one not readable, revoked, expired, or without the admin token", async () => {
    let now = 1_000_000;
    const audit: Record<string, unknown>[] = [];
    const broker = new Broker({ adminToken: ADMIN, now: () => now, audit: (e) => audit.push(e as unknown as Record<string, unknown>) });
    await broker.listen(0, "127.0.0.1");
    brokers.push(broker);
    const secret = { name: "OPENAI_API_KEY", value: "sk-x", hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_0123456789ab" };
    const readable = await broker.grant({ id: "sbr_r", expiresAt: now + 60_000, secrets: [secret], readable: true });
    await broker.grant({ id: "sbr_n", expiresAt: now + 60_000, secrets: [secret] });

    const client = httpClient(broker);
    expect(await client.credential("sbr_r")).toEqual({ token: readable.token });
    expect(audit).toContainEqual({ type: "credential", id: "sbr_r" });
    expect(JSON.stringify(audit)).not.toContain(readable.token);
    await expect(client.credential("sbr_n")).rejects.toThrow(/wasn't made readable/);
    await expect(client.credential("sbr_nope")).rejects.toThrow(/no grant sbr_nope/);
    expect(await fetch(`${broker.url}/v1/grants/sbr_r/credential`).then((r) => r.status)).toBe(401);
    expect(await fetch(`${broker.url}/v1/grants/sbr_r/credential`, { headers: { authorization: "Bearer wrong-token-0123456789" } }).then((r) => r.status)).toBe(401);
    await expect(broker.grant({ id: "sbr_bad", expiresAt: now + 1, secrets: [secret], readable: "yes" as unknown as boolean })).rejects.toThrow(/readable must be true or false/);

    now += 61_000;
    const expired = await fetch(`${broker.url}/v1/grants/sbr_r/credential`, { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(expired.status).toBe(410);
    broker.extend("sbr_r", now + 60_000);
    expect(await client.credential("sbr_r")).toEqual({ token: readable.token });
    broker.revoke("sbr_r");
    await expect(client.credential("sbr_r")).rejects.toThrow(/no grant sbr_r: revoked/);
    expect(audit.filter((e) => e["type"] === "refused" && String(e["path"]).endsWith("/credential")).length).toBe(4);
  });
});

describe("two routers on one ledger: B reconnects to the box A made", () => {
  it("B's commands get the same variables A's did: proxy URL with its password, gateway base URL, CA paths, placeholder", async () => {
    const { broker, audit } = await proxyBroker();
    const dir = mkdtempSync(join(tmpdir(), "sbr-reconnect-"));
    dirs.push(dir);
    const ledgerPath = join(dir, "ledger.json");
    const p = perExecProvider();
    const a = routerWith(p, new FileLedger(ledgerPath), new LocalBrokerClient(broker));
    const made = await a.create({ network: NETWORK, secrets: OPENAI });
    await made.commands.run("probe");
    const fromA = p.runs.at(-1)!;
    expect(fromA["HTTPS_PROXY"]).toMatch(/^https:\/\/sbr:sbr_gt_[\w-]+@127\.0\.0\.1:\d+$/);
    expect(fromA["OPENAI_BASE_URL"]).toMatch(new RegExp(`^${broker.url}/g/sbr_gt_[\\w-]+/OPENAI_API_KEY/v1$`));
    expect(fromA["SSL_CERT_FILE"]).toBe("/tmp/sbr-ca-bundle.pem");
    expect(fromA["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    const token = new URL(fromA["HTTPS_PROXY"]!).password;

    // The ledger holds where the token goes, never the token.
    const stored = readFileSync(ledgerPath, "utf8");
    expect(stored).not.toContain(token);
    const rec = JSON.parse(stored).sandboxes[made.id];
    expect(rec.execEnv.grant["HTTPS_PROXY"]).toMatch(/^https:\/\/sbr:\{grant\}@127\.0\.0\.1:\d+$/);
    expect(rec.execEnv.grant["OPENAI_BASE_URL"]).toBe(`${broker.url}/g/{grant}/OPENAI_API_KEY/v1`);
    expect(rec.execEnv.grant["SSL_CERT_FILE"]).toBe("/tmp/sbr-ca-bundle.pem");
    expect(audit.find((e) => e["type"] === "grant")).toBeDefined();

    const b = routerWith(p, new FileLedger(ledgerPath), httpClient(broker));
    const again = await b.connect(made.id);
    expect(again.warnings).toEqual([]);
    await again.commands.run("probe");
    await again.commands.run("probe");
    expect(p.runs.at(-1)).toEqual(fromA);
    // Read once, then from this process's memory.
    expect(audit.filter((e) => e["type"] === "credential")).toEqual([{ type: "credential", id: made.id }]);
  });

  it("revoked, or the broker unreachable: commands still run without the grant's variables, and connect and a warning say why", async () => {
    const { broker } = await proxyBroker();
    const ledger = new MemoryLedger();
    const p = perExecProvider();
    const a = routerWith(p, ledger, new LocalBrokerClient(broker));
    const made = await a.create({ network: NETWORK, secrets: OPENAI });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

    // The broker can't be reached: asked again after 30 seconds, not before.
    let now = Date.now();
    let asked = 0;
    const counting = ((...args: Parameters<typeof fetch>) => (asked++, fetch(...args))) as typeof fetch;
    const down = routerWith(p, ledger, new HttpBrokerClient({ url: "http://127.0.0.1:1", token: ADMIN, fetch: counting }), { now: () => now });
    const offline = await down.connect(made.id);
    expect(offline.warnings).toHaveLength(1);
    expect(offline.warnings[0]).toMatch(/^commands run without the variables that carry its broker grant \(OPENAI_BASE_URL, HTTPS_PROXY, HTTP_PROXY, https_proxy, http_proxy\): broker at http:\/\/127\.0\.0\.1:1: /);
    await offline.commands.run("probe");
    const without = p.runs.at(-1)!;
    expect(without["HTTPS_PROXY"]).toBeUndefined();
    expect(without["OPENAI_BASE_URL"]).toBeUndefined();
    expect(without["OPENAI_API_KEY"]).toMatch(/^sbr_ph_/);
    expect(without["SSL_CERT_FILE"]).toBe("/tmp/sbr-ca-bundle.pem");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(new RegExp(`^sandboxrouting: ${made.id}: commands run without .*HTTPS_PROXY.*, which carry its broker grant: `));
    expect(asked).toBe(1);
    await offline.commands.run("probe");
    expect(asked).toBe(1);
    now += 31_000;
    await offline.commands.run("probe");
    expect(asked).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);

    // Revoked (the box killed elsewhere, its record still live here): refused, and that stands.
    broker.revoke(made.id);
    const later = routerWith(p, ledger, httpClient(broker));
    const sbx = await later.connect(made.id);
    expect(sbx.warnings[0]).toMatch(/: no grant .*: revoked, or never made$/);
    await sbx.commands.run("probe");
    expect(p.runs.at(-1)!["HTTPS_PROXY"]).toBeUndefined();
    expect(later.grantProblem(made.id)).toMatch(/revoked/);
  });

  it("with a fake broker: the credential fills the templates; a broker that can't read one back says so", async () => {
    const ledger = new MemoryLedger();
    const p = perExecProvider();
    let calls = 0;
    const fake: BrokerClient = {
      url: "https://broker.example",
      resolves: false,
      grant: async (req) => {
        expect(req.readable).toBe(true);
        return { token: "sbr_gt_FAKE0123456789" };
      },
      extend: async () => undefined,
      revoke: async () => undefined,
      credential: async (id) => (calls++, expect(id).toMatch(/^sbr_/), { token: "sbr_gt_FAKE0123456789" }),
    };
    const a = routerWith(p, ledger, fake);
    const made = await a.create({ secrets: OPENAI });
    const b = routerWith(p, ledger, fake);
    await (await b.connect(made.id)).commands.run("probe");
    expect(p.runs.at(-1)!["OPENAI_BASE_URL"]).toBe("https://broker.example/g/sbr_gt_FAKE0123456789/OPENAI_API_KEY/v1");
    expect(calls).toBe(1);

    const { credential: _none, ...older } = fake;
    const c = routerWith(p, ledger, older as BrokerClient);
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    expect((await c.connect(made.id)).warnings[0]).toMatch(/\(OPENAI_BASE_URL\): this router's broker can't read a grant's credential back$/);
  });
});

describe("over REST: a caller of the server that reconnects hears what its connect found", () => {
  it("broker down, then the grant revoked: GET one, timeout and connectRouter's connect carry the warning; the CLI's process warning once", async () => {
    const { broker } = await proxyBroker();
    const ledger = new MemoryLedger();
    const p = Object.assign(perExecProvider(), { setTimeout: async () => undefined });
    const made = await routerWith(p, ledger, new LocalBrokerClient(broker)).create({ network: NETWORK, secrets: OPENAI });
    const plain = await routerWith(p, ledger, new LocalBrokerClient(broker)).create({});
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

    // The server is another process: it reaches the broker over HTTP, and here it can't.
    const serve = async (client: BrokerClient) => {
      const server = createServer(routerWith(p, ledger, client)).listen(0, "127.0.0.1");
      servers.push(server);
      await new Promise((ok) => server.once("listening", ok));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const down = await serve(new HttpBrokerClient({ url: "http://127.0.0.1:1", token: ADMIN }));
    const one = (await (await fetch(`${down}/v1/sandboxes/${made.id}`)).json()) as { warnings?: string[] };
    expect(one.warnings).toEqual([expect.stringMatching(/^commands run without the variables that carry its broker grant \(OPENAI_BASE_URL, HTTPS_PROXY, HTTP_PROXY, https_proxy, http_proxy\): broker at http:\/\/127\.0\.0\.1:1: /)]);
    const timeout = (await (await fetch(`${down}/v1/sandboxes/${made.id}/timeout`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timeoutSec: 600 }) })).json()) as { warnings?: string[] };
    expect(timeout.warnings).toEqual(one.warnings);
    // A box with nothing to say: no key.
    expect(Object.keys((await (await fetch(`${down}/v1/sandboxes/${plain.id}`)).json()) as object)).not.toContain("warnings");

    // The SDK's remote router: the handle's warnings, and one process warning per box, as a local connect.
    const remote = await connectRouter({ url: down, env: {} });
    warn.mockClear();
    const sbx = await remote.connect(made.id);
    expect(sbx.warnings).toEqual(one.warnings);
    expect((await remote.connect(plain.id)).warnings).toEqual([]);
    await remote.connect(made.id);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([`sandboxrouting: ${made.id}: ${one.warnings![0]}`]);
    // Commands still run, without the grant's variables.
    await sbx.commands.run("probe");
    expect(p.runs.at(-1)!["HTTPS_PROXY"]).toBeUndefined();

    // Revoked: a server that reaches the broker is refused, and says so.
    broker.revoke(made.id);
    const later = await connectRouter({ url: await serve(httpClient(broker)), env: {} });
    expect((await later.connect(made.id)).warnings).toEqual([expect.stringMatching(/: no grant .*: revoked, or never made$/)]);
  });
});
