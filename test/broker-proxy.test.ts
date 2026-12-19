// The broker's forward proxy (src/broker/proxy.ts, policy.ts, ca.ts), against local servers only:
// the allow/deny matrix (names, wildcards, ports, addresses, ranges, internal addresses, DNS
// rebinding, metadata), CONNECT with and without interception, plain HTTP, TLS to the proxy,
// SOCKS5 authentication, header injection and scrubbing on a bound host only, grants narrowed live,
// and the admin API's capabilities.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { X509Certificate } from "node:crypto";
import { mkdtemp, stat } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { Broker, HttpBrokerClient } from "../src/index.js";
import { CertificateAuthority, generateCa, loadOrCreateCa } from "../src/broker/ca.js";
import { decide, isInternalAddress, toWireNetwork, type ProxyLookup, type WireNetwork } from "../src/broker/policy.js";
import { compileNetwork } from "../src/core/environments/compile.js";
import type { NetworkPolicy } from "../src/core/environments/types.js";

const net = (p: NetworkPolicy) => compileNetwork(p);
const limited = (...allow: string[]): NetworkPolicy => ({ mode: "limited", allow });
const table: Record<string, string[]> = {
  "api.example.com": ["93.184.216.34"],
  "a.example.com": ["93.184.216.35"],
  "deep.a.example.com": ["93.184.216.36"],
  "example.com": ["93.184.216.37"],
  "rebind.example.com": ["10.0.0.7"],
  "mixed.example.com": ["10.0.0.8", "93.184.216.38"],
  "metadata.example.com": ["169.254.169.254"],
  "mapped.example.com": ["::ffff:10.1.2.3"],
};
const lookup: ProxyLookup = async (h) => {
  const a = table[h];
  if (!a) throw new Error(`getaddrinfo ENOTFOUND ${h}`);
  return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};
const ok = async (p: NetworkPolicy, host: string, port: number) => {
  const d = await decide(net(p), host, port, lookup);
  return d.ok ? d.address : `refused: ${d.reason}`;
};

describe("which destinations a grant's policy lets through (policy.ts)", () => {
  it("host names: exact, on 80 and 443 unless a port is named", async () => {
    expect(await ok(limited("api.example.com"), "api.example.com", 443)).toBe("93.184.216.34");
    expect(await ok(limited("api.example.com"), "API.example.com.", 80)).toBe("93.184.216.34");
    expect(await ok(limited("api.example.com"), "api.example.com", 8443)).toMatch(/refused: api\.example\.com:8443: no allow entry covers it/);
    expect(await ok(limited("api.example.com:8443"), "api.example.com", 8443)).toBe("93.184.216.34");
    expect(await ok(limited("api.example.com:8443"), "api.example.com", 443)).toMatch(/^refused/);
    expect(await ok(limited("api.example.com"), "a.example.com", 443)).toMatch(/^refused/);
  });

  it("wildcards: any depth under the suffix, never the apex", async () => {
    expect(await ok(limited("*.example.com"), "a.example.com", 443)).toBe("93.184.216.35");
    expect(await ok(limited("*.example.com"), "deep.a.example.com", 443)).toBe("93.184.216.36");
    expect(await ok(limited("*.example.com"), "example.com", 443)).toMatch(/^refused/);
    expect(await ok(limited("*.example.com:8443"), "a.example.com", 8443)).toBe("93.184.216.35");
  });

  it("addresses and ranges: an address on its ports, a range on every port", async () => {
    expect(await ok(limited("93.184.216.34"), "93.184.216.34", 443)).toBe("93.184.216.34");
    expect(await ok(limited("93.184.216.34"), "93.184.216.34", 22)).toMatch(/^refused/);
    expect(await ok(limited("93.184.216.34:22"), "93.184.216.34", 22)).toBe("93.184.216.34");
    expect(await ok(limited("93.184.216.0/24"), "93.184.216.99", 5432)).toBe("93.184.216.99");
    // A range covers what a name resolves to.
    expect(await ok(limited("93.184.216.0/24"), "api.example.com", 9000)).toBe("93.184.216.34");
    expect(await ok(limited("2001:4860::/32"), "2001:4860::8888", 443)).toBe("2001:4860::8888");
    expect(await ok(limited("[2001:4860::8888]:853"), "[2001:4860::8888]", 853)).toBe("2001:4860::8888");
  });

  it("internal addresses: refused unless an allow entry names them; a name never opens one (DNS rebinding)", async () => {
    expect(await ok({ mode: "open" }, "10.0.0.5", 443)).toMatch(/internal address/);
    expect(await ok({ mode: "open" }, "127.0.0.1", 80)).toMatch(/internal address/);
    expect(await ok({ mode: "open" }, "[::1]", 80)).toMatch(/internal address/);
    expect(await ok({ mode: "open" }, "rebind.example.com", 443)).toMatch(/rebind\.example\.com:443 \(10\.0\.0\.7\) is an internal address/);
    expect(await ok(limited("rebind.example.com"), "rebind.example.com", 443)).toMatch(/internal address/);
    expect(await ok({ mode: "open" }, "mapped.example.com", 443)).toMatch(/internal address/);
    // The first answer that passes is the one connected to.
    expect(await ok(limited("mixed.example.com"), "mixed.example.com", 443)).toBe("93.184.216.38");
    // An explicit private range or address opens it.
    expect(await ok(limited("10.0.0.0/8"), "10.0.0.5", 5432)).toBe("10.0.0.5");
    expect(await ok(limited("rebind.example.com", "10.0.0.7/32"), "rebind.example.com", 443)).toBe("10.0.0.7");
    expect(await ok(limited("127.0.0.1:8080"), "127.0.0.1", 8080)).toBe("127.0.0.1");
    expect(isInternalAddress("100.64.1.1")).toBe(true);
    expect(isInternalAddress("8.8.8.8")).toBe(false);
  });

  it("the metadata endpoints and deny entries win over any allow entry", async () => {
    expect(await ok(limited("169.254.0.0/16"), "169.254.169.254", 80)).toMatch(/deny list/);
    expect(await ok(limited("169.254.0.0/16"), "169.254.169.254", 8080)).toMatch(/deny list/);
    expect(await ok(limited("*.example.com", "169.254.0.0/16"), "metadata.example.com", 80)).toMatch(/deny list/);
    expect(await ok({ mode: "open", deny: ["api.example.com"] }, "api.example.com", 443)).toMatch(/deny list/);
    expect(await ok({ mode: "limited", allow: ["93.184.216.0/24"], deny: ["93.184.216.34"] }, "93.184.216.34", 443)).toMatch(/deny list/);
    expect(await ok({ mode: "none" }, "api.example.com", 443)).toMatch(/"none"/);
    expect(await ok({ mode: "open" }, "api.example.com", 443)).toBe("93.184.216.34");
  });

  it("doesn't look a name up when no entry could allow it", async () => {
    let looked = 0;
    const counting: ProxyLookup = async (h) => {
      looked++;
      return lookup(h);
    };
    expect((await decide(net(limited("api.example.com")), "nowhere.example.org", 443, counting)).ok).toBe(false);
    expect(looked).toBe(0);
  });
});

describe("the broker's CA (ca.ts)", () => {
  it("mints leaves for names and addresses that verify against it, and keeps itself on disk", async () => {
    const m = generateCa();
    const ca = new CertificateAuthority(m);
    const root = new X509Certificate(m.cert);
    expect(root.ca).toBe(true);
    const leaf = new X509Certificate(ca.leaf("api.example.com"));
    expect(leaf.verify(root.publicKey)).toBe(true);
    expect(leaf.checkHost("api.example.com")).toBe("api.example.com");
    expect(leaf.ca).toBe(false);
    expect(new X509Certificate(ca.leaf("127.0.0.1")).checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect(new X509Certificate(ca.leaf("[2001:db8::1]")).checkIP("2001:db8::1")).toBe("2001:db8::1");
    expect(ca.leaf("api.example.com")).toBe(ca.leaf("api.example.com"));

    const dir = join(await mkdtemp(join(tmpdir(), "sbr-ca-")), "ca");
    const first = await loadOrCreateCa(dir);
    expect(await loadOrCreateCa(dir)).toEqual(first);
    expect((await stat(join(dir, "ca.key"))).mode & 0o077).toBe(0);
    expect(() => new CertificateAuthority({ cert: first.cert, key: m.key })).toThrow(/doesn't match/);
  });
});

// ------------------------------------------------------------------ the proxy, on local servers

const KEY = "sk-live-PROXY-0123456789abcdef";
const BOUND = "api.bound.test";

/** Reads one HTTP response head from a socket; resolves with the status line and what came after it. */
function head(s: Socket | TLSSocket): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const at = buf.indexOf("\r\n\r\n");
      if (at < 0) return;
      s.off("data", onData);
      resolve({ line: buf.subarray(0, buf.indexOf("\r\n")).toString(), rest: buf.subarray(at + 4) });
    };
    s.on("data", onData);
    s.once("error", reject);
    s.once("close", () => resolve({ line: buf.toString().split("\r\n")[0] ?? "", rest: Buffer.alloc(0) }));
  });
}

const basic = (token: string) => `Basic ${Buffer.from(`sbr:${token}`).toString("base64")}`;

describe("the forward proxy (proxy.ts), on the broker's port", () => {
  let broker: Broker;
  let caPem = "";
  let port = 0;
  let echo: NetServer;
  let echoPort = 0;
  let web: Server;
  let webPort = 0;
  let api: Server;
  let apiPort = 0;
  const seen: IncomingHttpHeaders[] = [];
  const audit: Record<string, unknown>[] = [];
  let token = "";
  // other.test resolves to this machine, opened only on 443 (where nothing listens); the bound host to a public address.
  const grantNet = (): WireNetwork => toWireNetwork(compileNetwork(limited(`127.0.0.1:${echoPort}`, `127.0.0.1:${webPort}`, "127.0.0.1:443", BOUND, "other.test")));

  beforeAll(async () => {
    echo = createNetServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    echoPort = (echo.address() as AddressInfo).port;
    web = createServer((req, res) => res.end(`web ${req.method} ${req.url} auth=${req.headers.authorization ?? "-"} proxyauth=${req.headers["proxy-authorization"] ?? "-"}`));
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    webPort = (web.address() as AddressInfo).port;
    api = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json", "x-echo": `key ${KEY}` });
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null, host: req.headers.host, echo: `your key is ${KEY}` }));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    apiPort = (api.address() as AddressInfo).port;
    const m = generateCa();
    caPem = m.cert;
    broker = new Broker({
      adminToken: "proxy-test-admin-token-0123",
      upstream: () => `http://127.0.0.1:${apiPort}`,
      proxy: { ca: m, lookup: async (h) => (h === BOUND ? [{ address: "1.2.3.4", family: 4 }] : h === "other.test" ? [{ address: "127.0.0.1", family: 4 }] : []) },
      audit: (e) => audit.push(e as unknown as Record<string, unknown>),
    });
    await broker.listen();
    port = Number(new URL(broker.url).port);
    ({ token } = await broker.grant({
      id: "sbx_proxy",
      expiresAt: Date.now() + 600_000,
      secrets: [{ name: "BOUND_TOKEN", value: KEY, hosts: [BOUND], header: "Authorization", format: "Bearer {value}", placeholder: "sbr_ph_proxyplaceholder" }],
      network: grantNet(),
    }));
  });
  afterAll(async () => {
    await broker?.close();
    echo?.close();
    web?.close();
    api?.close();
  });

  const connect = async (target: string, auth?: string, tls = false): Promise<{ line: string; sock: Socket | TLSSocket }> => {
    const sock: Socket | TLSSocket = tls ? tlsConnect({ host: "127.0.0.1", port, servername: "proxy.test", ca: caPem }) : netConnect(port, "127.0.0.1");
    await new Promise<void>((r, j) => {
      sock.once(tls ? "secureConnect" : "connect", () => r());
      sock.once("error", j);
    });
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`);
    const { line } = await head(sock);
    return { line, sock };
  };

  it("asks for the grant, refuses what the policy doesn't allow, and tunnels what it does untouched", async () => {
    expect((await connect(`127.0.0.1:${echoPort}`)).line).toMatch(/^HTTP\/1\.1 407/);
    expect((await connect(`127.0.0.1:${echoPort}`, basic("sbr_gt_nope"))).line).toMatch(/^HTTP\/1\.1 407/);
    expect((await connect(`127.0.0.1:${echoPort + 1}`, basic(token))).line).toMatch(/^HTTP\/1\.1 403/);
    expect(audit.some((e) => e["type"] === "refused" && e["id"] === "sbx_proxy" && e["path"] === `127.0.0.1:${echoPort + 1}`)).toBe(true);

    const { line, sock } = await connect(`127.0.0.1:${echoPort}`, basic(token));
    expect(line).toMatch(/^HTTP\/1\.1 200/);
    sock.write("raw bytes, not TLS");
    const back = await new Promise<string>((r) => sock.once("data", (c) => r(c.toString())));
    expect(back).toBe("raw bytes, not TLS");
    sock.destroy();
    // The token as a Bearer credential, or as the user name, works too.
    const b = await connect(`127.0.0.1:${echoPort}`, `Bearer ${token}`);
    expect(b.line).toMatch(/ 200 /);
    b.sock.destroy();
  });

  it("speaks TLS to the box, with a certificate from its CA for the name it used", async () => {
    const { line, sock } = await connect(`127.0.0.1:${echoPort}`, basic(token), true);
    expect(line).toMatch(/ 200 /);
    expect((sock as TLSSocket).authorized).toBe(true);
    sock.write("over tls");
    expect(await new Promise<string>((r) => sock.once("data", (c) => r(c.toString())))).toBe("over tls");
    sock.destroy();
  });

  it("forwards plain HTTP with an absolute URI, without the proxy credential", async () => {
    const get = (path: string, auth?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const r = request({ host: "127.0.0.1", port, path, headers: auth ? { "proxy-authorization": auth } : {} }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        r.on("error", reject);
        r.end();
      });
    const okr = await get(`http://127.0.0.1:${webPort}/hi?x=1`, basic(token));
    expect(okr).toEqual({ status: 200, body: "web GET /hi?x=1 auth=- proxyauth=-" });
    expect((await get(`http://127.0.0.1:${webPort + 1}/`, basic(token))).status).toBe(403);
    expect((await get(`http://127.0.0.1:${webPort}/`)).status).toBe(407);
  });

  it("intercepts a bound host only: its header added, its value scrubbed; another host on 443 is tunnelled", async () => {
    const { line, sock } = await connect(`${BOUND}:443`, basic(token));
    expect(line).toMatch(/ 200 /);
    const tls = tlsConnect({ socket: sock as Socket, servername: BOUND, ca: caPem });
    await new Promise<void>((r, j) => {
      tls.once("secureConnect", () => r());
      tls.once("error", j);
    });
    expect(tls.authorized).toBe(true);
    tls.write(`GET /v1/models HTTP/1.1\r\nHost: ${BOUND}\r\nAuthorization: Bearer sbr_ph_proxyplaceholder\r\nConnection: close\r\n\r\n`);
    let text = "";
    await new Promise<void>((r) => {
      tls.on("data", (c) => (text += c.toString()));
      tls.on("close", () => r());
      tls.on("end", () => r());
    });
    expect(seen.at(-1)!.authorization).toBe(`Bearer ${KEY}`);
    expect(seen.at(-1)!.host).toBe(BOUND);
    expect(text).not.toContain(KEY);
    expect(text.replace(/\r\n[0-9a-f]+\r\n/g, "")).toContain("your key is sbr_ph_proxyplaceholder");
    expect(text.toLowerCase()).toContain("x-echo: key sbr_ph_proxyplaceholder");
    expect(audit.some((e) => e["type"] === "request" && e["name"] === "BOUND_TOKEN" && e["host"] === BOUND && e["path"] === "/v1/models" && e["status"] === 200)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(KEY);

    // other.test:443 is allowed but not bound: the proxy connects to it (nothing listens there, so 502)
    // instead of answering the TLS itself.
    const other = await connect("other.test:443", basic(token));
    expect(other.line).toMatch(/ 502 /);
    other.sock.destroy();
  });

  it("SOCKS5: username/password only, the grant as the password, the same policy", async () => {
    const socks = async (methods: number[], user: string, pass: string, target: { host: string; port: number }) => {
      const s = netConnect(port, "127.0.0.1");
      await new Promise<void>((r) => s.once("connect", () => r()));
      const chunks: Buffer[] = [];
      let wake: (() => void) | undefined;
      s.on("data", (c) => {
        chunks.push(c);
        wake?.();
      });
      const read = async (n: number) => {
        for (;;) {
          const all = Buffer.concat(chunks);
          if (all.length >= n) {
            chunks.length = 0;
            if (all.length > n) chunks.push(all.subarray(n));
            return all.subarray(0, n);
          }
          await new Promise<void>((r) => {
            wake = r;
            s.once("close", r);
          });
          if (s.destroyed && Buffer.concat(chunks).length < n) return Buffer.concat(chunks);
        }
      };
      s.write(Buffer.from([5, methods.length, ...methods]));
      const choice = await read(2);
      if (choice[1] !== 2) return { stage: "method", code: choice[1], s };
      s.write(Buffer.concat([Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass)]));
      const auth = await read(2);
      if (auth[1] !== 0) return { stage: "auth", code: auth[1], s };
      const name = Buffer.from(target.host);
      const p = Buffer.alloc(2);
      p.writeUInt16BE(target.port);
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, p]));
      const reply = await read(10);
      return { stage: "connect", code: reply[1], s };
    };
    expect((await socks([0], "sbr", token, { host: "127.0.0.1", port: echoPort })).code).toBe(0xff);
    expect(await socks([2], "sbr", "sbr_gt_wrong", { host: "127.0.0.1", port: echoPort }).then((r) => [r.stage, r.code])).toEqual(["auth", 1]);
    const denied = await socks([0, 2], "sbr", token, { host: "127.0.0.1", port: echoPort + 1 });
    expect([denied.stage, denied.code]).toEqual(["connect", 2]);
    const allowed = await socks([0, 2], "sbr", token, { host: "127.0.0.1", port: echoPort });
    expect([allowed.stage, allowed.code]).toEqual(["connect", 0]);
    allowed.s.write("via socks");
    expect(await new Promise<string>((r) => allowed.s.once("data", (c) => r(c.toString())))).toBe("via socks");
    allowed.s.destroy();
    expect(audit.some((e) => e["type"] === "proxy" && e["via"] === "socks5" && e["action"] === "tunnel")).toBe(true);
  });

  it("takes a new policy on the next connection; an expired or gateway-only grant opens nothing", async () => {
    const admin = new HttpBrokerClient({ url: broker.url, token: "proxy-test-admin-token-0123" });
    const caps = await admin.capabilities();
    expect(caps).toEqual({ gateway: true, proxy: { url: broker.proxyUrl, socks5: true, ca: caPem } });
    expect(broker.proxyUrl).toBe(`https://127.0.0.1:${port}`);
    expect(await admin.proxyInfo()).toEqual({ url: broker.proxyUrl, ca: caPem });

    await admin.setNetwork("sbx_proxy", { mode: "limited", allow: [`127.0.0.1:${webPort}`], deny: [], dns: true });
    expect((await connect(`127.0.0.1:${echoPort}`, basic(token))).line).toMatch(/ 403 /);
    expect(audit.some((e) => e["type"] === "network" && e["id"] === "sbx_proxy")).toBe(true);
    await expect(admin.setNetwork("sbx_proxy", { mode: "limited", allow: ["*"], deny: [], dns: true })).rejects.toThrow(/allowing everything/);
    await expect(admin.setNetwork("nope", { mode: "none", allow: [], deny: [], dns: false })).rejects.toThrow(/no grant/);

    // A gateway-only grant: no network, so the proxy doesn't know it.
    const gw = await broker.grant({ id: "sbx_gw", expiresAt: Date.now() + 60_000, secrets: [{ name: "K", value: "v-0123456789", hosts: [BOUND], header: "Authorization", format: "{value}", placeholder: "sbr_ph_0123456789ab" }] });
    expect((await connect(`127.0.0.1:${webPort}`, basic(gw.token))).line).toMatch(/ 407 /);
    // An expired one.
    const old = await broker.grant({ id: "sbx_old", expiresAt: Date.now() - 1, secrets: [], network: { mode: "open", allow: [], deny: [], dns: true } });
    expect((await connect(`127.0.0.1:${webPort}`, basic(old.token))).line).toMatch(/ 407 /);
    // `proxy` alone: open, internal addresses still refused.
    const open = await broker.grant({ id: "sbx_open", expiresAt: Date.now() + 60_000, secrets: [], proxy: true });
    expect((await connect(`127.0.0.1:${webPort}`, basic(open.token))).line).toMatch(/ 403 /);
    // Revoked.
    broker.revoke("sbx_open");
    expect((await connect(`127.0.0.1:${webPort}`, basic(open.token))).line).toMatch(/ 407 /);
  });

  it("checks grant requests: a proxy grant may have no secrets, a policy must parse", async () => {
    await expect(broker.grant({ id: "x", expiresAt: Date.now() + 1000, secrets: [] })).rejects.toThrow(/non-empty/);
    await expect(broker.grant({ id: "x", expiresAt: Date.now() + 1000, secrets: [], network: { mode: "limited", allow: ["https://a.example"], deny: [], dns: true } })).rejects.toThrow(/no schemes/);
    await expect(broker.grant({ id: "x", expiresAt: Date.now() + 1000, secrets: [], network: { mode: "wide", allow: [], deny: [], dns: true } as unknown as WireNetwork })).rejects.toThrow(/network\.mode/);
    const plain = new Broker({ adminToken: "proxy-test-admin-token-0123" });
    await expect(plain.grant({ id: "x", expiresAt: Date.now() + 1000, secrets: [], proxy: true })).rejects.toThrow(/doesn't run the forward proxy/);
    expect(plain.capabilities()).toEqual({ gateway: true });
  });
});
