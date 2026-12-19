// The router's proxy end to end, on real Docker: a box whose provider can only lock egress to one
// host is locked to the broker, and the broker's forward proxy enforces the environment's network
// policy. The box reaches an allowed upstream through the proxy, is refused a destination the
// policy doesn't allow, can't get around the proxy, and has a brokered secret added to requests to
// its bound host inside an intercepted TLS tunnel (the proxy's CA put in the box at bring-up).
//
// The provider is a test-only variant of `docker` ("docker-locked") that describes itself as an
// allowlist taking one address and port, and maps that lock to Docker's sealed network (an
// internal network whose only way out is a relay to the broker). Skipped when Docker isn't running.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Broker, LocalBrokerClient, MemoryLedger, SandboxRouter, dockerProvider } from "../src/index.js";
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
const KEY = "sk-live-ROUTERPROXY-0123456789abcdef";
const BOUND = "api.bound.test";

/** Docker, as a provider whose allowlist takes one address and port: the lock becomes Docker's sealed network. */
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
    if (!lock || lock.mode !== "limited" || lock.allow.length !== 1 || only?.kind !== "ipv4" || only.port === undefined) throw new Error(`docker-locked takes one address and port, got ${JSON.stringify(lock?.allow.map((e) => e.text))}`);
    const ip = only.text.split(":")[0]!;
    const { compiledNetwork: _drop, ...rest } = spec;
    // The relay answers as sbr-broker on the box's network (docker.ts `seal`).
    const env = Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, v.split(`@${ip}:${only.port}`).join(`@sbr-broker:${only.port}`)]));
    return dockerProvider.create({ ...rest, env, egressAllow: [`http://${ip}:${only.port}`] }, ctx);
  },
};

const PROBE = String.raw`
import json, os, socket, ssl, sys, urllib.request, urllib.error
out = {}
def get(url, proxies=None):
    try:
        h = urllib.request.ProxyHandler(proxies) if proxies is not None else urllib.request.ProxyHandler()
        r = urllib.request.build_opener(h).open(url, timeout=10)
        return {"status": r.status, "body": r.read().decode()}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "body": e.read().decode()[:300]}
    except Exception as e:
        return {"error": type(e).__name__ + ": " + str(e)[:200]}
allowed, denied, gw = sys.argv[1], sys.argv[2], sys.argv[3]
os.environ.pop("NO_PROXY", None); os.environ.pop("no_proxy", None)
out["allowed"] = get("http://127.0.0.1:%s/hello" % allowed)
out["denied"] = get("http://127.0.0.1:%s/nope" % denied)
out["bound"] = get("https://${BOUND}/v1/echo")
out["direct_loopback"] = get("http://127.0.0.1:%s/hello" % allowed, {})
try:
    socket.create_connection((gw, int(allowed)), timeout=5).close()
    out["direct_host"] = "reachable"
except Exception as e:
    out["direct_host"] = "blocked " + type(e).__name__
out["key_in_env"] = any("${KEY}" in v for v in os.environ.values())
out["placeholder"] = os.environ.get("BOUND_TOKEN", "")
out["proxy"] = os.environ.get("HTTPS_PROXY", "").split("@")[-1]
print(json.dumps(out))
`;

describe.skipIf(!dockerUp)("docker: an environment's network enforced by the router's proxy (real containers)", () => {
  let allowed: Server;
  let denied: Server;
  let bound: Server;
  const ports = { allowed: 0, denied: 0, bound: 0 };
  const seen: IncomingHttpHeaders[] = [];
  let broker: Broker;
  /** Where allowed.test resolves on the proxy (the Docker bridge's gateway: this machine). */
  let allowedAt = "";
  const audit: Record<string, unknown>[] = [];

  beforeAll(async () => {
    const listen = async (s: Server) => {
      await new Promise<void>((r) => s.listen(0, "0.0.0.0", r));
      return (s.address() as AddressInfo).port;
    };
    allowed = createServer((_req, res) => res.end("hello from the allowed upstream"));
    denied = createServer((_req, res) => res.end("you should not see this"));
    bound = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null, path: req.url, echo: `your key is ${KEY}` }));
    });
    ports.allowed = await listen(allowed);
    ports.denied = await listen(denied);
    ports.bound = await listen(bound);
    broker = new Broker({
      adminToken: "router-proxy-admin-token-0123",
      upstream: () => `http://127.0.0.1:${ports.bound}`,
      proxy: { ca: generateCa(), lookup: async (h) => (h === BOUND ? [{ address: "1.2.3.4", family: 4 }] : h === "allowed.test" && allowedAt ? [{ address: allowedAt, family: 4 }] : []) },
      audit: (e) => audit.push(e as unknown as Record<string, unknown>),
    });
    // The relay reaches the broker through the default bridge: it listens beyond loopback.
    await broker.listen(0, "0.0.0.0");
    // Plain HTTP to the proxy here (the box's Python speaks no TLS to a proxy); TLS to it is covered in broker-proxy.test.ts.
    broker.proxyUrl = broker.url;
  });
  afterAll(async () => {
    await broker?.close();
    for (const s of [allowed, denied, bound]) await new Promise((r) => s?.close(r));
  });

  it("reaches what the policy allows through the proxy, nothing else, and gets the brokered header on the bound host", async () => {
    const router = new SandboxRouter({
      providers: [dockerLocked],
      config: { defaults: { timeoutSec: 240 }, secrets: { broker: { proxyUrl: broker.url } } },
      ledger: new MemoryLedger(),
      env: {},
      broker: new LocalBrokerClient(broker),
    });
    const environment = {
      name: "proxied",
      network: { mode: "limited" as const, allow: [`127.0.0.1:${ports.allowed}`, BOUND] },
      secrets: { BOUND_TOKEN: { value: KEY, hosts: [BOUND], header: "Authorization", format: "Bearer {value}", baseUrlEnv: "BOUND_BASE_URL" } },
      files: { "probe.py": { content: PROBE } },
      // Setup may reach one more upstream; the grant is narrowed to the runtime policy after it.
      setup: {
        network: { mode: "limited" as const, allow: [`127.0.0.1:${ports.allowed}`, `127.0.0.1:${ports.denied}`, BOUND] },
        script: `env -u NO_PROXY -u no_proxy python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:${ports.denied}/setup', timeout=10).read().decode())" > /tmp/setup-saw`,
      },
    };
    const plan = await router.plan({ environment, image: IMAGE });
    expect(plan.skipped.find((s) => s.provider === "docker-locked")?.reason).toBeUndefined();

    const sbx = await router.create({ environment, image: IMAGE });
    let token = "";
    const gw = execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]).toString().trim() || "172.17.0.1";
    try {
      expect(sbx.environment?.network).toMatchObject({ mode: "limited", enforcement: "router" });
      const meta = (await sbx.info())!.metadata;
      expect(meta["sandboxrouting.broker"]).toBe("1");

      const ca = await sbx.commands.run("test -s /tmp/sbr-ca-bundle.pem && grep -c 'BEGIN CERTIFICATE' /tmp/sbr-ca.crt && ls /usr/local/share/ca-certificates/");
      expect(ca.exitCode).toBe(0);
      expect(ca.stdout).toContain("sandboxrouting.crt");

      // Setup reached what only the setup network allowed.
      expect((await sbx.commands.run("cat /tmp/setup-saw")).stdout).toContain("you should not see this");
      const proxyVar = (await sbx.commands.run("printenv HTTPS_PROXY")).stdout.trim();
      expect(proxyVar).toMatch(/^http:\/\/sbr:sbr_gt_[\w-]+@sbr-broker:\d+$/);
      token = decodeURIComponent(new URL(proxyVar).password);

      const r = await sbx.commands.run(`python3 "$HOME/probe.py" ${ports.allowed} ${ports.denied} ${gw}`, { timeoutSec: 120 });
      expect(r.exitCode, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, { status?: number; body?: string; error?: string } | string | boolean>;

      expect(out["allowed"]).toEqual({ status: 200, body: "hello from the allowed upstream" });
      expect((out["denied"] as { status: number }).status).toBe(403);
      // Through the intercepted tunnel: the header added on the way out, the value swapped back.
      const b = out["bound"] as { status: number; body: string };
      expect(b.status, JSON.stringify(b)).toBe(200);
      const body = JSON.parse(b.body) as { auth: string; path: string; echo: string };
      expect(body.path).toBe("/v1/echo");
      expect(body.auth).toMatch(/^Bearer sbr_ph_/);
      expect(body.echo).toMatch(/your key is sbr_ph_/);
      expect(seen.at(-1)!.authorization).toBe(`Bearer ${KEY}`);
      // No way around the proxy: not the box's own loopback, not this machine.
      expect(JSON.stringify(out["direct_loopback"])).toMatch(/error/);
      expect(out["direct_host"]).toMatch(/^blocked/);
      expect(out["key_in_env"]).toBe(false);
      expect(out["placeholder"]).toMatch(/^sbr_ph_/);
      expect(out["proxy"]).toMatch(/^sbr-broker:\d+$/);

      expect(audit.some((e) => e["type"] === "refused" && String(e["path"]).endsWith(`:${ports.denied}`))).toBe(true);
      expect(audit.some((e) => e["type"] === "proxy" && e["action"] === "intercept")).toBe(true);
    } finally {
      await sbx.kill();
    }
    // Killed: the grant is gone, so its credential opens nothing, from anywhere.
    expect(audit.some((e) => e["type"] === "revoke")).toBe(true);
    const after = await fetch(`${broker.url}/v1/capabilities`).then((r) => r.status);
    expect(after).toBe(401);
    const { connect } = await import("node:net");
    const answer = await new Promise<string>((resolve) => {
      const s = connect(Number(new URL(broker.url).port), "127.0.0.1", () => {
        s.write(`CONNECT 127.0.0.1:${ports.allowed} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ${Buffer.from(`sbr:${token}`).toString("base64")}\r\n\r\n`);
      });
      let got = "";
      s.on("data", (c) => (got += c.toString()));
      s.on("close", () => resolve(got));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 407/);
  }, 300_000);

  it("sbr environment check: the router's proxy rows pass (allowed through it, refused by it, no way around it)", async () => {
    const router = new SandboxRouter({
      providers: [dockerLocked],
      config: { defaults: { timeoutSec: 240 }, secrets: { broker: { proxyUrl: broker.url } } },
      ledger: new MemoryLedger(),
      env: {},
      broker: new LocalBrokerClient(broker),
    });
    const gw = execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]).toString().trim() || "172.17.0.1";
    allowedAt = gw;
    // TLS to the proxy this time (the probe speaks it; the box trusts the CA through SSL_CERT_FILE).
    broker.proxyUrl = broker.url.replace(/^http:/, "https:");
    const report = await router.environments.check(
      // A name, so only the proxy can say it; it resolves (on the proxy) to this machine, a private
      // address the proxy reaches only because the policy names it too.
      { name: "checked-proxy", network: { mode: "limited", allow: [`allowed.test:${ports.allowed}`, `${gw}:${ports.allowed}`] } },
      { providers: ["docker-locked"], blocked: { host: "other.test", ip: gw, ports: [ports.denied] }, spec: { image: IMAGE }, probeTimeoutSec: 3 },
    );
    const p = report.providers[0]!;
    expect(p.status, p.reason).toBe("checked");
    expect(p.network).toMatchObject({ mode: "limited", enforcement: "router" });
    const failed = p.rows.filter((r) => r.result === "fail");
    expect(failed, JSON.stringify(failed)).toEqual([]);
    const byCheck = (c: string) => p.rows.filter((r) => r.check === c);
    expect(byCheck("allow").map((r) => r.result)).toEqual(["pass", "pass"]);
    expect(byCheck("blocked").map((r) => r.result)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(byCheck("bypass")).toMatchObject([{ result: "pass" }]);
    expect(byCheck("credential")).toMatchObject([{ result: "skip", expect: "noted" }]);
    expect(audit.some((e) => e["type"] === "proxy" && e["target"] === `allowed.test:${ports.allowed}`)).toBe(true);
  }, 300_000);
});
