// The broker's forward proxy: how a box whose egress is locked to the broker reaches anything else
// (docs/brokered-secrets.md, "Forward proxy"; docs/environments.md, "Network"). Three ways in, on
// the broker's one port (server.ts tells them apart by the first byte):
//
//   HTTP proxy     CONNECT host:port, or a plain-HTTP request with an absolute URI. Over TLS
//                  (`HTTPS_PROXY=https://sbr:<grant>@broker:port`, a certificate from the broker's
//                  CA) or in the clear. The grant is the Proxy-Authorization password.
//   SOCKS5         username/password authentication (RFC 1929), the grant as the password, for
//                  providers that force every connection through a SOCKS proxy.
//
// Per grant, its network policy decides each destination (policy.ts: resolved here, internal
// addresses refused, the checked address pinned). A CONNECT to a host one of the grant's brokered
// secrets is bound to, on 443, is intercepted: answered with a leaf certificate from the broker's
// CA, and each request inside gets the secret's header and has its value scrubbed from the answer,
// as the gateway does. Anything else is tunnelled untouched. One audit line per decision and per
// intercepted request, never a value or a header.

import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, isIP, type LookupFunction, type Socket } from "node:net";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import type { CompiledNetwork } from "../core/environments/types.js";
import type { CertificateAuthority } from "./ca.js";
import type { GrantSecret } from "./client.js";
import { forwardWithSecrets, sendJson } from "./gateway.js";
import { decide, stillAllowed, systemLookup, type ProxyLookup } from "./policy.js";

/** What the proxy needs of a live grant. */
export interface ProxyGrant {
  id: string;
  /** What the box may reach: the grant's policy now (a getter, so a replaced policy shows). */
  readonly network: CompiledNetwork;
  /** Brokered secrets, by the hosts they are bound to. */
  secrets: GrantSecret[];
  /** A secret's value (resolved by the broker). */
  value(name: string): Promise<string>;
}

export type ProxyVia = "connect" | "http" | "socks5";

export type ProxyAuditEvent =
  | { type: "proxy"; id: string; via: ProxyVia; target: string; action: "tunnel" | "intercept" | "forward" }
  | { type: "request"; id: string; name: string; host: string; method: string; path: string; status: number }
  | { type: "refused"; reason: string; path: string; id?: string };

export interface ForwardProxyOptions {
  ca: CertificateAuthority;
  /** The live grant a token opens, if any. */
  grant(token: string): Promise<ProxyGrant | undefined> | ProxyGrant | undefined;
  /** How names are resolved. Default the system resolver. Tests map names to local servers. */
  lookup?: ProxyLookup;
  /** Where an intercepted host's requests go. Default https://<host>. For tests. */
  upstream?: (host: string) => string;
  audit?: (e: ProxyAuditEvent) => void;
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

/** The grant token in a Proxy-Authorization header: Basic (the password, or a user that is a token) or Bearer. */
export function proxyToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const bearer = /^Bearer\s+(\S+)$/i.exec(header);
  if (bearer) return bearer[1];
  const basic = /^Basic\s+(\S+)$/i.exec(header);
  if (!basic) return undefined;
  const text = Buffer.from(basic[1]!, "base64").toString("utf8");
  const at = text.indexOf(":");
  const user = at < 0 ? text : text.slice(0, at);
  const pass = at < 0 ? "" : text.slice(at + 1);
  return pass || user || undefined;
}

/** `host:port` from a CONNECT line (`example.com:443`, `[2001:db8::1]:443`). */
function splitTarget(t: string): { host: string; port: number } | undefined {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:[\]]+):(\d{1,5})$/.exec(t);
  return m ? { host: m[1]!.replace(/^\[|\]$/g, ""), port: Number(m[2]) } : undefined;
}

const shown = (host: string, port: number) => `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;

export class ForwardProxy {
  private readonly lookup: ProxyLookup;
  private readonly contexts = new Map<string, SecureContext>();
  /** Serves the requests inside an intercepted tunnel. */
  private readonly inner: Server;
  private readonly tunnels = new WeakMap<object, { grant: ProxyGrant; host: string; address: string; port: number }>();
  /** Open connections per grant id (tunnels, intercepted or not, and plain-HTTP forwards in flight), to cut when its policy narrows. */
  private readonly live = new Map<string, Set<{ grant: ProxyGrant; host: string; port: number; address: string; cut: () => void }>>();

  constructor(private readonly opts: ForwardProxyOptions) {
    this.lookup = opts.lookup ?? systemLookup;
    this.inner = createHttpServer((req, res) => {
      this.intercepted(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 502, { error: "broker error", detail: err instanceof Error ? err.message : String(err) });
        else res.destroy();
      });
    });
  }

  /** A TLS context for a name or an address, from the broker's CA. */
  contextFor(host: string): SecureContext {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1");
    let c = this.contexts.get(h);
    if (!c) {
      c = createSecureContext({ key: this.opts.ca.leafKey, cert: this.opts.ca.leaf(h) });
      if (this.contexts.size > 10_000) this.contexts.clear();
      this.contexts.set(h, c);
    }
    return c;
  }

  /**
   * Holds an allowed connection under its grant until it closes. Checked again against the grant's
   * policy as it is now: a policy replaced while `decide` was resolving the name applies here.
   * Answers false (nothing kept) when that policy refuses it.
   */
  private track(grant: ProxyGrant, host: string, port: number, address: string, cut: () => void, closed: { once(ev: "close", fn: () => void): unknown }): boolean {
    if (!stillAllowed(grant.network, host, port, address)) return false;
    let set = this.live.get(grant.id);
    if (!set) this.live.set(grant.id, (set = new Set()));
    const entry = { grant, host, port, address, cut };
    set.add(entry);
    closed.once("close", () => {
      set.delete(entry);
      if (!set.size && this.live.get(grant.id) === set) this.live.delete(grant.id);
    });
    return true;
  }

  /**
   * After a grant's policy was replaced (or the grant revoked: `all`): cuts its open connections
   * that the policy now refuses. Answers how many were cut.
   */
  recheck(id: string, all = false): number {
    let n = 0;
    for (const c of [...(this.live.get(id) ?? [])]) {
      if (!all && stillAllowed(c.grant.network, c.host, c.port, c.address)) continue;
      this.refuse(all ? "grant revoked" : "no longer allowed by the grant's network policy", shown(c.host, c.port), id);
      c.cut();
      n++;
    }
    return n;
  }

  private refuse(reason: string, path: string, id?: string): void {
    this.opts.audit?.({ type: "refused", reason, path, ...(id ? { id } : {}) });
  }

  private async grantFor(header: string | undefined): Promise<ProxyGrant | undefined> {
    const token = proxyToken(header);
    return token ? await this.opts.grant(token) : undefined;
  }

  // ------------------------------------------------------------------ HTTP proxy

  /** An `http.Server`'s `connect` event. */
  async onConnect(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    socket.on("error", () => undefined);
    const answer = (status: number, text: string, extra = "") => {
      const body = `${text}\n`;
      socket.end(`HTTP/1.1 ${status} ${text}\r\n${extra}content-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    };
    const t = splitTarget(req.url ?? "");
    if (!t) {
      this.refuse("not host:port", "CONNECT");
      return answer(400, "Bad Request");
    }
    const target = shown(t.host, t.port);
    const grant = await this.grantFor(req.headers["proxy-authorization"]);
    if (!grant) {
      this.refuse("unknown or expired grant", target);
      return answer(407, "Proxy Authentication Required", 'proxy-authenticate: Basic realm="sandboxrouting"\r\n');
    }
    const d = await decide(grant.network, t.host, t.port, this.lookup);
    if (!d.ok) {
      this.refuse(d.reason, target, grant.id);
      return answer(403, "Forbidden", "x-sbr-egress: denied\r\n");
    }
    await this.open(socket, grant, t.host, t.port, d.address, "connect", head, () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"), () => answer(502, "Bad Gateway"));
  }

  /** A plain-HTTP request with an absolute URI (`GET http://host/path`). Answers whether it was one. */
  async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let u: URL;
    try {
      u = new URL(req.url ?? "");
    } catch {
      return sendJson(res, 400, { error: "not an absolute URI" });
    }
    if (u.protocol !== "http:") return sendJson(res, 400, { error: "send https:// through CONNECT" });
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = Number(u.port || 80);
    const target = shown(host, port);
    const grant = await this.grantFor(req.headers["proxy-authorization"]);
    if (!grant) {
      this.refuse("unknown or expired grant", target);
      req.resume();
      res.writeHead(407, { "proxy-authenticate": 'Basic realm="sandboxrouting"', "content-type": "application/json" }).end(JSON.stringify({ error: "proxy authentication required" }));
      return;
    }
    const d = await decide(grant.network, host, port, this.lookup);
    if (!d.ok) {
      this.refuse(d.reason, target, grant.id);
      req.resume();
      res.writeHead(403, { "x-sbr-egress": "denied", "content-type": "application/json" }).end(JSON.stringify({ error: `blocked by the sandbox's network policy: ${d.reason}` }));
      return;
    }
    // In the clear: no brokered secret is added here (it would cross the network unencrypted).
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    const up = httpRequest({ host: d.address, port, method: req.method, path: `${u.pathname}${u.search}`, headers });
    if (!this.track(grant, host, port, d.address, () => (up.destroy(), res.destroy()), res)) {
      up.destroy();
      this.refuse("no longer allowed by the grant's network policy", target, grant.id);
      req.resume();
      res.writeHead(403, { "x-sbr-egress": "denied", "content-type": "application/json" }).end(JSON.stringify({ error: "blocked by the sandbox's network policy" }));
      return;
    }
    this.opts.audit?.({ type: "proxy", id: grant.id, via: "http", target, action: "forward" });
    res.on("close", () => up.destroy());
    up.on("response", (r) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
      res.writeHead(r.statusCode ?? 502, r.statusMessage, out);
      r.pipe(res);
    });
    up.on("error", (err) => {
      if (!res.headersSent) sendJson(res, 502, { error: `upstream ${target}: ${err.message}` });
      else res.destroy();
    });
    req.pipe(up);
  }

  // ------------------------------------------------------------------ SOCKS5

  /** A connection whose first byte was 5 (SOCKS version 5). */
  async onSocks(socket: Socket): Promise<void> {
    socket.on("error", () => undefined);
    const read = reader(socket);
    try {
      const [ver, nmethods] = await read(2);
      if (ver !== 5) return void socket.destroy();
      const methods = await read(nmethods!);
      if (!methods.includes(2)) {
        this.refuse("SOCKS5 without username/password authentication", "socks5");
        return void socket.end(Buffer.from([5, 0xff]));
      }
      socket.write(Buffer.from([5, 2]));
      const [aver, ulen] = await read(2);
      if (aver !== 1) return void socket.destroy();
      const user = (await read(ulen!)).toString("utf8");
      const [plen] = await read(1);
      const pass = (await read(plen!)).toString("utf8");
      const grant = await this.opts.grant(pass || user);
      if (!grant) {
        this.refuse("unknown or expired grant", "socks5");
        return void socket.end(Buffer.from([1, 1]));
      }
      socket.write(Buffer.from([1, 0]));
      const [rver, cmd, , atyp] = await read(4);
      if (rver !== 5) return void socket.destroy();
      let host: string;
      if (atyp === 1) host = [...(await read(4))].join(".");
      else if (atyp === 3) host = (await read((await read(1))[0]!)).toString("utf8");
      else if (atyp === 4) {
        const b = await read(16);
        // The URL parser writes it canonically (RFC 5952).
        host = new URL(`http://[${Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(":")}]`).hostname.replace(/^\[|\]$/g, "");
      } else return void socket.end(socksReply(8));
      const port = (await read(2)).readUInt16BE(0);
      const target = shown(host, port);
      if (cmd !== 1) {
        this.refuse("SOCKS5 command other than CONNECT", target, grant.id);
        return void socket.end(socksReply(7));
      }
      const d = await decide(grant.network, host, port, this.lookup);
      if (!d.ok) {
        this.refuse(d.reason, target, grant.id);
        return void socket.end(socksReply(2));
      }
      await this.open(socket, grant, host.replace(/^\[|\]$/g, "").toLowerCase(), port, d.address, "socks5", read.rest(), () => socket.write(socksReply(0)), () => socket.end(socksReply(5)));
    } catch {
      socket.destroy();
    }
  }

  // ------------------------------------------------------------------ tunnels

  /** Opens an allowed tunnel: intercepted when a brokered secret is bound to the host (on 443), else straight through. */
  private async open(socket: Socket, grant: ProxyGrant, host: string, port: number, address: string, via: ProxyVia, head: Buffer, ok: () => void, fail: () => void): Promise<void> {
    const target = shown(host, port);
    const bound = port === 443 && !isIP(host) && grant.secrets.some((s) => s.hosts.includes(host));
    if (!this.track(grant, host, port, address, () => socket.destroy(), socket)) {
      this.refuse("no longer allowed by the grant's network policy", target, grant.id);
      return fail();
    }
    if (bound) {
      this.opts.audit?.({ type: "proxy", id: grant.id, via, target, action: "intercept" });
      ok();
      const tls = new TLSSocket(socket, { isServer: true, secureContext: this.contextFor(host), ALPNProtocols: ["http/1.1"] });
      tls.on("error", () => socket.destroy());
      this.tunnels.set(tls, { grant, host, address, port });
      if (head.length) socket.unshift(head);
      this.inner.emit("connection", tls);
      return;
    }
    const up = netConnect({ host: address, port });
    let opened = false;
    up.on("connect", () => {
      opened = true;
      this.opts.audit?.({ type: "proxy", id: grant.id, via, target, action: "tunnel" });
      ok();
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", (err) => {
      if (opened) socket.destroy();
      else {
        this.refuse(`upstream ${target}: ${err.message}`, target, grant.id);
        fail();
      }
    });
    socket.on("close", () => up.destroy());
  }

  /** A request inside an intercepted tunnel: the bound secrets' headers added, their values scrubbed from the answer. */
  private async intercepted(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const t = this.tunnels.get(req.socket);
    if (!t) return sendJson(res, 400, { error: "not an intercepted tunnel" });
    const path = req.url ?? "/";
    // Origin form only (a path): an absolute URI would be sent to the bound host as it is, with the
    // secret's header, and a server or CDN in front of it may route by that URI's authority (RFC 9112
    // says to) to a host the secret isn't bound to.
    if (!path.startsWith("/") && !(path === "*" && req.method === "OPTIONS")) {
      this.refuse("an intercepted request must give a path, not an absolute URI", `${shown(t.host, t.port)} ${path.split("?")[0]!.slice(0, 200)}`, t.grant.id);
      req.resume();
      return sendJson(res, 400, { error: "send the request with a path (origin form): an absolute URI isn't forwarded here" });
    }
    const bound = t.grant.secrets.filter((s) => s.hosts.includes(t.host));
    const injections = await Promise.all(bound.map(async (secret) => ({ secret, value: await t.grant.value(secret.name) })));
    // The address the policy checked, not a second lookup.
    const pinned: LookupFunction = (_name, options, cb) => {
      const family = isIP(t.address);
      if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: t.address, family }]);
      else cb(null, t.address, family);
    };
    const status = await forwardWithSecrets(req, res, t.host, injections, path, { lookup: pinned, port: t.port, ...(this.opts.upstream ? { upstream: this.opts.upstream } : {}) });
    for (const s of bound) this.opts.audit?.({ type: "request", id: t.grant.id, name: s.name, host: t.host, method: req.method ?? "GET", path: path.split("?")[0]!, status });
  }

  close(): void {
    this.inner.closeAllConnections?.();
  }
}

function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

/** Reads exact byte counts from a socket; `rest()` hands back what was read past the last one. */
function reader(socket: Socket): ((n: number) => Promise<Buffer>) & { rest(): Buffer } {
  let buf: Buffer = Buffer.alloc(0);
  let want: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | undefined;
  let ended = false;
  const pump = () => {
    if (want && buf.length >= want.n) {
      const out = buf.subarray(0, want.n);
      buf = buf.subarray(want.n);
      const w = want;
      want = undefined;
      w.resolve(out);
    } else if (want && ended) {
      const w = want;
      want = undefined;
      w.reject(new Error("closed"));
    }
  };
  const onData = (c: Buffer) => {
    buf = Buffer.concat([buf, c]);
    if (buf.length > 1024) socket.destroy();
    pump();
  };
  socket.on("data", onData);
  socket.on("end", () => {
    ended = true;
    pump();
  });
  socket.on("close", () => {
    ended = true;
    pump();
  });
  const read = ((n: number) =>
    new Promise<Buffer>((resolve, reject) => {
      want = { n, resolve, reject };
      pump();
    })) as ((n: number) => Promise<Buffer>) & { rest(): Buffer };
  read.rest = () => {
    socket.off("data", onData);
    socket.pause();
    const r = buf;
    buf = Buffer.alloc(0);
    return r;
  };
  return read;
}
