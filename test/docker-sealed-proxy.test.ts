// Sealed brokered secrets through the router's proxy, on real Docker: a box locked to the broker's
// proxy (DNS off) whose grant allows only the host its secret is bound to is `sealed`: it reaches
// that host with the real key added, and nothing else, its grant included, gets out. One more
// allowed host makes it `brokered` (the grant could be carried there), and a request for `sealed`
// then skips the provider naming that host.
//
// The provider is the test-only "docker-locked" of docker-router-proxy.test.ts: an allowlist of one
// address and port, mapped to Docker's sealed network. Skipped when Docker isn't running.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Broker, LocalBrokerClient, MemoryLedger, NoProviderAvailableError, SandboxRouter, dockerProvider } from "../src/index.js";
import { generateCa } from "../src/broker/ca.js";
import type { ProviderAdapter, ResolvedSpec } from "../src/core/types.js";

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

const IMAGE = "python:3.12-slim";
const KEY = "sk-live-SEALEDPROXY-0123456789abcdef";
const BOUND = "api.bound.test";

const dockerLocked: ProviderAdapter = {
  ...dockerProvider,
  info: {
    ...dockerProvider.info,
    id: "docker-locked",
    name: "Docker (locked to one host, test only)",
    egress: { control: "allowlist", match: ["ip", "port"], setAt: "create", dnsWithAllowlist: "blocked", enforced: "outside", source: "test", checked: "2026-12-19" },
  },
  async create(spec: ResolvedSpec, ctx) {
    const lock = spec.compiledNetwork;
    const only = lock?.allow[0];
    if (!lock || lock.mode !== "limited" || lock.allow.length !== 1 || only?.kind !== "ipv4" || only.port === undefined || lock.dns) throw new Error(`docker-locked takes one address and port with DNS off, got ${JSON.stringify(lock)}`);
    const ip = only.text.split(":")[0]!;
    const { compiledNetwork: _drop, ...rest } = spec;
    const env = Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, v.split(`@${ip}:${only.port}`).join(`@sbr-broker:${only.port}`)]));
    return dockerProvider.create({ ...rest, env, egressAllow: [`http://${ip}:${only.port}`] }, ctx);
  },
};

const PROBE = String.raw`
import json, os, socket, sys, urllib.request, urllib.error
def get(url):
    try:
        r = urllib.request.urlopen(url, timeout=10)
        return {"status": r.status, "body": r.read().decode()}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "body": e.read().decode()[:300]}
    except Exception as e:
        return {"error": type(e).__name__ + ": " + str(e)[:200]}
os.environ.pop("NO_PROXY", None); os.environ.pop("no_proxy", None)
out = {"bound": get("https://${BOUND}/v1/echo"), "other": get("http://127.0.0.1:%s/" % sys.argv[1])}
try:
    socket.getaddrinfo("example.com", 443)
    out["dns"] = "resolves"
except Exception as e:
    out["dns"] = "blocked " + type(e).__name__
print(json.dumps(out))
`;

describe.skipIf(!dockerUp)("docker: brokered secrets behind the router's proxy, sealed or brokered by what the grant allows (real containers)", () => {
  let bound: Server;
  let other: Server;
  const ports = { bound: 0, other: 0 };
  const seen: IncomingHttpHeaders[] = [];
  let broker: Broker;
  let router: SandboxRouter;

  beforeAll(async () => {
    const listen = async (s: Server) => {
      await new Promise<void>((r) => s.listen(0, "0.0.0.0", r));
      return (s.address() as AddressInfo).port;
    };
    bound = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null, echo: `your key is ${KEY}` }));
    });
    other = createServer((_req, res) => res.end("the other upstream"));
    ports.bound = await listen(bound);
    ports.other = await listen(other);
    broker = new Broker({
      adminToken: "sealed-proxy-admin-token-0123",
      upstream: () => `http://127.0.0.1:${ports.bound}`,
      proxy: { ca: generateCa(), lookup: async (h) => (h === BOUND ? [{ address: "1.2.3.4", family: 4 }] : []) },
    });
    await broker.listen(0, "0.0.0.0");
    broker.proxyUrl = broker.url;
    router = new SandboxRouter({
      providers: [dockerLocked],
      config: { defaults: { timeoutSec: 240 }, secrets: { broker: { proxyUrl: broker.url } } },
      ledger: new MemoryLedger(),
      env: {},
      broker: new LocalBrokerClient(broker),
    });
  });
  afterAll(async () => {
    await broker?.close();
    for (const s of [bound, other]) await new Promise((r) => s?.close(r));
  });

  const secrets = { BOUND_TOKEN: { value: KEY, hosts: [BOUND], header: "Authorization", format: "Bearer {value}", baseUrlEnv: "BOUND_BASE_URL" } };
  const files = { "probe.py": { content: PROBE } };

  it("bound host only: sealed, the key added on the way out, nothing else reachable", async () => {
    const sbx = await router.create({ environment: { name: "sealed", network: { mode: "limited", allow: [BOUND], dns: false }, secrets, files }, image: IMAGE, minSecretProtection: "sealed" });
    try {
      expect((await sbx.info())!.metadata["sandboxrouting.secretProtection"]).toBe("sealed");
      const r = await sbx.commands.run(`python3 "$HOME/probe.py" ${ports.other}`, { timeoutSec: 120 });
      expect(r.exitCode, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { bound: { status: number; body: string }; other: { status?: number; error?: string }; dns: string };
      expect(out.bound.status, JSON.stringify(out.bound)).toBe(200);
      expect(JSON.parse(out.bound.body)).toMatchObject({ auth: expect.stringMatching(/^Bearer sbr_ph_/), echo: expect.stringMatching(/^your key is sbr_ph_/) });
      expect(seen.at(-1)!.authorization).toBe(`Bearer ${KEY}`);
      expect(out.other.status).toBe(403);
      expect(out.dns).toMatch(/^blocked/);
    } finally {
      await sbx.kill();
    }
  }, 300_000);

  it("one more allowed host: brokered, and a request for sealed skips the provider naming the host", async () => {
    const network = { mode: "limited" as const, allow: [BOUND, `127.0.0.1:${ports.other}`], dns: false };
    const err = await router.create({ environment: { name: "wider", network, secrets }, image: IMAGE, minSecretProtection: "sealed" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoProviderAvailableError);
    expect(String((err as Error).message)).toContain(`its network policy lets the box reach more than the broker and its secrets' hosts: 127.0.0.1:${ports.other}, through the router's proxy`);
    const sbx = await router.create({ environment: { name: "wider", network, secrets, files }, image: IMAGE });
    try {
      expect((await sbx.info())!.metadata["sandboxrouting.secretProtection"]).toBe("brokered");
      const r = await sbx.commands.run(`python3 "$HOME/probe.py" ${ports.other}`, { timeoutSec: 120 });
      const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { other: { status: number; body: string } };
      // Why it is only brokered: the grant could be carried to that host.
      expect(out.other).toEqual({ status: 200, body: "the other upstream" });
    } finally {
      await sbx.kill();
    }
  }, 300_000);
});
