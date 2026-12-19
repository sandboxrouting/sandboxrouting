// Network destinations as an environment writes them (`example.com`, `*.example.com`,
// `example.com:8443`, `203.0.113.0/24`, `[2001:db8::1]`, …), parsed into typed entries, and the
// one rule for whether one entry covers another (a request may only narrow: merge.ts `narrows`).
// Pure: no I/O, no DNS. The router never resolves names to addresses.

export type NetworkEntry =
  | { kind: "host"; host: string; port?: number }
  | { kind: "wildcard"; suffix: string; port?: number } // `*.suffix`: any subdomain at any depth, not the apex
  | { kind: "ipv4"; addr: number; port?: number }
  | { kind: "cidr4"; addr: number; bits: number }
  | { kind: "ipv6"; addr: bigint; port?: number }
  | { kind: "cidr6"; addr: bigint; bits: number };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A bare host means these ports. */
const DEFAULT_PORTS = [80, 443];

function hostname(s: string): string | undefined {
  if (s.length > 253 || !s.includes(".")) return undefined;
  const labels = s.split(".");
  return labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels[labels.length - 1]!) ? s : undefined;
}

function port(s: string | undefined): number | undefined | null {
  if (s === undefined) return undefined;
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 65535 ? n : null;
}

export function parseIpv4(s: string): number | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith("0"))) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out = out * 256 + n;
  }
  return out;
}

export function parseIpv6(s: string): bigint | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(s) || s.split("::").length > 2) return undefined;
  let groups: string[];
  // An embedded IPv4 tail (::ffff:1.2.3.4) is two groups.
  const v4 = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  let tail: number[] = [];
  let head = s;
  if (v4) {
    const n = parseIpv4(v4[2]!);
    if (n === undefined) return undefined;
    tail = [Math.floor(n / 65536), n % 65536];
    head = v4[1]!.endsWith("::") ? v4[1]! : v4[1]!.slice(0, -1);
  }
  if (head.includes("::")) {
    const [a, b] = head.split("::") as [string, string];
    const left = a ? a.split(":") : [];
    const right = b ? b.split(":") : [];
    const fill = 8 - tail.length - left.length - right.length;
    if (fill < 1) return undefined;
    groups = [...left, ...Array<string>(fill).fill("0"), ...right];
  } else {
    groups = head ? head.split(":") : [];
    if (groups.length + tail.length !== 8) return undefined;
  }
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  for (const t of tail) out = (out << 16n) | BigInt(t);
  return out;
}

/** Parses one destination; a string saying what is wrong with it when it isn't one. */
export function parseNetworkEntry(raw: string): NetworkEntry | string {
  const s = raw.trim().toLowerCase();
  if (!s) return "an empty destination";
  if (s === "*" || s === "*.*") return `"${raw}": allowing everything is mode "open", not an entry`;
  if (s.includes("://") || (s.includes("/") && !/^[0-9a-f:.]+\/\d+$/.test(s))) return `"${raw}": no schemes or paths, only a host, an address or a CIDR`;
  // CIDR
  const cidr = s.match(/^([0-9a-f:.]+)\/(\d{1,3})$/);
  if (cidr) {
    const bits = Number(cidr[2]);
    const v4 = parseIpv4(cidr[1]!);
    if (v4 !== undefined) {
      if (bits > 32) return `"${raw}": an IPv4 prefix is at most /32`;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return { kind: "cidr4", addr: (v4 & mask) >>> 0, bits };
    }
    const v6 = parseIpv6(cidr[1]!);
    if (v6 !== undefined) {
      if (bits > 128) return `"${raw}": an IPv6 prefix is at most /128`;
      const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
      return { kind: "cidr6", addr: v6 & mask, bits };
    }
    return `"${raw}" is not a CIDR`;
  }
  // [v6] or [v6]:port
  const bracket = s.match(/^\[([0-9a-f:.]+)\](?::(\d+))?$/);
  if (bracket) {
    const v6 = parseIpv6(bracket[1]!);
    const p = port(bracket[2]);
    if (v6 === undefined || p === null) return `"${raw}" is not an IPv6 address`;
    return p === undefined ? { kind: "ipv6", addr: v6 } : { kind: "ipv6", addr: v6, port: p };
  }
  // bare v6 (two or more colons)
  if ((s.match(/:/g) ?? []).length >= 2) {
    const v6 = parseIpv6(s);
    return v6 === undefined ? `"${raw}" is not an IPv6 address` : { kind: "ipv6", addr: v6 };
  }
  const [name, portText, extra] = s.split(":");
  if (extra !== undefined) return `"${raw}" is not a destination`;
  const p = port(portText);
  if (p === null) return `"${raw}": the port must be 1 to 65535`;
  const withPort = <T extends object>(e: T) => (p === undefined ? e : { ...e, port: p });
  const v4 = parseIpv4(name!);
  if (v4 !== undefined) return withPort({ kind: "ipv4" as const, addr: v4 });
  if (name!.startsWith("*.")) {
    const suffix = hostname(name!.slice(2));
    return suffix ? withPort({ kind: "wildcard" as const, suffix }) : `"${raw}" is not a host pattern (*.example.com)`;
  }
  if (name!.includes("*")) return `"${raw}": a wildcard is only allowed as the first label (*.example.com)`;
  const host = hostname(name!);
  return host ? withPort({ kind: "host" as const, host }) : `"${raw}" is not a host name, an address or a CIDR`;
}

const portsOf = (e: { port?: number }) => (e.port === undefined ? DEFAULT_PORTS : [e.port]);
const portsCovered = (inner: { port?: number }, outer: { port?: number }) => portsOf(inner).every((p) => portsOf(outer).includes(p));

function inCidr4(addr: number, net: number, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((addr & mask) >>> 0) === net;
}
function inCidr6(addr: bigint, net: bigint, bits: number): boolean {
  const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << BigInt(128 - bits);
  return (addr & mask) === net;
}
/** `name` is `suffix` or under it? `*.suffix` covers names strictly under it, at any depth. */
const under = (name: string, suffix: string) => name.endsWith(`.${suffix}`);

/** Whether everything `inner` allows, `outer` allows too. */
export function covers(outer: NetworkEntry, inner: NetworkEntry): boolean {
  switch (inner.kind) {
    case "host":
      if (outer.kind === "host") return outer.host === inner.host && portsCovered(inner, outer);
      if (outer.kind === "wildcard") return under(inner.host, outer.suffix) && portsCovered(inner, outer);
      return false;
    case "wildcard":
      if (outer.kind === "wildcard") return (inner.suffix === outer.suffix || under(inner.suffix, outer.suffix)) && portsCovered(inner, outer);
      return false;
    case "ipv4":
      if (outer.kind === "ipv4") return outer.addr === inner.addr && portsCovered(inner, outer);
      // A CIDR allows every port.
      if (outer.kind === "cidr4") return inCidr4(inner.addr, outer.addr, outer.bits);
      return false;
    case "cidr4":
      // An address entry allows only its ports, so it never covers a CIDR (which allows every port).
      if (outer.kind === "cidr4") return outer.bits <= inner.bits && inCidr4(inner.addr, outer.addr, outer.bits);
      return false;
    case "ipv6":
      if (outer.kind === "ipv6") return outer.addr === inner.addr && portsCovered(inner, outer);
      if (outer.kind === "cidr6") return inCidr6(inner.addr, outer.addr, outer.bits);
      return false;
    case "cidr6":
      if (outer.kind === "cidr6") return outer.bits <= inner.bits && inCidr6(inner.addr, outer.addr, outer.bits);
      return false;
  }
}

/** Whether some entry of `outers` covers `inner`. */
export function coveredBy(outers: readonly NetworkEntry[], inner: NetworkEntry): boolean {
  return outers.some((o) => covers(o, inner));
}

/** Parses a list, throwing the first problem (callers validate at load, so this is for already-checked input). */
export function parseNetworkEntries(list: readonly string[] | undefined): NetworkEntry[] {
  return (list ?? []).map((raw) => {
    const e = parseNetworkEntry(raw);
    if (typeof e === "string") throw new Error(e);
    return e;
  });
}
