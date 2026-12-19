// Whether a provider's own egress control (`ProviderInfo.egress`) can express a compiled policy
// exactly: the exact-or-skip rule of docs/environments-plan.md 6.3. An adapter emits a policy that
// allows exactly the requested set, or the router doesn't route there: it may never widen (a
// security failure) and should not narrow (a broken box nobody can explain). Each mismatch is a
// sentence `sbr route` shows. Pure.

import { overlaps } from "./compile.js";
import { parseIpv4 } from "./entries.js";
import type { EgressMatch, ProviderEgress, ProviderInfo } from "../types.js";
import type { CompiledEntry, CompiledNetwork } from "./types.js";

/**
 * Whether the adapter confines a box to `ResolvedSpec.egressAllow` (the broker, for sealed brokered
 * secrets): the legacy `egressLock` override, else an egress proxy the adapter forces at create.
 */
export function locksEgress(info: ProviderInfo): boolean {
  return info.egressLock ?? (info.egress?.control === "force-proxy" && info.egress.setAt === "create" && info.egress.enforced === "outside");
}

const has = (eg: ProviderEgress, m: EgressMatch) => eg.match.includes(m);

const PRIVATE4: [string, number][] = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["100.64.0.0", 10],
];

function private4(addr: number, bits: number): boolean {
  return PRIVATE4.some(([net, nb]) => {
    const n = parseIpv4(net)!;
    const mask = (b: number) => (b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0);
    // Inside the private range, or a range that contains it.
    return ((addr & mask(nb)) >>> 0) === n || (bits <= nb && ((n & mask(bits)) >>> 0) === ((addr & mask(bits)) >>> 0));
  });
}

function isPrivate(e: CompiledEntry): boolean {
  if (e.kind === "ipv4") return private4(e.addr, 32);
  if (e.kind === "cidr4") return private4(e.addr, e.bits);
  if (e.kind === "ipv6") return e.addr === 1n || (e.addr >> 121n) === 0x7en || (e.addr >> 118n) === 0x3fan; // ::1, fc00::/7, fe80::/10
  if (e.kind === "cidr6") return e.bits <= 7 || (e.addr >> 121n) === 0x7en || (e.addr >> 118n) === 0x3fan;
  return false;
}

/** Why a host name entry's port can't be expressed, if it can't. */
function portProblem(id: string, eg: ProviderEgress, e: CompiledEntry & { port?: number }): string | undefined {
  if (e.port === undefined) return undefined;
  // A port per entry, but names still matched by SNI and Host on a few ports only.
  if (has(eg, "port") && eg.hostPorts && !eg.hostPorts.includes(e.port)) return `${id} matches host names on port${eg.hostPorts.length > 1 ? "s" : ""} ${eg.hostPorts.join(" and ")} only, so ${e.text} can't be expressed`;
  if (has(eg, "port")) return undefined;
  if (eg.hostPorts?.length === 1 && eg.hostPorts[0] === e.port) return undefined;
  if (eg.hostPorts) return `${id} matches host names on port${eg.hostPorts.length > 1 ? "s" : ""} ${eg.hostPorts.join(" and ")} together and takes no port per destination, so ${e.text} can't be expressed`;
  return `${id} takes no port per destination, so ${e.text} can't be expressed`;
}

/** Why one allow entry can't be expressed exactly on this provider, if it can't. */
function entryProblem(id: string, eg: ProviderEgress, e: CompiledEntry, all: readonly CompiledEntry[]): string | undefined {
  const refused = (m: EgressMatch) => eg.refused?.[m];
  switch (e.kind) {
    case "host": {
      if (refused("host")) return `${refused("host")} (${e.text})`;
      if (!has(eg, "host")) return `${id} takes only ${describeKinds(eg)}, not host names like ${e.text}`;
      return portProblem(id, eg, e);
    }
    case "wildcard": {
      const r = refused("wildcard") ?? refused("wildcard-apex") ?? refused("wildcard-one-label");
      if (r) return `${r} (${e.text})`;
      if (has(eg, "wildcard")) return portProblem(id, eg, e);
      if (has(eg, "wildcard-apex")) {
        const apex = all.some((o) => o.kind === "host" && o.host === e.suffix && o.port === e.port);
        if (!apex) return `${id}'s ${e.text} also matches ${e.suffix} itself, which the policy doesn't allow`;
        return portProblem(id, eg, e);
      }
      if (has(eg, "wildcard-one-label")) return `${id}'s wildcards match one label only, not every depth like ${e.text}`;
      if (!has(eg, "host")) return `${id} takes only ${describeKinds(eg)}, not host names like ${e.text}`;
      return `${id} takes no wildcards (${e.text})`;
    }
    case "ipv4":
    case "ipv6": {
      const exact = e.kind === "ipv4" ? "ip" : "ipv6";
      const cidr = e.kind === "ipv4" ? "cidr4" : "cidr6";
      const r = refused(exact);
      if (r) return `${r} (${e.text})`;
      if (!has(eg, exact) && !has(eg, cidr)) return `${id} takes only ${describeKinds(eg)}, not ${e.kind === "ipv4" ? "IPv4" : "IPv6"} addresses like ${e.text}`;
      if (e.port !== undefined && !has(eg, "port")) return `${id} takes no port per destination, so ${e.text} can't be expressed`;
      if (eg.blocksPrivate && isPrivate(e)) return `${id} always blocks private addresses like ${e.text}`;
      return undefined;
    }
    case "cidr4":
    case "cidr6": {
      const r = refused(e.kind);
      if (r) return `${r} (${e.text})`;
      if (!has(eg, e.kind)) return `${id} takes only ${describeKinds(eg)}, not ${e.kind === "cidr4" ? "IPv4" : "IPv6"} ranges like ${e.text}`;
      if (eg.blocksPrivate && isPrivate(e)) return `${id} always blocks private addresses like ${e.text}`;
      return undefined;
    }
  }
}

function describeKinds(eg: ProviderEgress): string {
  const words: string[] = [];
  if (has(eg, "host")) words.push("host names");
  if (has(eg, "wildcard") || has(eg, "wildcard-apex") || has(eg, "wildcard-one-label")) words.push("wildcards");
  if (has(eg, "ip") || has(eg, "ipv6")) words.push("IP addresses");
  if (has(eg, "cidr4") || has(eg, "cidr6")) words.push("CIDRs");
  if (!words.length) return "nothing";
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

const isName = (e: CompiledEntry) => e.kind === "host" || e.kind === "wildcard";
const kindOf = (e: CompiledEntry): EgressMatch => (e.kind === "ipv4" ? "ip" : e.kind);

/**
 * Why `info`'s own egress control can't enforce `n` exactly, or undefined when it can. Covers the
 * mismatches of plan 6.3: names vs addresses, SNI-only ports, wildcard depth and apex, entry
 * limits, on/off only, DNS, deny lists, private ranges, and policies set only per template or account.
 */
export function egressProblem(n: CompiledNetwork, info: ProviderInfo): string | undefined {
  const id = info.id;
  const eg = info.egress;
  const own = n.deny.filter((d) => !d.implicit);
  if (n.mode === "open" && !own.length) return undefined;
  if (n.mode === "open" && (!eg || (eg.control !== "allowlist" && eg.control !== "force-proxy") || !eg.denylist?.length)) return `${id} has no deny list for ${own[0]!.text}`;
  if (n.mode === "open" && eg!.openDeny === false) return `${id}'s deny list works only beside an allowlist, not on an open box (${own[0]!.text})`;
  if (!eg || eg.control === "none") return `${id} can't limit egress`;
  if (eg.enforced === "inside") return `${id}'s egress rules run inside the box, where root can undo them`;
  if (eg.setAt === "template" || eg.setAt === "account") return `${id} sets egress per ${eg.setAt}, not per box (an operator can declare it: providers.${id}.network.declared)`;

  if (n.mode === "open") {
    const bad = own.find((d) => !eg.denylist!.includes(kindOf(d)) && !(d.kind === "ipv4" && eg.denylist!.includes("cidr4")));
    return bad ? `${id}'s deny list takes no ${bad.kind === "host" || bad.kind === "wildcard" ? "host names" : "entries"} like ${bad.text}` : undefined;
  }
  if (n.mode === "none") return eg.inexact?.none;

  // limited
  if (eg.control === "toggle") return `${id} can only turn egress on or off`;
  if (eg.inexact?.limited) return eg.inexact.limited;
  for (const e of n.allow) {
    const p = entryProblem(id, eg, e, n.allow);
    if (p) return p;
  }
  if (eg.maxEntries !== undefined && n.allow.length > eg.maxEntries) return `${n.allow.length} destinations, over ${id}'s limit of ${eg.maxEntries}`;
  const names = n.allow.some(isName);
  const dns = eg.dnsWithAllowlist;
  if (n.dns && names && dns === "blocked") return `${id} blocks DNS under an allowlist, so the names in it wouldn't resolve`;
  if (!n.dns && (dns === "allowed" || dns === "filtered")) return `${id} keeps DNS open under an allowlist, and the policy turns DNS off`;
  if (!n.dns && dns === undefined) return `${id} doesn't say whether DNS stays open under an allowlist, and the policy turns DNS off`;
  // A refused destination inside an allowed one needs a deny list that can say so.
  for (const d of n.deny) {
    const inside = n.allow.find((a) => overlaps(a, d));
    if (!inside) continue;
    const ok = eg.denylist?.includes(kindOf(d)) || (d.kind === "ipv4" && eg.denylist?.includes("cidr4")) || (d.kind === "ipv6" && eg.denylist?.includes("cidr6"));
    const why = !eg.denylist?.length ? "it has no deny list" : !ok ? "its deny list takes no such entry" : !eg.denyWins ? "an allow entry wins over a deny entry there" : undefined;
    if (why) return `${id} can't refuse ${d.text} inside the allowed ${inside.text} (${why})`;
  }
  return undefined;
}
