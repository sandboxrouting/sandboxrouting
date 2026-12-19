// The broker's gateway, shared by the self-hosted broker (server.ts) and the hosted one (back's
// hosted-broker): /g/<token>/<NAME>/<path> forwards to https://<first host of NAME><path> with
// NAME's header set to its value, and swaps the value back to the placeholder in the response.
// Where the grant comes from (memory, Postgres) and how its value is read is the caller's part.

import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { headerValue } from "../core/secrets/bindings.js";
import { scrubStream, scrubText, type Swap } from "./scrub.js";
import type { GrantSecret } from "./client.js";

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

export interface GatewayPath {
  /** The grant token, as the sandbox holds it. */
  token: string;
  /** The secret's variable name. */
  name: string;
  /** The path to forward, with its query. */
  rest: string;
}

/** The parts of a gateway path, or undefined when it isn't one. */
export function parseGatewayPath(path: string): GatewayPath | undefined {
  const m = /^\/g\/([^/]+)\/([A-Za-z_][A-Za-z0-9_]*)(\/[^]*)?$/.exec(path);
  return m ? { token: m[1]!, name: m[2]!, rest: m[3] ?? "/" } : undefined;
}

/** The grant token in a path, hidden for logs, and no query. */
export function redactGatewayPath(path: string): string {
  return path.replace(/^\/g\/[^/]+/, "/g/…").split("?")[0]!;
}

export interface ForwardOptions {
  /** Where a host's requests go. Default `https://<host>`. For tests. */
  upstream?: (host: string) => string;
  /** How the upstream's name is looked up: a guard that refuses private addresses, on a shared server. */
  lookup?: LookupFunction;
}

/**
 * Forwards one gateway request to the secret's first host with its header set, and streams the
 * answer back with the value replaced by the placeholder. Resolves with the upstream's status
 * once the response is done (0 when the upstream couldn't be reached).
 */
export async function forwardGateway(req: IncomingMessage, res: ServerResponse, s: GrantSecret, value: string, rest: string, opts: ForwardOptions = {}): Promise<number> {
  return forwardWithSecrets(req, res, s.hosts[0]!, [{ secret: s, value }], rest, opts);
}

/**
 * Forwards a request to `https://<host><rest>` (or where `opts.upstream` says) with each secret's
 * header set to its value, and streams the answer back with every value replaced by its
 * placeholder. The gateway's one secret, or the forward proxy's secrets bound to a host it
 * intercepts. Resolves with the upstream's status once the response is done (0 when unreachable).
 */
export async function forwardWithSecrets(
  req: IncomingMessage,
  res: ServerResponse,
  host: string,
  secrets: { secret: GrantSecret; value: string }[],
  rest: string,
  opts: ForwardOptions & { port?: number } = {},
): Promise<number> {
  const target = new URL(opts.upstream?.(host) ?? `https://${host}${opts.port && opts.port !== 443 ? `:${opts.port}` : ""}`);

  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP.has(k) || k.startsWith("x-forwarded-")) continue;
    headers[k] = v;
  }
  headers["host"] = host;
  // Swapping a value back in a compressed body can't work: ask for none.
  headers["accept-encoding"] = "identity";
  const swaps: Swap[] = [];
  for (const { secret, value } of secrets) {
    headers[secret.header.toLowerCase()] = headerValue(secret, value);
    swaps.push({ from: value, to: secret.placeholder });
  }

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
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  });
  return new Promise<number>((resolve) => {
    // The sandbox hung up (before the answer, or during it): stop the upstream request too, rather
    // than leave it running to its own timeout. After a finished answer this does nothing.
    res.on("close", () => upstream.destroy());
    upstream.on("response", (up) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (v === undefined || HOP.has(k) || k === "content-length") continue;
        out[k] = Array.isArray(v) ? v.map((x) => scrubText(x, swaps)) : scrubText(v, swaps);
      }
      res.writeHead(up.statusCode ?? 502, up.statusMessage, out);
      up.pipe(scrubStream(swaps)).pipe(res);
      res.on("close", () => resolve(up.statusCode ?? 0));
    });
    upstream.on("error", (err) => {
      if (!res.headersSent) sendJson(res, 502, { error: `upstream ${host}: ${err.message}` });
      else res.destroy();
      resolve(0);
    });
    req.pipe(upstream);
  });
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}
