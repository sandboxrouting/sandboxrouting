// Compiling a network policy: the merged policy (presets already expanded) as a sorted,
// de-duplicated list of typed destinations, the form adapters translate to their own syntax and the
// network facet compares against a provider's egress control. Cloud metadata endpoints are always
// on the deny list. Pure.

import { covers, parseNetworkEntries, type NetworkEntry } from "./entries.js";
import type { CompiledEntry, CompiledNetwork, NetworkPolicy } from "./types.js";

/** Cloud metadata endpoints: refused in every mode, whatever the policy allows. */
export const METADATA_ENDPOINTS = ["169.254.169.254", "169.254.170.2", "100.100.100.200", "fd00:ec2::254", "metadata.google.internal"] as const;

const KIND_ORDER: Record<NetworkEntry["kind"], number> = { host: 0, wildcard: 1, ipv4: 2, cidr4: 3, ipv6: 4, cidr6: 5 };

function ipv4Text(n: number): string {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
}

function ipv6Text(n: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt((7 - i) * 16)) & 0xffffn));
  // RFC 5952: compress the longest run of two or more zero groups.
  let best = -1;
  let len = 0;
  for (let i = 0; i < 8; ) {
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > len) [best, len] = [i, j - i];
    i = j > i ? j : i + 1;
  }
  const hex = groups.map((g) => g.toString(16));
  if (len < 2) return hex.join(":");
  return `${hex.slice(0, best).join(":")}::${hex.slice(best + len).join(":")}`;
}

/** The canonical text of an entry, in `allow` syntax. */
export function entryText(e: NetworkEntry): string {
  const port = "port" in e && e.port !== undefined ? `:${e.port}` : "";
  switch (e.kind) {
    case "host":
      return `${e.host}${port}`;
    case "wildcard":
      return `*.${e.suffix}${port}`;
    case "ipv4":
      return `${ipv4Text(e.addr)}${port}`;
    case "cidr4":
      return `${ipv4Text(e.addr)}/${e.bits}`;
    case "ipv6":
      return port ? `[${ipv6Text(e.addr)}]${port}` : ipv6Text(e.addr);
    case "cidr6":
      return `${ipv6Text(e.addr)}/${e.bits}`;
  }
}

/** The address part of an IP entry, without a port (`203.0.113.7`, `2001:db8::1`, `10.0.0.0`). */
export function addressText(e: Extract<NetworkEntry, { addr: unknown }>): string {
  return e.kind === "ipv4" || e.kind === "cidr4" ? ipv4Text(e.addr) : ipv6Text(e.addr);
}

const compileEntry = (e: NetworkEntry): CompiledEntry => ({ ...e, text: entryText(e) });

/** Sorted by kind then text; exact duplicates and entries another one covers are dropped. */
function normalize(entries: CompiledEntry[]): CompiledEntry[] {
  const unique = [...new Map(entries.map((e) => [e.text, e])).values()];
  const kept = unique.filter((e, i) => !unique.some((o, j) => j !== i && covers(o, e) && !(covers(e, o) && j > i)));
  return kept.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
}

/** The metadata endpoints, compiled (implicit deny entries). */
export const METADATA_DENY: readonly CompiledEntry[] = parseNetworkEntries([...METADATA_ENDPOINTS]).map((e) => ({ ...compileEntry(e), implicit: true as const }));

/**
 * The policy (undefined: open) compiled. Presets must already be expanded into `allow`
 * (presets.ts, `expandPresets`); names left in `presets` are ignored here. `limited` with nothing
 * allowed is `none`.
 */
export function compileNetwork(policy: NetworkPolicy | undefined): CompiledNetwork {
  const p = policy ?? { mode: "open" as const };
  const allow = p.mode === "limited" ? normalize(parseNetworkEntries(p.allow).map(compileEntry)) : [];
  const mode = p.mode === "limited" && !allow.length ? "none" : p.mode;
  const own = normalize(parseNetworkEntries(p.deny).map(compileEntry));
  const deny = [...own, ...METADATA_DENY.filter((m) => !own.some((o) => covers(o, m)))];
  return { mode, allow, deny, dns: mode === "none" ? false : (p.dns ?? true) };
}

/** Two compiled policies allow and refuse the same. */
export function sameNetwork(a: CompiledNetwork, b: CompiledNetwork): boolean {
  const key = (n: CompiledNetwork) => JSON.stringify([n.mode, n.dns, n.allow.map((e) => e.text), n.deny.map((e) => e.text)]);
  return key(a) === key(b);
}

/** Whether two entries share any destination (one covers the other, or two CIDRs overlap). */
export function overlaps(a: NetworkEntry, b: NetworkEntry): boolean {
  return covers(a, b) || covers(b, a);
}
