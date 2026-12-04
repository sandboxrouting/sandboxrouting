// The broker: holds brokered secrets for live sandboxes and adds them to requests on the way
// out, so a sandbox only ever holds a placeholder. Two faces on one port:
//
//   Admin API (Bearer the admin token): the router grants a sandbox its secrets at create,
//     extends the grant with the sandbox's deadline, and revokes it at kill.
//       POST   /v1/grants        { id, expiresAt, secrets: [...] } → 201 { id, token, expiresAt }
//       PATCH  /v1/grants/:id    { expiresAt }                     → 200
//       DELETE /v1/grants/:id                                       → 204
//       GET    /healthz                                             → 200
//
//   Gateway: /g/<token>/<NAME>/<path> forwards to https://<first host of NAME><path> with NAME's
//     header set to its value, and swaps the value back to the placeholder in the response. The
//     sandbox's SDK reaches it through a base-URL variable (OPENAI_BASE_URL and the like).
//
// References (op://…) are resolved here, through the broker's own Secrets, so where the router
// runs never sees the value unless config says `resolve: "router"`. See docs/brokered-secrets.md.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { headerValue } from "../core/secrets/bindings.js";
import { isSecretRef } from "../core/secrets/types.js";
import type { Secrets } from "../core/secrets/index.js";
import { scrubStream, scrubText, type Swap } from "./scrub.js";
import type { BrokerClient, GrantRequest, GrantSecret } from "./client.js";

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
}

export type AuditEvent =
  | { type: "grant"; id: string; names: string[]; expiresAt: number }
  | { type: "extend"; id: string; expiresAt: number }
  | { type: "revoke"; id: string }
  | { type: "request"; id: string; name: string; host: string; method: string; path: string; status: number }
  | { type: "refused"; reason: string; path: string };

interface Grant {
  id: string;
  tokenHash: string;
  expiresAt: number;
  secrets: Map<string, GrantSecret>;
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const MAX_ADMIN_BODY = 1 << 20;
const KEEP_EXPIRED_MS = 7 * 24 * 3600_000;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class Broker {
  private readonly grants = new Map<string, Grant>();
  private readonly byToken = new Map<string, string>();
  private readonly now: () => number;
  private server?: Server;
  private sweepTimer?: NodeJS.Timeout;
  private readonly adminHash: Buffer;
  url = "";

  constructor(private readonly opts: BrokerOptions) {
    if (!opts.adminToken || opts.adminToken.length < 16) throw new Error("the broker's admin token must be at least 16 characters");
    this.adminHash = Buffer.from(hash(opts.adminToken), "hex");
    this.now = opts.now ?? Date.now;
  }

  /** Starts listening. Default 127.0.0.1 on a free port; the URL is in `url`. */
  async listen(port = 0, host = "127.0.0.1"): Promise<string> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) send(res, 502, { error: "broker error", detail: err instanceof Error ? err.message : String(err) });
        else res.destroy();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
    this.server = server;
    const addr = server.address() as AddressInfo;
    const shown = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
    this.url = (this.opts.publicUrl ?? `http://${shown === "0.0.0.0" ? "127.0.0.1" : shown}:${addr.port}`).replace(/\/+$/, "");
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
    return this.url;
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    const s = this.server;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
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
    this.revoke(req.id, true);
    const token = `sbr_gt_${randomBytes(24).toString("base64url")}`;
    const g: Grant = { id: req.id, tokenHash: hash(token), expiresAt: req.expiresAt, secrets: new Map(req.secrets.map((s) => [s.name, s])) };
    this.grants.set(g.id, g);
    this.byToken.set(g.tokenHash, g.id);
    this.opts.audit?.({ type: "grant", id: g.id, names: [...g.secrets.keys()], expiresAt: g.expiresAt });
    return { id: g.id, token, expiresAt: g.expiresAt };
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
    if (path.startsWith("/g/")) return this.gateway(req, res, path);
    if (path === "/healthz") return send(res, 200, { ok: true });
    if (!path.startsWith("/v1/")) return send(res, 404, { error: "not found" });
    if (!this.admin(req)) return send(res, 401, { error: "admin token required" });
    try {
      if (req.method === "POST" && path === "/v1/grants") {
        const body = (await readJson(req)) as GrantRequest;
        return send(res, 201, await this.grant(body));
      }
      const m = /^\/v1\/grants\/([^/?]+)$/.exec(path);
      if (m) {
        const id = decodeURIComponent(m[1]!);
        if (req.method === "DELETE") {
          this.revoke(id);
          res.writeHead(204).end();
          return;
        }
        if (req.method === "PATCH") {
          const body = (await readJson(req)) as { expiresAt?: unknown };
          if (typeof body.expiresAt !== "number" || !Number.isFinite(body.expiresAt)) throw new BrokerError(400, "expiresAt must be a time in ms");
          if (!this.extend(id, body.expiresAt)) throw new BrokerError(404, `no grant ${id}`);
          return send(res, 200, { id, expiresAt: body.expiresAt });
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
    const m = /^\/g\/([^/]+)\/([A-Za-z_][A-Za-z0-9_]*)(\/[^]*)?$/.exec(path);
    const refuse = (status: number, reason: string) => {
      this.opts.audit?.({ type: "refused", reason, path: redact(path) });
      req.resume();
      send(res, status, { error: reason });
    };
    if (!m) return refuse(404, "not a gateway path (/g/<grant>/<NAME>/…)");
    const id = this.byToken.get(hash(m[1]!));
    const g = id === undefined ? undefined : this.grants.get(id);
    if (!g || g.expiresAt <= this.now()) return refuse(403, "unknown or expired grant");
    const name = m[2]!;
    const s = g.secrets.get(name);
    if (!s) return refuse(404, `${name} isn't brokered for this sandbox`);
    const value = (await this.values([s])).get(name)!;
    const rest = m[3] ?? "/";
    const host = s.hosts[0]!;
    const target = new URL(this.opts.upstream?.(host) ?? `https://${host}`);

    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP.has(k) || k.startsWith("x-forwarded-")) continue;
      headers[k] = v;
    }
    headers["host"] = host;
    // Swapping a value back in a compressed body can't work: ask for none.
    headers["accept-encoding"] = "identity";
    headers[s.header.toLowerCase()] = headerValue(s, value);
    const swaps: Swap[] = [{ from: value, to: s.placeholder }];

    const open = target.protocol === "http:" ? httpRequest : httpsRequest;
    const upstream = open({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      // `rest` is only ever a path on the fixed host: the URL above decides where it goes.
      path: rest,
      method: req.method,
      headers,
      servername: host,
    });
    await new Promise<void>((resolve) => {
      upstream.on("response", (up) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(up.headers)) {
          if (v === undefined || HOP.has(k) || k === "content-length") continue;
          out[k] = Array.isArray(v) ? v.map((x) => scrubText(x, swaps)) : scrubText(v, swaps);
        }
        res.writeHead(up.statusCode ?? 502, up.statusMessage, out);
        up.pipe(scrubStream(swaps)).pipe(res);
        res.on("close", resolve);
        this.opts.audit?.({ type: "request", id: g.id, name, host, method: req.method ?? "GET", path: rest.split("?")[0]!, status: up.statusCode ?? 0 });
      });
      upstream.on("error", (err) => {
        if (!res.headersSent) sendJson(res, 502, { error: `upstream ${host}: ${err.message}` });
        else res.destroy();
        resolve();
      });
      req.pipe(upstream);
    });
  }
}

class BrokerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function checkGrant(req: GrantRequest): void {
  if (!req || typeof req !== "object") throw new BrokerError(400, "a grant is an object");
  if (typeof req.id !== "string" || !ID.test(req.id)) throw new BrokerError(400, "id must be 1 to 200 letters, digits, '.', '_', ':' or '-'");
  if (typeof req.expiresAt !== "number" || !Number.isFinite(req.expiresAt)) throw new BrokerError(400, "expiresAt must be a time in ms");
  if (!Array.isArray(req.secrets) || !req.secrets.length) throw new BrokerError(400, "secrets must be a non-empty list");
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

/** The grant token in a path, hidden for logs. */
function redact(path: string): string {
  return path.replace(/^\/g\/[^/]+/, "/g/…").split("?")[0]!;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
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
}
