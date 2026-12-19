// Helpers adapters use to translate a compiled network policy (`ResolvedSpec.compiledNetwork`)
// into their own syntax. The router hands a policy only to adapters whose `info.egress` expresses
// it exactly (src/core/environments/egress.ts), so these only reshape: they never decide.

import { addressText } from "../core/environments/compile.js";
import type { CompiledEntry, CompiledNetwork } from "../core/environments/types.js";

/** Host names and `*.` wildcards, as text (`example.com`, `*.example.com`), ports dropped (the facet checked them). */
export function hostNames(entries: readonly CompiledEntry[]): string[] {
  return entries.flatMap((e) => (e.kind === "host" ? [e.host] : e.kind === "wildcard" ? [`*.${e.suffix}`] : []));
}

/** Addresses and ranges as CIDRs (`203.0.113.7/32`, `10.0.0.0/8`, `2001:db8::1/128`); `v4` keeps only IPv4. */
export function cidrs(entries: readonly CompiledEntry[], opts: { v4?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.kind === "ipv4") out.push(`${addressText(e)}/32`);
    else if (e.kind === "cidr4") out.push(e.text);
    else if (!opts.v4 && e.kind === "ipv6") out.push(`${addressText(e)}/128`);
    else if (!opts.v4 && e.kind === "cidr6") out.push(e.text);
  }
  return out;
}

/** Exact addresses as text, no prefix (`203.0.113.7`, `2001:db8::1`). */
export function addresses(entries: readonly CompiledEntry[]): string[] {
  return entries.flatMap((e) => (e.kind === "ipv4" || e.kind === "ipv6" ? [addressText(e)] : []));
}

/** A policy that restricts something (anything but `open` with only the implicit metadata deny). */
export function restricting(n: CompiledNetwork | undefined): n is CompiledNetwork {
  return n !== undefined && (n.mode !== "open" || n.deny.some((d) => !d.implicit));
}
