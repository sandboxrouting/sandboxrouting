// The hosted broker's HTTP service: the gateway that adds brokered secrets to sandboxes' requests
// (broker.sandboxrouting.com). The hosted router writes the grants; this service only reads them.
//
//   /g/<token>/<NAME>/<path>   forwards to https://<NAME's first host><path> with NAME's header
//                              set, and swaps the value back to its placeholder in the answer
//   GET /health                checks the database
//   GET /robots.txt            no crawler
//
// Every request re-checks what the grant stands on, so each of these stops it at once: the grant
// revoked (the sandbox killed) or past its deadline, the account disabled, the key that made the
// sandbox revoked, the reference taken out of the account's allow list, or the account's 1Password
// connection removed or no longer able to read it. The value is read with the account's saved
// connection (cached for 15 minutes), so a key rotated in 1Password reaches running sandboxes then.
//
// Upstream names are looked up through the egress guard: a binding's hosts are the caller's to
// choose, and none of them may be an internal address.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type LookupFunction } from "node:net";
import type { Db } from "../db.js";
import { resolvePlugins, type BackPlugins } from "../plugins.js";
import type { SecretBox } from "../secrets.js";
import { AccountSecrets } from "../hosted-router/onepassword.js";
import { guardedLookup, isBlockedAddress } from "../hosted-router/egress.js";
import { hashGrantToken, liveGrant } from "../hosted-router/grants.js";
import { forwardGateway, parseGatewayPath, redactGatewayPath, sendJson, toRouterConfig, type OpSdkOptions } from "../hosted-router/from-router.js";

export type BrokerAuditEvent =
  | { type: "request"; account: string; grant: string; name: string; host: string; method: string; path: string; status: number; ms: number }
  | { type: "refused"; status: number; reason: string; path: string; account?: string; grant?: string };

export interface HostedBrokerOptions {
  db: Db;
  /** Opens the accounts' saved 1Password connections. */
  secrets: SecretBox;
  plugins?: BackPlugins;
  version?: string;
  /** How the 1Password SDK is loaded; tests pass a fake. */
  onePasswordSdk?: OpSdkOptions["load"];
  /** Where a host's requests go. Default https://<host>. For tests. */
  upstream?: (host: string) => string;
  /** How upstream names are looked up. Default: through the egress guard. */
  lookup?: LookupFunction | false;
  /** One event per gateway request: never a value, a header or a body. Default: a JSON line on stdout. */
  audit?: (e: BrokerAuditEvent) => void;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

export function createBrokerHandler(opts: HostedBrokerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { db } = opts;
  const plugins = resolvePlugins(opts.plugins);
  const log = opts.log ?? ((msg, err) => console.error(msg, err));
  const audit = opts.audit ?? ((e: BrokerAuditEvent) => console.log(JSON.stringify({ severity: e.type === "refused" ? "WARNING" : "INFO", message: `broker ${e.type}`, ...e })));
  const now = opts.now ?? Date.now;
  const lookup = opts.lookup === false ? undefined : (opts.lookup ?? (guardedLookup as unknown as LookupFunction));
  const accountSecrets = new AccountSecrets(opts.secrets, {
    version: opts.version ?? "dev",
    log,
    ...(opts.onePasswordSdk ? { load: opts.onePasswordSdk } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

  async function gateway(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const started = now();
    const shown = redactGatewayPath(path);
    const refuse = (status: number, reason: string, who: { account?: string; grant?: string } = {}) => {
      audit({ type: "refused", status, reason, path: shown, ...who });
      req.resume();
      sendJson(res, status, { error: reason });
    };
    const p = parseGatewayPath(path);
    if (!p) return refuse(404, "not a gateway path (/g/<grant>/<NAME>/…)");
    const g = await liveGrant(db, hashGrantToken(p.token));
    if (!g) return refuse(403, "unknown or expired grant");
    const who = { account: g.accountId, grant: g.id };
    if (!(await plugins.auth.stillAuthorized(g.principal, db))) return refuse(403, "the key that made this sandbox was revoked", who);
    const s = g.secrets.find((x) => x.name === p.name);
    if (!s) return refuse(404, `${p.name} isn't brokered for this sandbox`, who);
    const host = s.hosts[0]!;
    // A name is checked when it is looked up; an IP literal never is.
    if (lookup && isIP(host) && isBlockedAddress(host)) return refuse(403, `${host} is an internal address`, who);

    let config;
    try {
      config = toRouterConfig(g.config);
    } catch {
      return refuse(409, "this account's saved config doesn't parse; save it again on the dashboard", who);
    }
    const secrets = await accountSecrets.for(db, g.accountId, config);
    try {
      secrets.checkRef(s.name, s.ref);
    } catch (err) {
      return refuse(403, err instanceof Error ? err.message : String(err), who);
    }
    const r = (await secrets.resolve([s.ref])).get(s.ref)!;
    if ("error" in r) return refuse(r.error.kind === "rate_limit" ? 429 : 424, `${s.name} from 1Password (${s.ref}): ${r.error.message}`, who);

    const status = await forwardGateway(req, res, s, r.value, p.rest, { ...(opts.upstream ? { upstream: opts.upstream } : {}), ...(lookup ? { lookup } : {}) });
    audit({ type: "request", ...who, name: s.name, host, method: req.method ?? "GET", path: p.rest.split("?")[0]!, status, ms: Math.max(0, now() - started) });
  }

  return async (req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    try {
      const path = req.url ?? "/";
      const method = req.method ?? "GET";
      if (path.startsWith("/g/")) return await gateway(req, res, path);
      if (path === "/robots.txt" && (method === "GET" || method === "HEAD")) {
        const body = "User-agent: *\nDisallow: /\n";
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "public, max-age=86400" });
        res.end(method === "GET" ? body : undefined);
        return;
      }
      if (path === "/health" && method === "GET") {
        await db.query("SELECT 1");
        return sendJson(res, 200, { ok: true });
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      log(`broker: ${req.method} ${redactGatewayPath(req.url ?? "/")} failed`, err);
      if (!res.headersSent) sendJson(res, 500, { error: "something went wrong on our side" });
      else res.destroy();
    }
  };
}

export function createBrokerServer(opts: HostedBrokerOptions): Server {
  const handler = createBrokerHandler(opts);
  return createServer((req, res) => void handler(req, res));
}
