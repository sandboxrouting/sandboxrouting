// What a box may reach through the broker's forward proxy: a grant's network policy (an
// environment's, compiled), checked per CONNECT or request. Names are resolved here, on the proxy,
// and the address that passed is the one connected to, so a name that resolves somewhere else on
// the next lookup (DNS rebinding) can't slip past.
//
// Private, loopback, link-local, carrier-grade NAT, multicast and reserved addresses are refused
// unless an allow entry names that address or a range holding it (an explicit private CIDR): a
// host name never opens them, whatever it resolves to. The cloud metadata endpoints are always
// refused (they are on every compiled deny list).

import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { compileNetwork } from "../core/environments/compile.js";
import { covers, parseNetworkEntry, type NetworkEntry } from "../core/environments/entries.js";
import type { CompiledNetwork, NetworkMode } from "../core/environments/types.js";

/** A compiled network policy as it crosses the wire (grants, the hosted table): entries as text. */
export interface WireNetwork {
  mode: NetworkMode;
  allow: string[];
  /** The policy's own deny entries (the metadata endpoints are added back when it is compiled). */
  deny: string[];
  dns: boolean;
}

export function toWireNetwork(n: CompiledNetwork): WireNetwork {
  return { mode: n.mode, allow: n.allow.map((e) => e.text), deny: n.deny.filter((e) => !e.implicit).map((e) => e.text), dns: n.dns };
}

/** Why a wire policy isn't one, or undefined. */
export function wireNetworkProblem(w: unknown): string | undefined {
  if (!w || typeof w !== "object") return "network must be an object";
  const n = w as Partial<WireNetwork>;
  if (n.mode !== "none" && n.mode !== "limited" && n.mode !== "open") return 'network.mode must be "none", "limited" or "open"';
  if (typeof n.dns !== "boolean") return "network.dns must be true or false";
  for (const key of ["allow", "deny"] as const) {
    const list = n[key];
    if (!Array.isArray(list) || list.length > 1000) return `network.${key} must be a list of at most 1000 destinations`;
    for (const e of list) {
      if (typeof e !== "string") return `network.${key} holds destinations as text`;
      const parsed = parseNetworkEntry(e);
      if (typeof parsed === "string") return `network.${key}: ${parsed}`;
    }
  }
  return undefined;
}

/** A wire policy compiled again (the metadata endpoints back on its deny list). Check it first. */
export function fromWireNetwork(w: WireNetwork): CompiledNetwork {
  return compileNetwork({ mode: w.mode, allow: w.allow, deny: w.deny, dns: w.dns });
}

/** Ranges a name may never lead to, and an address entry must name explicitly. */
const INTERNAL = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  INTERNAL.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  INTERNAL.addSubnet(net, bits, "ipv6");

/** An IPv4-mapped IPv6 address (::ffff:a.b.c.d) as the IPv4 address it stands for. */
function unmapped(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1]! : ip;
}

/** Whether an address is internal (private, loopback, link-local, CGNAT, documentation, multicast, reserved). */
export function isInternalAddress(ip: string): boolean {
  const a = unmapped(ip);
  const fam = isIP(a);
  if (!fam) return true;
  return INTERNAL.check(a, fam === 4 ? "ipv4" : "ipv6");
}

export interface LookupAddress {
  address: string;
  family: number;
}
export type ProxyLookup = (host: string) => Promise<LookupAddress[]>;

export const systemLookup: ProxyLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

export type Decision = { ok: true; address: string; family: number } | { ok: false; reason: string };

function addressEntry(ip: string, port: number): NetworkEntry | undefined {
  const e = parseNetworkEntry(isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`);
  return typeof e === "string" ? undefined : e;
}

/** Whether a deny entry refuses this destination. A deny entry with no port refuses every port. */
function denies(d: NetworkEntry, e: NetworkEntry, port: number): boolean {
  const portOk = !("port" in d) || d.port === undefined || d.port === port;
  if (d.kind === "cidr4" || d.kind === "cidr6") return covers(d, e);
  if (d.kind === "host") return e.kind === "host" && d.host === e.host && portOk;
  if (d.kind === "wildcard") return e.kind === "host" && e.host.endsWith(`.${d.suffix}`) && portOk;
  return (e.kind === "ipv4" || e.kind === "ipv6") && d.kind === e.kind && d.addr === e.addr && portOk;
}

/** An allow entry that names this address, or a range holding it (any port): what opens an internal one. */
function opened(n: CompiledNetwork, ip: string): boolean {
  const e = parseNetworkEntry(isIP(ip) === 6 ? `[${ip}]` : ip);
  if (typeof e === "string") return false;
  return n.allow.some((a) => (a.kind === "cidr4" || a.kind === "cidr6" ? covers(a, e) : (a.kind === "ipv4" || a.kind === "ipv6") && "addr" in e && a.addr === e.addr));
}

/**
 * Whether `n` lets a box reach `host:port`, and the address to connect to when it does. A name is
 * resolved with `lookup`; each answer is checked (deny entries, internal ranges) and the first that
 * passes is the one to use.
 */
export async function decide(n: CompiledNetwork, rawHost: string, port: number, lookup: ProxyLookup = systemLookup): Promise<Decision> {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const target = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: `${target}: not a port` };
  if (n.mode === "none") return { ok: false, reason: `${target}: the network policy is "none"` };
  const literal = isIP(host);
  let named = false;
  if (!literal) {
    const asName = parseNetworkEntry(`${host}:${port}`);
    if (typeof asName === "string") return { ok: false, reason: `${target}: not a host name` };
    if (n.deny.some((d) => denies(d, asName, port))) return { ok: false, reason: `${target} is on the deny list` };
    named = n.mode === "open" || n.allow.some((a) => covers(a, asName));
    // Not allowed by name: an address entry could still allow what it resolves to, but only an
    // address entry, so a name nothing covers is refused without a lookup when no entry could.
    if (!named && !n.allow.some((a) => a.kind !== "host" && a.kind !== "wildcard")) return { ok: false, reason: `${target}: no allow entry covers it` };
  }
  let addrs: LookupAddress[];
  if (literal) addrs = [{ address: host, family: literal }];
  else {
    try {
      addrs = await lookup(host);
    } catch (err) {
      return { ok: false, reason: `${target}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!addrs.length) return { ok: false, reason: `${target}: no address` };
  }
  let why = `${target}: no allow entry covers it`;
  for (const a of addrs) {
    const ip = unmapped(a.address);
    const shown = literal ? target : `${target} (${ip})`;
    const problem = addressProblem(n, ip, port, named);
    if (problem === undefined) return { ok: true, address: ip, family: isIP(ip) };
    if (problem !== "unparsed") why = `${shown}${problem}`;
  }
  return { ok: false, reason: why };
}

/** Why one resolved address of a destination is refused (as the end of a sentence), or undefined when it is allowed. */
function addressProblem(n: CompiledNetwork, ip: string, port: number, named: boolean): string | undefined {
  const e = addressEntry(ip, port);
  if (!e) return "unparsed";
  if (n.deny.some((d) => denies(d, e, port))) return " is on the deny list";
  if (isInternalAddress(ip) && !opened(n, ip)) return " is an internal address, which only an allow entry naming it opens";
  if (named || n.mode === "open" || n.allow.some((x) => covers(x, e))) return undefined;
  return ": no allow entry covers it";
}

/**
 * Whether `n` still lets a box reach `host:port` at `address`, the address `decide` picked when the
 * connection opened: what an open tunnel is checked against when its grant's policy is narrowed.
 * No lookup: the connection goes to that address and nowhere else.
 */
export function stillAllowed(n: CompiledNetwork, rawHost: string, port: number, address: string): boolean {
  if (n.mode === "none") return false;
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  let named = false;
  if (!isIP(host)) {
    const asName = parseNetworkEntry(`${host}:${port}`);
    if (typeof asName === "string" || n.deny.some((d) => denies(d, asName, port))) return false;
    named = n.mode === "open" || n.allow.some((a) => covers(a, asName));
  }
  return addressProblem(n, unmapped(address), port, named) === undefined;
}
