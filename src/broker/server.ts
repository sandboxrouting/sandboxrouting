// The broker: holds brokered secrets for live sandboxes and adds them to requests on the way
// out, so a sandbox only ever holds a placeholder. Two faces on one port:
//
//   Admin API (Bearer the admin token): the router grants a sandbox its secrets at create,
//     extends the grant with the sandbox's deadline, and revokes it at kill.
//       POST   /v1/grants        { id, expiresAt, secrets: [...] } → 201 { id, token, expiresAt }
//       PATCH  /v1/grants/:id    { expiresAt?, network? }          → 200
//       DELETE /v1/grants/:id                                       → 204
//       GET    /v1/grants/:id/credential  → 200 { id, token, expiresAt }: a live grant made
//              `readable` (404 revoked or unknown, 410 expired, 409 not readable); audited
//       GET    /v1/capabilities  → { gateway, proxy?: { url, socks5, ca } }
//       GET    /healthz                                             → 200
//
//   A grant may carry `network` (a compiled network policy, entries as text) and `proxy`: the box
//   then reaches the outside through the broker's forward proxy (proxy.ts) on the same port, as an
//   HTTP proxy (TLS or not; CONNECT, or plain HTTP) or SOCKS5, with its grant token as the
//   password. The first byte of a connection says which: 5 is SOCKS5, 0x16 a TLS handshake (with a
//   certificate from the broker's CA, whatever name the box used), anything else plain HTTP.
//
//   Gateway: /g/<token>/<NAME>/<path> forwards to https://<first host of NAME><path> with NAME's
//     header set to its value, and swaps the value back to the placeholder in the response. The
//     sandbox's SDK reaches it through a base-URL variable (OPENAI_BASE_URL and the like).
//
// References (op://…) are resolved here, through the broker's own Secrets, so where the router
// runs never sees the value unless config says `resolve: "router"`. See docs/brokered-secrets.md.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, isIP, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { isSecretRef } from "../core/secrets/types.js";
import { SandboxRouterError } from "../core/errors.js";
import type { Secrets } from "../core/secrets/index.js";
import type { CompiledNetwork } from "../core/environments/types.js";
import { forwardGateway, parseGatewayPath, redactGatewayPath, sendJson } from "./gateway.js";
import { CertificateAuthority, type CaMaterial } from "./ca.js";
import { ForwardProxy, type ProxyAuditEvent } from "./proxy.js";
import { fromWireNetwork, wireNetworkProblem, type ProxyLookup, type WireNetwork } from "./policy.js";
import type { BrokerCapabilities, BrokerClient, GrantRequest, GrantSecret, ProxyInfo } from "./client.js";

export interface BrokerOptions {
  /** Bearer token the admin API requires. */
  adminToken: string;
  /** Resolves `ref` secrets. Without it, grants must carry values. */
  secrets?: Secrets;
  /** Where the gateway forwards a host's requests. Default `https://<host>`. For tests. */
  upstream?: (host: string) => string;
  /** One line per gateway request and grant change: never a value. */
  audit?: (event: AuditEvent) => void;
  now?: () => number;
  /** The URL sandboxes use, when it isn't the address the broker listens on (a proxy, a public name). */
  publicUrl?: string;
  /**
   * The forward proxy, on the broker's port: off without it. `ca` signs intercepted hosts' and the
   * proxy's own certificates (`loadOrCreateCa` keeps one on disk). `url` is the proxy as boxes
   * reach it; default `https://<the address it listens on>`. `lookup` resolves names (tests).
   */
  proxy?: { ca: CaMaterial; url?: string; lookup?: ProxyLookup };
}

export type AuditEvent =
  | { type: "grant"; id: string; names: string[]; expiresAt: number; network?: CompiledNetwork["mode"]; proxy?: true }
  | { type: "extend"; id: string; expiresAt: number }
  | { type: "network"; id: string; mode: CompiledNetwork["mode"] }
  | { type: "revoke"; id: string }
  | { type: "credential"; id: string }
  | { type: "request"; id: string; name: string; host: string; method: string; path: string; status: number }
  | ProxyAuditEvent;

interface Grant {
  id: string;
  tokenHash: string;
  expiresAt: number;
  secrets: Map<string, GrantSecret>;
  /** For the forward proxy: what the box may reach. Absent: the grant can't use the proxy. */
  network?: CompiledNetwork;
  /** The box's credential, kept (in memory, as everything here) only for a grant made `readable`. */
  token?: string;
}

const MAX_ADMIN_BODY = 1 << 20;
/** What a revoked grant's open connections are checked against: nothing. */
const NO_NETWORK: CompiledNetwork = { mode: "none", allow: [], deny: [], dns: false };
const KEEP_EXPIRED_MS = 7 * 24 * 3600_000;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class Broker {
  private readonly grants = new Map<string, Grant>();
  private readonly byToken = new Map<string, string>();
  private readonly now: () => number;
  private server?: Server;
  private front?: NetServer;
  private readonly sockets = new Set<Socket>();
  private sweepTimer?: NodeJS.Timeout;
  private readonly adminHash: Buffer;
  private readonly ca?: CertificateAuthority;
  private readonly forward?: ForwardProxy;
  url = "";
  /** The forward proxy as boxes reach it, once listening (empty without one). */
  proxyUrl = "";

  constructor(private readonly opts: BrokerOptions) {
    if (!opts.adminToken || opts.adminToken.length < 16) throw new Error("the broker's admin token must be at least 16 characters");
    this.adminHash = Buffer.from(hash(opts.adminToken), "hex");
    this.now = opts.now ?? Date.now;
    if (opts.proxy) {
      this.ca = new CertificateAuthority(opts.proxy.ca, this.now);
      this.forward = new ForwardProxy({
        ca: this.ca,
        grant: (token) => this.proxyGrant(token),
        ...(opts.proxy.lookup ? { lookup: opts.proxy.lookup } : {}),
        ...(opts.upstream ? { upstream: opts.upstream } : {}),
        ...(opts.audit ? { audit: opts.audit } : {}),
      });
    }
  }

  /** The CA certificate (PEM) boxes trust for the forward proxy, when the broker runs one. */
  get caCert(): string | undefined {
    return this.ca?.cert;
  }

  /** Starts listening. Default 127.0.0.1 on a free port; the URL is in `url`. */
  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) send(res, 502, { error: "broker error", detail: err instanceof Error ? err.message : String(err) });
        else res.destroy();
      });
    });
    const forward = this.forward;
    if (forward) server.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => void forward.onConnect(req, socket, head).catch(() => socket.destroy()));
    // One port for everything: the first byte says SOCKS5, TLS, or plain HTTP.
    const front = createNetServer((sock) => {
      this.sockets.add(sock);
      sock.on("close", () => this.sockets.delete(sock));
      sock.on("error", () => undefined);
      const onReadable = () => {
        const chunk = sock.read() as Buffer | null;
        if (!chunk) return;
        sock.off("readable", onReadable);
        sock.unshift(chunk);
        if (chunk[0] === 0x05 && forward) return void forward.onSocks(sock);
        if (chunk[0] === 0x16 && forward) {
          // No SNI (a client dialing an address): the address in the proxy URL, when it names one
          // (it may be a public address the local one is mapped to), else the one dialed here.
          const named = this.proxyUrl ? new URL(this.proxyUrl).hostname.replace(/^\[|\]$/g, "") : "";
          const local = isIP(named) ? named : (sock.localAddress ?? "127.0.0.1");
          const tls = new TLSSocket(sock, {
            isServer: true,
            secureContext: forward.contextFor(local),
            SNICallback: (name, cb) => cb(null, forward.contextFor(name)),
            ALPNProtocols: ["http/1.1"],
          });
          tls.on("error", () => sock.destroy());
          return void server.emit("connection", tls);
        }
        server.emit("connection", sock);
      };
      sock.on("readable", onReadable);
    });
    await new Promise<void>((resolve, reject) => {
      front.once("error", reject);
      front.listen(port, host, () => resolve());
    });
    this.server = server;
    this.front = front;
    const addr = front.address() as AddressInfo;
    const shown = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
    const local = shown === "0.0.0.0" ? "127.0.0.1" : shown === "[::]" ? "[::1]" : shown;
    this.url = (this.opts.publicUrl ?? `http://${local}:${addr.port}`).replace(/\/+$/, "");
    if (forward) this.proxyUrl = (this.opts.proxy?.url ?? `https://${local}:${addr.port}`).replace(/\/+$/, "");
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
    return this.url;
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    const f = this.front;
    if (!f) return;
    this.server?.closeAllConnections?.();
    this.forward?.close();
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => f.close(() => resolve()));
  }

  /** What this broker serves, as its admin API answers it. */
  capabilities(): BrokerCapabilities {
    return { gateway: true, ...(this.ca && this.proxyUrl ? { proxy: { url: this.proxyUrl, socks5: true, ca: this.ca.cert } } : {}) };
  }

  /** The live grant a proxy credential opens, when it may use the proxy. */
  private proxyGrant(token: string) {
    const id = this.byToken.get(hash(token));
    const g = id === undefined ? undefined : this.grants.get(id);
    if (!g || g.expiresAt <= this.now() || !g.network) return undefined;
    return {
      id: g.id,
      // Live: a policy replaced later is what an open connection is checked against.
      get network() {
        return g.network ?? NO_NETWORK;
      },
      secrets: [...g.secrets.values()],
      value: async (name: string) => (await this.values([g.secrets.get(name)!])).get(name)!,
    };
  }

  /** Whether it can read references itself (it has a secret resolver). */
  get resolves(): boolean {
    return this.opts.secrets !== undefined;
  }

  /** How many grants are live. */
  get size(): number {
    return this.grants.size;
  }

  // ------------------------------------------------------------------ grants

  /** Grants a sandbox its secrets. Resolves references now, so a bad one fails the create. */
  async grant(req: GrantRequest): Promise<{ id: string; token: string; expiresAt: number }> {
    checkGrant(req);
    await this.values(req.secrets);
    const network = grantNetwork(req);
    if (network && !this.forward) throw new BrokerError(400, "this broker doesn't run the forward proxy (start it with a CA)");
    this.revoke(req.id, true);
    const token = `sbr_gt_${randomBytes(24).toString("base64url")}`;
    const g: Grant = {
      id: req.id,
      tokenHash: hash(token),
      expiresAt: req.expiresAt,
      secrets: new Map(req.secrets.map((s) => [s.name, s])),
      ...(network ? { network } : {}),
      ...(req.readable ? { token } : {}),
    };
    this.grants.set(g.id, g);
    this.byToken.set(g.tokenHash, g.id);
    this.opts.audit?.({ type: "grant", id: g.id, names: [...g.secrets.keys()], expiresAt: g.expiresAt, ...(network ? { network: network.mode, proxy: true as const } : {}) });
    return { id: g.id, token, expiresAt: g.expiresAt };
  }

  /** Replaces a grant's network policy: it applies to the next connection, and open ones it refuses are cut. */
  setNetwork(id: string, network: WireNetwork): boolean {
    const problem = wireNetworkProblem(network);
    if (problem) throw new BrokerError(400, problem);
    const g = this.grants.get(id);
    if (!g) return false;
    if (!g.network) throw new BrokerError(409, `grant ${id} isn't for the forward proxy`);
    g.network = fromWireNetwork(network);
    this.opts.audit?.({ type: "network", id, mode: g.network.mode });
    this.forward?.recheck(id);
    return true;
  }

  /**
   * A live grant's box-side credential, for a router that reconnects to a box whose variables go
   * with every command. Only a grant made `readable`; refused once it is revoked or past its
   * deadline. One audit line either way, never the token.
   */
  credential(id: string): { id: string; token: string; expiresAt: number } {
    const g = this.grants.get(id);
    const refuse = (status: number, reason: string): never => {
      this.opts.audit?.({ type: "refused", reason, path: `/v1/grants/${id}/credential`, id });
      throw new BrokerError(status, reason);
    };
    if (!g) return refuse(404, `no grant ${id}: revoked, or never made`);
    if (g.expiresAt <= this.now()) return refuse(410, `grant ${id} has expired`);
    if (!g.token) return refuse(409, `grant ${id} wasn't made readable`);
    this.opts.audit?.({ type: "credential", id });
    return { id, token: g.token, expiresAt: g.expiresAt };
  }

  extend(id: string, expiresAt: number): boolean {
    const g = this.grants.get(id);
    if (!g) return false;
    g.expiresAt = expiresAt;
    this.opts.audit?.({ type: "extend", id, expiresAt });
    return true;
  }

  revoke(id: string, quiet = false): boolean {
    const g = this.grants.get(id);
    if (!g) return false;
    this.grants.delete(id);
    this.byToken.delete(g.tokenHash);
    // The grant's object goes, so its live policy reads as `none`: every open connection is cut.
    g.network &&= NO_NETWORK;
    this.forward?.recheck(id, true);
    if (!quiet) this.opts.audit?.({ type: "revoke", id });
    return true;
  }

  /**
   * Forgets grants a week past their deadline. An expired grant already refuses requests; it is
   * kept that long so a paused sandbox that resumes (the router extends it) still has it.
   */
  private sweep(): void {
    const cutoff = this.now() - KEEP_EXPIRED_MS;
    for (const g of [...this.grants.values()]) if (g.expiresAt <= cutoff) this.revoke(g.id, true);
  }

  /** Values for a grant's secrets: given ones as they are, references through `secrets`. */
  private async values(list: GrantSecret[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const refs = list.filter((s) => s.value === undefined);
    if (refs.length) {
      if (!this.opts.secrets) throw new BrokerError(400, "this broker can't resolve references (no secret resolver); send values");
      for (const s of refs) {
        try {
          this.opts.secrets.checkRef(s.name, s.ref!);
        } catch (err) {
          throw new BrokerError(403, err instanceof Error ? err.message : String(err));
        }
      }
      const got = await this.opts.secrets.resolve(refs.map((s) => s.ref!));
      for (const s of refs) {
        const r = got.get(s.ref!)!;
        if ("error" in r) throw new BrokerError(r.error.kind === "rate_limit" ? 429 : 424, `${s.name} from 1Password (${s.ref}): ${r.error.message}`);
        out.set(s.name, r.value);
      }
    }
    for (const s of list) if (s.value !== undefined) out.set(s.name, s.value);
    return out;
  }

  // ------------------------------------------------------------------ http

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? "/";
    if (this.forward && /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return this.forward.onRequest(req, res);
    if (path.startsWith("/g/")) return this.gateway(req, res, path);
    if (path === "/healthz") return send(res, 200, { ok: true });
    if (!path.startsWith("/v1/")) return send(res, 404, { error: "not found" });
    if (!this.admin(req)) return send(res, 401, { error: "admin token required" });
    try {
      if (req.method === "GET" && path === "/v1/capabilities") return send(res, 200, this.capabilities());
      if (req.method === "POST" && path === "/v1/grants") {
        const body = (await readJson(req)) as GrantRequest;
        return send(res, 201, await this.grant(body));
      }
      const c = /^\/v1\/grants\/([^/?]+)\/credential$/.exec(path);
      if (c && req.method === "GET") return send(res, 200, this.credential(decodeURIComponent(c[1]!)));
      const m = /^\/v1\/grants\/([^/?]+)$/.exec(path);
      if (m) {
        const id = decodeURIComponent(m[1]!);
        if (req.method === "DELETE") {
          this.revoke(id);
          res.writeHead(204).end();
          return;
        }
        if (req.method === "PATCH") {
          const body = (await readJson(req)) as { expiresAt?: unknown; network?: unknown };
          if (body.expiresAt === undefined && body.network === undefined) throw new BrokerError(400, "give expiresAt or network");
          if (body.expiresAt !== undefined && (typeof body.expiresAt !== "number" || !Number.isFinite(body.expiresAt))) throw new BrokerError(400, "expiresAt must be a time in ms");
          if (body.network !== undefined && !this.setNetwork(id, body.network as WireNetwork)) throw new BrokerError(404, `no grant ${id}`);
          if (typeof body.expiresAt === "number" && !this.extend(id, body.expiresAt)) throw new BrokerError(404, `no grant ${id}`);
          return send(res, 200, { id, ...(typeof body.expiresAt === "number" ? { expiresAt: body.expiresAt } : {}) });
        }
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof BrokerError) return send(res, err.status, { error: err.message });
      throw err;
    }
  }

  private admin(req: IncomingMessage): boolean {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return false;
    return timingSafeEqual(Buffer.from(hash(m[1]!), "hex"), this.adminHash);
  }

  private async gateway(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const refuse = (status: number, reason: string) => {
      this.opts.audit?.({ type: "refused", reason, path: redactGatewayPath(path) });
      req.resume();
      send(res, status, { error: reason });
    };
    const p = parseGatewayPath(path);
    if (!p) return refuse(404, "not a gateway path (/g/<grant>/<NAME>/…)");
    const id = this.byToken.get(hash(p.token));
    const g = id === undefined ? undefined : this.grants.get(id);
    if (!g || g.expiresAt <= this.now()) return refuse(403, "unknown or expired grant");
    const s = g.secrets.get(p.name);
    if (!s) return refuse(404, `${p.name} isn't brokered for this sandbox`);
    const value = (await this.values([s])).get(p.name)!;
    const status = await forwardGateway(req, res, s, value, p.rest, this.opts.upstream ? { upstream: this.opts.upstream } : {});
    this.opts.audit?.({ type: "request", id: g.id, name: p.name, host: s.hosts[0]!, method: req.method ?? "GET", path: p.rest.split("?")[0]!, status });
  }
}

export class BrokerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Checks a grant request's shape; throws BrokerError (400) naming the first problem. */
export function checkGrant(req: GrantRequest): void {
  if (!req || typeof req !== "object") throw new BrokerError(400, "a grant is an object");
  if (typeof req.id !== "string" || !ID.test(req.id)) throw new BrokerError(400, "id must be 1 to 200 letters, digits, '.', '_', ':' or '-'");
  if (typeof req.expiresAt !== "number" || !Number.isFinite(req.expiresAt)) throw new BrokerError(400, "expiresAt must be a time in ms");
  if (req.proxy !== undefined && typeof req.proxy !== "boolean") throw new BrokerError(400, "proxy must be true or false");
  if (req.readable !== undefined && typeof req.readable !== "boolean") throw new BrokerError(400, "readable must be true or false");
  if (req.network !== undefined) {
    const problem = wireNetworkProblem(req.network);
    if (problem) throw new BrokerError(400, problem);
  }
  const forProxy = req.proxy === true || req.network !== undefined;
  if (!Array.isArray(req.secrets) || (!req.secrets.length && !forProxy)) throw new BrokerError(400, "secrets must be a non-empty list (or the grant is for the forward proxy: network or proxy)");
  for (const s of req.secrets) {
    if (!s || typeof s.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.name)) throw new BrokerError(400, "each secret needs a variable name");
    if ((s.ref === undefined) === (s.value === undefined)) throw new BrokerError(400, `${s.name}: give exactly one of ref or value`);
    if (s.ref !== undefined && !isSecretRef(s.ref)) throw new BrokerError(400, `${s.name}: ref must be op://…`);
    if (!Array.isArray(s.hosts) || !s.hosts.length || s.hosts.some((h) => typeof h !== "string" || !/^[a-z0-9.-]+$/.test(h))) throw new BrokerError(400, `${s.name}: hosts must be host names`);
    if (typeof s.header !== "string" || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(s.header)) throw new BrokerError(400, `${s.name}: header must be a header name`);
    if (typeof s.format !== "string" || !s.format.includes("{value}") || /[\r\n]/.test(s.format)) throw new BrokerError(400, `${s.name}: format must contain {value}`);
    if (typeof s.placeholder !== "string" || s.placeholder.length < 12) throw new BrokerError(400, `${s.name}: placeholder must be at least 12 characters`);
  }
}

/** A grant request's network policy, compiled: its own, or open (internal addresses still refused) for `proxy` alone. */
export function grantNetwork(req: GrantRequest): CompiledNetwork | undefined {
  if (req.network) return fromWireNetwork(req.network);
  if (req.proxy) return fromWireNetwork({ mode: "open", allow: [], deny: [], dns: true });
  return undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_ADMIN_BODY) throw new BrokerError(413, "body too large");
    parts.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new BrokerError(400, "body must be JSON");
  }
}

/** A client for a broker in this process: what tests and `sbr serve --broker` use. */
export class LocalBrokerClient implements BrokerClient {
  constructor(readonly broker: Broker) {}
  get url(): string {
    return this.broker.url;
  }
  get resolves(): boolean {
    return this.broker.resolves;
  }
  grant(req: GrantRequest) {
    return this.broker.grant(req).then(({ token }) => ({ token }));
  }
  async extend(id: string, expiresAt: number): Promise<void> {
    this.broker.extend(id, expiresAt);
  }
  async revoke(id: string): Promise<void> {
    this.broker.revoke(id);
  }
  get proxy(): { url: string } | undefined {
    return this.broker.proxyUrl ? { url: this.broker.proxyUrl } : undefined;
  }
  async proxyInfo(): Promise<ProxyInfo> {
    const c = this.broker.capabilities().proxy;
    if (!c) throw new Error("this broker doesn't run the forward proxy");
    return { url: c.url, ca: c.ca };
  }
  async setNetwork(id: string, network: WireNetwork): Promise<void> {
    if (!this.broker.setNetwork(id, network)) throw new BrokerError(404, `no grant ${id}`);
  }
  async credential(id: string): Promise<{ token: string }> {
    try {
      return { token: this.broker.credential(id).token };
    } catch (err) {
      if (err instanceof BrokerError) throw new SandboxRouterError("invalid", `broker: ${err.message}`);
      throw err;
    }
  }
}
