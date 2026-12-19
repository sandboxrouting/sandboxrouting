// The router's proxy path (docs/environments-plan.md 6.4, `router` enforcement): when it is
// available and why not, the lock a provider gets (to the broker's address only), the grant that
// carries the environment's policy (the setup network first, the runtime one after setup), the CA
// and proxy variables put in the box, and the grant revoked with the box. Fake adapters record
// what they were handed; the broker and its forward proxy are real, on loopback.

import { afterEach, describe, expect, it } from "vitest";
import { connect as tlsConnect } from "node:tls";
import {
  Broker,
  LocalBrokerClient,
  MemoryEnvironmentStore,
  MemoryLedger,
  ROUTER_PROXY_UNAVAILABLE,
  SandboxRouter,
  defineProvider,
  generateCa,
  type BrokerClient,
  type EnvironmentSpec,
  type ProviderAdapter,
  type ProviderEgress,
  type ResolvedSpec,
} from "../src/index.js";
import type { CompiledNetwork } from "../src/core/environments/types.js";

const IP_ONLY: ProviderEgress = { control: "allowlist", match: ["ip", "cidr4"], setAt: "create", dnsWithAllowlist: "allowed", enforced: "outside", source: "test", checked: "2026-12-19" };

interface Recorder extends ProviderAdapter {
  specs: ResolvedSpec[];
  events: string[];
  files: Map<string, string>;
}

/** A provider that runs nothing: it records the spec, writes, commands and network changes, and answers the CA script. */
function recorder(id: string, egress: ProviderEgress | undefined, extra: Partial<ProviderAdapter["info"]> = {}): Recorder {
  const specs: ResolvedSpec[] = [];
  const events: string[] = [];
  const files = new Map<string, string>();
  const a = defineProvider({
    info: { id, name: id, homepage: "https://example.com", env: [], capabilities: [], isolation: "microvm", freeTier: { tier: { kind: "monthly-credit", usd: 30 } }, pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 }, ...(egress ? { egress } : {}), ...extra },
    create: async (spec) => (specs.push(spec), { providerSandboxId: `${id}-${specs.length}` }),
    exec: async (_id, command) => {
      // Answers bring-up's own commands: the CA script, $HOME, starting setup and its exit status.
      const answer = command.includes("ca:$store") ? "ca:bundle\n" : command.includes('"$HOME"') ? "/home/box" : command.includes("echo started") ? "started\n" : /cat \S*setup\.exit/.test(command) ? "0\n" : "";
      events.push(command.includes("ca:$store") ? "ca" : command.includes("echo started") ? "setup" : `exec ${command.slice(0, 40)}`);
      return { stdout: answer, stderr: "", exitCode: 0 };
    },
    writeFile: async (_id, path, data) => void (files.set(path, Buffer.from(data).toString()), events.push(`write ${path}`)),
    readFile: async (_id, path) => new TextEncoder().encode(files.get(path) ?? ""),
    setNetwork: async (_id: string, n: CompiledNetwork) => void events.push(`network ${n.mode} ${n.allow.map((e) => e.text).join(",")}`.trim()),
    kill: async () => undefined,
  });
  return Object.assign(a, { specs, events, files });
}

const brokers: Broker[] = [];
afterEach(async () => {
  for (const b of brokers.splice(0)) await b.close();
});

async function proxyBroker(lookup?: (host: string) => Promise<{ address: string; family: number }[]>) {
  const audit: Record<string, unknown>[] = [];
  const broker = new Broker({ adminToken: "router-proxy-admin-0123456789", proxy: { ca: generateCa(), ...(lookup ? { lookup } : {}) }, audit: (e) => audit.push(e as unknown as Record<string, unknown>) });
  await broker.listen(0, "127.0.0.1");
  brokers.push(broker);
  return { broker, audit };
}

const routerWith = (providers: ProviderAdapter[], broker: BrokerClient | undefined, envs: EnvironmentSpec[] = [], config: Record<string, unknown> = {}) =>
  new SandboxRouter({ providers, ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore(envs), bringUp: { pollMs: 10 }, ...(broker ? { broker } : {}), config });

const NAMES = { mode: "limited" as const, allow: ["pypi.org"] };

/** Sends CONNECT through the broker's proxy over TLS, with the grant as the password; the status line back. */
async function connectVia(broker: Broker, token: string, target: string): Promise<string> {
  const u = new URL(broker.proxyUrl);
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host: u.hostname, port: Number(u.port), ca: broker.caCert, servername: undefined }, () => {
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${Buffer.from(`sbr:${token}`).toString("base64")}\r\n\r\n`);
    });
    let got = "";
    s.on("data", (c) => {
      got += c.toString();
      if (got.includes("\r\n")) {
        s.destroy();
        resolve(got.split("\r\n")[0]!);
      }
    });
    s.on("error", reject);
  });
}

describe("whether the router's proxy is available, and why not", () => {
  const skipReason = async (r: SandboxRouter) => (await r.plan({ network: NAMES })).skipped.find((s) => s.provider === "p")?.reason;

  it("no broker, a broker without a proxy, one that says why not, and a configured proxy URL", async () => {
    expect(await skipReason(routerWith([recorder("p", IP_ONLY)], undefined))).toBe(`network "limited": p takes only IP addresses and CIDRs, not host names like pypi.org; ${ROUTER_PROXY_UNAVAILABLE}`);

    const plain = new Broker({ adminToken: "router-proxy-admin-0123456789" });
    await plain.listen(0, "127.0.0.1");
    brokers.push(plain);
    expect(await skipReason(routerWith([recorder("p", IP_ONLY)], new LocalBrokerClient(plain)))).toMatch(/; the broker runs no forward proxy \(secrets\.broker\.proxyUrl\)$/);

    const hosted: BrokerClient = { url: "https://broker.example", resolves: true, grant: async () => ({ token: "t" }), extend: async () => undefined, revoke: async () => undefined, proxy: { unavailable: "the hosted broker runs on Cloud Run" } };
    expect(await skipReason(routerWith([recorder("p", IP_ONLY)], hosted))).toMatch(/; the hosted broker runs on Cloud Run$/);

    // secrets.broker.url without a token: the broker itself is the problem.
    const noToken = routerWith([recorder("p", IP_ONLY)], undefined, [], { secrets: { broker: { url: "https://broker.example", proxyUrl: "https://broker.example:8443" } } });
    expect(await skipReason(noToken)).toMatch(/the router's proxy needs the broker: /);

    // A configured broker with a proxy URL and its static address: the lock is that address.
    const configured = new SandboxRouter({
      providers: [recorder("p", IP_ONLY)],
      ledger: new MemoryLedger(),
      env: { SBR_BROKER_TOKEN: "router-proxy-admin-0123456789" },
      config: { secrets: { broker: { url: "https://broker.example", proxyUrl: "https://broker.example:8443", proxyAddresses: ["203.0.113.10"] } } },
    });
    expect(configured.environmentCaps().routerProxy).toEqual({ available: true, endpoint: { host: "broker.example", port: 8443, addresses: ["203.0.113.10"] } });
    const plan = await configured.plan({ network: NAMES });
    expect(plan.skipped.find((s) => s.provider === "p")).toBeUndefined();
  });

  it("a provider that can't be locked to the proxy's address is skipped with why", async () => {
    const { broker } = await proxyBroker();
    // Ports only on 443: the broker's random port can't be expressed, and its address isn't a name.
    const names443: ProviderEgress = { control: "allowlist", match: ["host"], hostPorts: [443], setAt: "create", enforced: "outside", source: "test", checked: "2026-12-19" };
    const r = routerWith([recorder("p", names443)], new LocalBrokerClient(broker));
    const why = (await r.plan({ network: { mode: "limited", allow: ["10.0.0.0/8"] } })).skipped.find((s) => s.provider === "p")?.reason;
    expect(why).toMatch(/, and it can't lock its egress to the router's proxy at 127\.0\.0\.1:\d+ \(p takes only host names/);
  });
});

describe("a box behind the router's proxy", () => {
  it("is locked to the broker, gets the CA and proxy variables, and its grant goes from the setup network to the runtime one", async () => {
    const looked: string[] = [];
    const { broker, audit } = await proxyBroker(async (h) => (looked.push(h), []));
    const p = recorder("p", IP_ONLY);
    let duringSetup = "";
    const exec = p.exec.bind(p);
    p.exec = async (id, command, o, ctx) => {
      // While setup runs, the wider setup network is the grant's.
      if (command.includes("echo started")) duringSetup = await connectVia(broker, new URL(p.specs[0]!.env["HTTPS_PROXY"]!).password, "files.pythonhosted.org:443");
      return exec(id, command, o, ctx);
    };
    const env: EnvironmentSpec = {
      name: "py",
      network: NAMES,
      setup: { network: { mode: "limited", allow: ["pypi.org", "files.pythonhosted.org"] }, script: "echo setup-marker" },
    };
    const r = routerWith([p], new LocalBrokerClient(broker), [env]);
    const sbx = await r.create({ environment: "py" });

    const spec = p.specs[0]!;
    const port = new URL(broker.proxyUrl).port;
    expect(spec.compiledNetwork!.allow.map((e) => e.text)).toEqual(["127.0.0.1/32"]);
    expect(spec.env["HTTPS_PROXY"]).toMatch(new RegExp(`^https://sbr:sbr_gt_[\\w-]+@127\\.0\\.0\\.1:${port}$`));
    for (const k of ["HTTP_PROXY", "https_proxy", "http_proxy"]) expect(spec.env[k]).toBe(spec.env["HTTPS_PROXY"]);
    expect(spec.env).toMatchObject({
      NO_PROXY: "localhost,127.0.0.1,::1",
      NODE_USE_ENV_PROXY: "1",
      NODE_EXTRA_CA_CERTS: "/tmp/sbr-ca.crt",
      SSL_CERT_FILE: "/tmp/sbr-ca-bundle.pem",
      REQUESTS_CA_BUNDLE: "/tmp/sbr-ca-bundle.pem",
      CURL_CA_BUNDLE: "/tmp/sbr-ca-bundle.pem",
      GIT_SSL_CAINFO: "/tmp/sbr-ca-bundle.pem",
      PIP_CERT: "/tmp/sbr-ca-bundle.pem",
      AWS_CA_BUNDLE: "/tmp/sbr-ca-bundle.pem",
      DENO_CERT: "/tmp/sbr-ca-bundle.pem",
    });
    expect((await r.ledger.read()).sandboxes[sbx.id]!.metadata["sandboxrouting.broker"]).toBe("1");
    // The CA goes in before setup runs; only the certificate, never the key.
    expect(p.files.get("/tmp/sbr-ca.crt")).toBe(broker.caCert);
    expect(p.files.get("/tmp/sbr-ca.crt")).not.toMatch(/PRIVATE KEY/);
    expect(p.events.indexOf("ca")).toBeGreaterThan(-1);
    expect(p.events.indexOf("ca")).toBeLessThan(p.events.indexOf("setup"));

    expect(audit.find((e) => e["type"] === "grant")).toMatchObject({ network: "limited", proxy: true, names: [] });
    expect(audit.some((e) => e["type"] === "network" && e["mode"] === "limited")).toBe(true);
    // During setup the name was allowed (looked up, then no address); after it, refused by policy.
    expect(duringSetup).toMatch(/^HTTP\/1\.1 403/);
    expect(looked).toEqual(["files.pythonhosted.org"]);
    const token = new URL(spec.env["HTTPS_PROXY"]!).password;
    expect(await connectVia(broker, token, "files.pythonhosted.org:443")).toMatch(/^HTTP\/1\.1 403/);
    expect(looked).toEqual(["files.pythonhosted.org"]);
    const refusals = audit.filter((e) => e["type"] === "refused").map((e) => String(e["reason"]));
    expect(refusals[0]).toBe("files.pythonhosted.org:443: no address");
    expect(refusals[1]).toMatch(/^files\.pythonhosted\.org:443: /);
    expect(refusals[1]).not.toMatch(/no address/);

    expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.network).toMatchObject({ mode: "limited", enforcement: "router" });
    await sbx.kill();
    expect(audit.some((e) => e["type"] === "revoke")).toBe(true);
    expect(await connectVia(broker, token, "pypi.org:443")).toMatch(/^HTTP\/1\.1 407/);
  });

  it("after create: the lock is set and confirmed before the CA goes in, nothing at create", async () => {
    const { broker } = await proxyBroker();
    const p = recorder("p", { ...IP_ONLY, setAt: "after-create", liveUpdate: true });
    const r = routerWith([p], new LocalBrokerClient(broker));
    await r.create({ network: NAMES });
    expect(p.specs[0]).not.toHaveProperty("compiledNetwork");
    expect(p.events.slice(0, 3)).toEqual(["network limited 127.0.0.1/32", "write /tmp/sbr-ca.crt", "ca"]);
  });

  it("none through the proxy: locked to it, with a grant that allows nothing", async () => {
    const { broker, audit } = await proxyBroker();
    const p = recorder("p", { ...IP_ONLY, dnsWithAllowlist: "blocked", inexact: { none: "an empty list allows everything" } });
    const r = routerWith([p], new LocalBrokerClient(broker));
    const sbx = await r.create({ environment: { name: "off", network: { mode: "none" } } });
    expect(p.specs[0]!.compiledNetwork!.allow.map((e) => e.text)).toEqual(["127.0.0.1/32"]);
    expect(audit.find((e) => e["type"] === "grant")).toMatchObject({ network: "none", proxy: true });
    expect(await connectVia(broker, new URL(p.specs[0]!.env["HTTPS_PROXY"]!).password, "pypi.org:443")).toMatch(/^HTTP\/1\.1 403/);
    expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.network).toMatchObject({ mode: "none", enforcement: "router" });
  });

  it("advisory only when asked: the variables, no lock", async () => {
    const { broker } = await proxyBroker();
    const inside = recorder("p", { ...IP_ONLY, enforced: "inside" });
    const r = routerWith([inside], new LocalBrokerClient(broker));
    await expect(r.create({ network: NAMES })).rejects.toThrow(/inside the box/);
    const sbx = await r.create({ environment: { name: "adv", network: { ...NAMES, minEnforcement: "advisory" } } });
    expect(inside.specs.at(-1)).not.toHaveProperty("compiledNetwork");
    expect(inside.specs.at(-1)!.env["HTTPS_PROXY"]).toMatch(/^https:\/\/sbr:sbr_gt_/);
    expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.network).toMatchObject({ mode: "limited", enforcement: "advisory" });
  });

  it("a provider that can't take env at create gets the proxy variables on every command", async () => {
    const { broker } = await proxyBroker();
    const p = recorder("p", IP_ONLY, { envAtCreate: false });
    const seenEnv: Record<string, string>[] = [];
    const exec = p.exec.bind(p);
    p.exec = async (id, command, o, ctx) => (seenEnv.push({ ...(o.env ?? {}) }), exec(id, command, o, ctx));
    const r = routerWith([p], new LocalBrokerClient(broker));
    const sbx = await r.create({ network: NAMES });
    await sbx.commands.run("true");
    expect(seenEnv.at(-1)!["HTTPS_PROXY"]).toMatch(/^https:\/\/sbr:sbr_gt_/);
    expect(seenEnv.at(-1)!["SSL_CERT_FILE"]).toBe("/tmp/sbr-ca-bundle.pem");
  });

  it("with DNS off and the proxy known by name, the box's proxy URL names its address", async () => {
    const { broker } = await proxyBroker();
    const port = Number(new URL(broker.proxyUrl).port);
    broker.proxyUrl = `https://localhost:${port}`;
    const p = recorder("p", { ...IP_ONLY, dnsWithAllowlist: "blocked" });
    const r = routerWith([p], new LocalBrokerClient(broker), [], { secrets: { broker: { proxyAddresses: ["127.0.0.1"] } } });
    await r.create({ network: { ...NAMES, dns: false } });
    expect(p.specs[0]!.compiledNetwork!.allow.map((e) => e.text)).toEqual(["127.0.0.1/32"]);
    expect(new URL(p.specs[0]!.env["HTTPS_PROXY"]!).host).toBe(`127.0.0.1:${port}`);
  });
});
