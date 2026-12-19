// Docker's egress proxy: how a local Docker box gets a `limited` network policy (or an `open` one
// with a deny list). The box sits on its own `--internal` network with no route out; the proxy
// container joins that network as `sbr-egress` and the default bridge, and the box's
// HTTP(S)_PROXY variables point at it. The proxy resolves names itself, pins the address it
// checked, and allows CONNECT and plain HTTP only to what the policy allows; deny entries (the
// cloud metadata endpoints among them) win. Clients that ignore the proxy variables have no way
// out at all, so the policy can only narrow what such a client reaches, never widen it.
// The script is plain JavaScript run by `node -e` in a stock Node image; its policy is a JSON
// file it rereads per connection, which setNetwork replaces, then asks the proxy to cut the open
// connections the new policy refuses (`RECHECK_PATH`, from inside its container only).

import { addressText } from "../core/environments/compile.js";
import type { CompiledEntry, CompiledNetwork } from "../core/environments/types.js";

/** The name the box reaches the proxy by on its network. */
export const PROXY_ALIAS = "sbr-egress";
export const PROXY_PORT = 3128;
/** What setNetwork asks the proxy, from inside its container, after replacing the policy: cut what it now refuses. */
export const RECHECK_PATH = "/.sbr/recheck";
/** Where the proxy keeps its policy, inside its container. */
export const POLICY_FILE = "/tmp/sbr-policy.json";

/** One entry as the proxy script reads it. */
export type ProxyEntry =
  | { kind: "host"; host: string; port?: number }
  | { kind: "wildcard"; suffix: string; port?: number }
  | { kind: "ipv4" | "ipv6"; ip: string; port?: number }
  | { kind: "cidr4" | "cidr6"; net: string; bits: number };

export interface ProxyPolicy {
  mode: CompiledNetwork["mode"];
  allow: ProxyEntry[];
  deny: ProxyEntry[];
}

function proxyEntry(e: CompiledEntry): ProxyEntry {
  switch (e.kind) {
    case "host":
      return e.port === undefined ? { kind: "host", host: e.host } : { kind: "host", host: e.host, port: e.port };
    case "wildcard":
      return e.port === undefined ? { kind: "wildcard", suffix: e.suffix } : { kind: "wildcard", suffix: e.suffix, port: e.port };
    case "ipv4":
    case "ipv6":
      return e.port === undefined ? { kind: e.kind, ip: addressText(e) } : { kind: e.kind, ip: addressText(e), port: e.port };
    case "cidr4":
    case "cidr6":
      return { kind: e.kind, net: addressText(e), bits: e.bits };
  }
}

/** The proxy's policy file for a compiled policy. */
export function proxyPolicy(n: CompiledNetwork): ProxyPolicy {
  return { mode: n.mode, allow: n.allow.map(proxyEntry), deny: n.deny.map(proxyEntry) };
}

/** The variables that send the box's HTTP clients through the proxy. `bypass` adds hosts reached directly (the broker relay). */
export function proxyEnv(bypass: string[] = []): Record<string, string> {
  const url = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
  const noProxy = ["localhost", "127.0.0.1", "::1", ...bypass].join(",");
  return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy };
}

/**
 * The proxy. A bare host name means ports 80 and 443 (as in policies); an address or range with
 * no port means every port. Env: SBR_POLICY (written to the file when there is none yet),
 * SBR_POLICY_FILE, SBR_PROXY_PORT, SBR_PROXY_HOSTS (a JSON map of names to addresses, looked up
 * before DNS: tests).
 */
export const PROXY_SCRIPT = String.raw`
"use strict";
const http = require("http"), net = require("net"), dns = require("dns").promises, fs = require("fs");
const FILE = process.env.SBR_POLICY_FILE || "/tmp/sbr-policy.json";
if (process.env.SBR_POLICY && !fs.existsSync(FILE)) fs.writeFileSync(FILE, process.env.SBR_POLICY);
const HOSTS = JSON.parse(process.env.SBR_PROXY_HOSTS || "{}");
function entry(e) {
  if (e.kind === "ipv4" || e.kind === "ipv6" || e.kind === "cidr4" || e.kind === "cidr6") {
    const b = new net.BlockList(), fam = e.kind.endsWith("4") ? "ipv4" : "ipv6";
    if (e.ip !== undefined) b.addAddress(e.ip, fam); else b.addSubnet(e.net, e.bits, fam);
    return Object.assign({}, e, { block: b });
  }
  return e;
}
function policy() {
  const p = JSON.parse(fs.readFileSync(FILE, "utf8"));
  return { mode: p.mode, allow: (p.allow || []).map(entry), deny: (p.deny || []).map(entry) };
}
function portOk(e, port, named) {
  return e.port !== undefined ? e.port === port : !named || port === 80 || port === 443;
}
function nameMatch(e, name, port) {
  if (e.kind === "host") return e.host === name && portOk(e, port, true);
  if (e.kind === "wildcard") return name.endsWith("." + e.suffix) && portOk(e, port, true);
  return false;
}
function ipMatch(e, ip, fam, port) {
  return e.block !== undefined && e.block.check(ip, fam) && portOk(e, port, false);
}
const clean = (rawHost) => rawHost.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
/** Whether the policy lets host:port through at this address (the one the connection goes to). */
function allowed(p, host, port, addr) {
  if (p.mode === "none") return false;
  const fam = net.isIP(host);
  if (!fam && p.deny.some((e) => nameMatch(e, host, port))) return false;
  const f = net.isIP(addr) === 6 ? "ipv6" : "ipv4";
  if (p.deny.some((e) => ipMatch(e, addr, f, port))) return false;
  return p.mode === "open" || (!fam && p.allow.some((e) => nameMatch(e, host, port))) || p.allow.some((e) => ipMatch(e, addr, f, port));
}
async function decide(rawHost, port) {
  const p = policy();
  const host = clean(rawHost);
  if (p.mode === "none") return { ok: false };
  const fam = net.isIP(host);
  if (!fam && p.deny.some((e) => nameMatch(e, host, port))) return { ok: false };
  // A name no entry could allow is refused before it is looked up: a lookup is a way out (a query
  // for <data>.attacker.example reaches that domain's servers), and only an address entry could
  // allow what a name nothing covers resolves to.
  if (!fam && p.mode !== "open" && !p.allow.some((e) => nameMatch(e, host, port)) && !p.allow.some((e) => e.block !== undefined)) return { ok: false };
  let addrs;
  if (fam) addrs = [{ address: host, family: fam }];
  else if (HOSTS[host]) addrs = [{ address: HOSTS[host], family: net.isIP(HOSTS[host]) }];
  else {
    try { addrs = await dns.lookup(host, { all: true }); } catch { return { ok: false }; }
  }
  for (const a of addrs) if (allowed(p, host, port, a.address)) return { ok: true, addr: a.address };
  return { ok: false };
}
// Open connections (tunnels, and plain-HTTP forwards in flight). A new policy is checked against
// each of them (GET /.sbr/recheck from this container, which setNetwork sends after replacing the
// file): what it refuses is cut, so nothing opened under a wider policy outlives it.
const live = new Set();
function track(rawHost, port, addr, cut, closer) {
  const host = clean(rawHost);
  // Checked again under the policy as it is now: one replaced while the name was being looked up applies.
  if (!allowed(policy(), host, port, addr)) return false;
  const c = { host, port, addr, cut };
  live.add(c);
  closer.once("close", () => live.delete(c));
  return true;
}
function recheck() {
  const p = policy();
  let n = 0;
  for (const c of [...live]) if (!allowed(p, c.host, c.port, c.addr)) { live.delete(c); c.cut(); n++; }
  return n;
}
const loopback = (a) => a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
const DENIED = "blocked by the sandbox's egress policy\n";
const srv = http.createServer(async (req, res) => {
  if (req.url === "/.sbr/recheck" && loopback(req.socket.remoteAddress)) { const n = recheck(); res.writeHead(200); res.end(String(n)); return; }
  let u;
  try { u = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
  if (u.protocol !== "http:") { res.writeHead(400); res.end(); return; }
  const port = Number(u.port || 80);
  const d = await decide(u.hostname, port).catch(() => ({ ok: false }));
  if (!d.ok) { res.writeHead(403, { "x-sbr-egress": "denied" }); res.end(DENIED); return; }
  const headers = Object.assign({}, req.headers);
  delete headers["proxy-connection"]; delete headers["proxy-authorization"];
  let up;
  if (!track(u.hostname, port, d.addr, () => { if (up) up.destroy(); res.destroy(); }, res)) { res.writeHead(403, { "x-sbr-egress": "denied" }); res.end(DENIED); return; }
  up = http.request({ host: d.addr, port, method: req.method, path: u.pathname + u.search, headers }, (r) => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(up);
});
srv.on("connect", async (req, sock, head) => {
  sock.on("error", () => {});
  const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url || "");
  if (!m) { sock.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
  const port = Number(m[2]);
  const d = await decide(m[1], port).catch(() => ({ ok: false }));
  if (!d.ok) { sock.end("HTTP/1.1 403 Forbidden\r\nx-sbr-egress: denied\r\ncontent-length: " + DENIED.length + "\r\n\r\n" + DENIED); return; }
  if (!track(m[1], port, d.addr, () => sock.destroy(), sock)) { sock.end("HTTP/1.1 403 Forbidden\r\nx-sbr-egress: denied\r\ncontent-length: " + DENIED.length + "\r\n\r\n" + DENIED); return; }
  let open = false;
  const up = net.connect(port, d.addr, () => {
    open = true;
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) up.write(head);
    up.pipe(sock); sock.pipe(up);
  });
  up.on("error", () => { if (open) sock.destroy(); else sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  sock.on("close", () => up.destroy());
});
srv.listen(Number(process.env.SBR_PROXY_PORT || 3128), "0.0.0.0");
// Run as PID 1 under busybox timeout, which signals it at the box's deadline: exit on it.
process.on("SIGTERM", () => process.exit(0));
// One bad connection must not take the proxy down (and every box's way out with it).
process.on("uncaughtException", (err) => console.error("sbr-egress:", err && err.message));
`;
