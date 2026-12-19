// Comparing two versions of an environment: every field that changed (`sbr environment diff`), and
// the changes that let a box do more than before (`widenings`), which a person sees before an edit,
// a save or a promotion lands (docs/environments.md, "Who may change what"). Pure.

import { ISOLATION_STRENGTH, SECRET_PROTECTION_STRENGTH } from "../types.js";
import { coveredBy, parseNetworkEntries } from "./entries.js";
import { canonicalJson } from "./store.js";
import { NETWORK_ENFORCEMENT_STRENGTH, NETWORK_MODE_WIDTH, type EnvironmentSpec, type NetworkPolicy } from "./types.js";

export interface FieldChange {
  /** Dotted path, e.g. `network.allow`, `env.HF_TOKEN`, `setup.script`. */
  path: string;
  before?: unknown;
  after?: unknown;
}

/** Objects whose keys are compared one by one (a variable, a binding, a template per provider). */
const BY_KEY = new Set(["env", "secrets", "template", "files", "metadata", "setup", "network"]);

/** Every field that differs between `a` and `b`, in a stable order. `name` is not compared. */
export function diffEnvironments(a: EnvironmentSpec, b: EnvironmentSpec): FieldChange[] {
  const out: FieldChange[] = [];
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== "name").sort();
  for (const k of keys) {
    const x = (a as unknown as Record<string, unknown>)[k];
    const y = (b as unknown as Record<string, unknown>)[k];
    if (canonicalJson(x) === canonicalJson(y)) continue;
    const plain = (v: unknown) => v && typeof v === "object" && !Array.isArray(v);
    if (BY_KEY.has(k) && (plain(x) || x === undefined) && (plain(y) || y === undefined)) {
      const xo = (x ?? {}) as Record<string, unknown>;
      const yo = (y ?? {}) as Record<string, unknown>;
      for (const sub of [...new Set([...Object.keys(xo), ...Object.keys(yo)])].sort()) {
        if (canonicalJson(xo[sub]) === canonicalJson(yo[sub])) continue;
        out.push(change(`${k}.${sub}`, xo[sub], yo[sub]));
      }
      continue;
    }
    out.push(change(k, x, y));
  }
  return out;
}

function change(path: string, before: unknown, after: unknown): FieldChange {
  return { path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
}

const OPEN: NetworkPolicy = { mode: "open" };

/**
 * What `after` lets a box do that `before` didn't, one sentence each: a wider network mode, a
 * destination or preset not covered before, a deny entry dropped, a weaker minimum enforcement, a
 * new brokered secret or a changed reference, a new variable that is a secret reference, a weaker
 * isolation or secret-protection floor. Empty when `after` is no wider. `before` undefined: a new
 * environment, whose every grant is new.
 */
export function widenings(before: EnvironmentSpec | undefined, after: EnvironmentSpec): string[] {
  const out: string[] = [];
  const b = before ?? ({ name: after.name } as EnvironmentSpec);
  const nb = b.network ?? OPEN;
  const na = after.network ?? OPEN;
  if (before === undefined) {
    if (na.mode !== "none") out.push(`network "${na.mode}"${na.mode === "limited" ? ` to ${describeAllow(na)}` : ""}`);
  } else if (NETWORK_MODE_WIDTH[na.mode] > NETWORK_MODE_WIDTH[nb.mode]) {
    out.push(`network goes from "${nb.mode}" to "${na.mode}"`);
  } else if (na.mode === "limited" && nb.mode === "limited") {
    const had = parseNetworkEntries(nb.allow);
    for (const [i, e] of parseNetworkEntries(na.allow).entries()) {
      if (!coveredBy(had, e)) out.push(`network allows ${na.allow![i]}`);
    }
    for (const p of na.presets ?? []) if (!(nb.presets ?? []).includes(p)) out.push(`network allows preset ${p}`);
  }
  if (before !== undefined) {
    for (const d of nb.deny ?? []) if (!(na.deny ?? []).includes(d)) out.push(`network no longer denies ${d}`);
    const eb = nb.minEnforcement ?? "router";
    const ea = na.minEnforcement ?? "router";
    if (NETWORK_ENFORCEMENT_STRENGTH[ea] < NETWORK_ENFORCEMENT_STRENGTH[eb]) out.push(`network enforcement may be "${ea}" (was at least "${eb}")`);
  } else if (na.minEnforcement === "advisory") out.push(`network enforcement may be "advisory"`);
  const sb = after.setup?.network;
  const sbBefore = b.setup?.network;
  if (sb && canonicalJson(sb) !== canonicalJson(sbBefore)) out.push(`setup network is ${sb.mode}${sb.mode === "limited" ? ` to ${describeAllow(sb)}` : ""}`);

  for (const [k, v] of Object.entries(after.secrets ?? {})) {
    const was = b.secrets?.[k];
    if (!was) out.push(`secret ${k} (${v.ref ?? "a value"}${v.preset ? `, preset ${v.preset}` : ""}${v.hosts?.length ? `, to ${v.hosts.join(", ")}` : ""})`);
    else if (canonicalJson(was) !== canonicalJson(v)) out.push(`secret ${k} changes (${v.ref ?? "a value"}${v.hosts?.length ? `, to ${v.hosts.join(", ")}` : ""})`);
  }
  for (const [k, v] of Object.entries(after.env ?? {})) {
    if (!v.startsWith("op://")) continue;
    if (b.env?.[k] !== v) out.push(`variable ${k} reads ${v}`);
  }
  for (const s of after.envFrom ?? []) {
    if (!(b.envFrom ?? []).some((x) => x.onepassword.environment === s.onepassword.environment)) out.push(`variables from 1Password Environment ${s.onepassword.environment}`);
  }
  if (before !== undefined && b.minIsolation && (!after.minIsolation || ISOLATION_STRENGTH[after.minIsolation] < ISOLATION_STRENGTH[b.minIsolation])) {
    out.push(`isolation floor drops from ${b.minIsolation} to ${after.minIsolation ?? "none"}`);
  }
  if (before !== undefined && b.minSecretProtection && (!after.minSecretProtection || SECRET_PROTECTION_STRENGTH[after.minSecretProtection] < SECRET_PROTECTION_STRENGTH[b.minSecretProtection])) {
    out.push(`secret protection floor drops from ${b.minSecretProtection} to ${after.minSecretProtection ?? "none"}`);
  }
  for (const r of after.repos ?? []) {
    if (!(b.repos ?? []).some((x) => x.url === r.url)) out.push(`repository ${r.url}${r.auth ? ` (with ${r.auth.secret})` : ""}`);
  }
  if (after.setup?.script !== undefined && after.setup.script !== b.setup?.script) out.push(before === undefined ? "a setup script, run as root by default" : "the setup script changes");
  if ((after.setup?.asRoot ?? true) && b.setup?.asRoot === false && before !== undefined) out.push("setup runs as root");
  return out;
}

function describeAllow(n: NetworkPolicy): string {
  const all = [...(n.presets ?? []).map((p) => `preset ${p}`), ...(n.allow ?? [])];
  return all.length ? all.join(", ") : "nothing";
}
