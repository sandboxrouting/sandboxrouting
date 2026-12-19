// What a newer version of an environment lets a box do that the older one didn't, one sentence
// each (docs/environments.md, "Who may change what"). The one implementation every surface shows:
// `sbr environment edit/create/promote/diff`, the local and hosted MCP propose answers, REST
// promote, back's environment history (environment_events.diff.widens) and the dashboard's save
// dialog. Pure, over plain JSON as stored, so it reads a half-edited definition from the
// dashboard's form too: a field it doesn't understand is never called a widening.
//
// It imports nothing at run time, so the dashboard's bundler (which doesn't map the router's
// `.js` imports to their `.ts` sources) takes it as it is: whether one destination covers another
// is entries.ts's, passed in (`wideningsWith`). The router binds it in diff.ts (`widenings`, which
// back uses through router.ts); the dashboard binds the same two functions in
// lib/environment-form.ts. The strength tables below are the router's (types.ts), held equal by
// test/environments-widen.test.ts.

import type { NetworkEntry } from "./entries.js";

/** none < limited < open (environments/types.ts NETWORK_MODE_WIDTH). */
export const NETWORK_MODE_WIDTH = { none: 0, limited: 1, open: 2 } as const;
/** advisory < router < provider (environments/types.ts NETWORK_ENFORCEMENT_STRENGTH). */
export const NETWORK_ENFORCEMENT_STRENGTH = { advisory: 0, router: 1, provider: 2 } as const;
/** core/types.ts ISOLATION_STRENGTH. */
export const ISOLATION_STRENGTH = { container: 0, gvisor: 1, microvm: 2, vm: 2 } as const;
/** core/types.ts SECRET_PROTECTION_STRENGTH. */
export const SECRET_PROTECTION_STRENGTH = { injected: 0, brokered: 1, sealed: 2, native: 3 } as const;

/** Network destinations as the router reads them (entries.ts parseNetworkEntry and coveredBy). */
export interface Destinations {
  parse(raw: string): NetworkEntry | string;
  coveredBy(outers: readonly NetworkEntry[], inner: NetworkEntry): boolean;
}

type Json = unknown;
type Obj = Record<string, Json>;

const isObj = (v: Json): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: Json): Obj => (isObj(v) ? v : {});
const strings = (v: Json): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const str = (v: Json): string | undefined => (typeof v === "string" ? v : undefined);

/** JSON with object keys sorted, so equal content compares equal. */
export function stableJson(v: Json): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableJson(x))).join(",")}]`;
  const entries = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(",")}}`;
}

const strength = <K extends string>(table: Record<K, number>, v: Json, fallback: number): number =>
  typeof v === "string" && Object.hasOwn(table, v) ? table[v as K] : fallback;

interface Net {
  mode: "none" | "limited" | "open";
  allow: string[];
  presets: string[];
  deny: string[];
  minEnforcement: string;
  dns: boolean;
}

/** A policy with its defaults filled in: no policy is `open`, DNS is on, enforcement `router`. */
function net(v: Json): Net {
  const n = obj(v);
  const m = n["mode"];
  return {
    mode: m === "none" || m === "limited" || m === "open" ? m : "open",
    allow: strings(n["allow"]).map((s) => s.toLowerCase()),
    presets: strings(n["presets"]),
    deny: strings(n["deny"]).map((s) => s.toLowerCase()),
    minEnforcement: typeof n["minEnforcement"] === "string" && Object.hasOwn(NETWORK_ENFORCEMENT_STRENGTH, n["minEnforcement"]) ? n["minEnforcement"] : "router",
    dns: n["dns"] !== false,
  };
}

/** What a new environment is compared with: nothing at all. */
const NOTHING: Net = { mode: "none", allow: [], presets: [], deny: [], minEnforcement: "router", dns: false };

const added = (before: string[], after: string[]) => after.filter((x) => !before.includes(x));
const list = (xs: string[], max = 8) => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`);

/** Destinations of `after` that no destination of `before` covers (an unparsable one: unless listed as is). */
function uncovered(d: Destinations, before: string[], after: string[]): string[] {
  const had = before.map((raw) => d.parse(raw)).filter((e): e is NetworkEntry => typeof e !== "string");
  return after.filter((raw) => {
    if (before.includes(raw)) return false;
    const e = d.parse(raw);
    return typeof e === "string" || !d.coveredBy(had, e);
  });
}

/** An open network with nothing refused: enforcement means nothing there. */
const unrestricted = (n: Net) => n.mode === "open" && n.deny.length === 0;

function networkWidens(d: Destinations, a: Net, b: Net, label: string): string[] {
  const out: string[] = [];
  if (NETWORK_MODE_WIDTH[b.mode] > NETWORK_MODE_WIDTH[a.mode]) {
    out.push(b.mode === "open" ? `${label} is open: any host` : `${label} goes from "${a.mode}" to "${b.mode}"`);
  }
  if (b.mode === "limited" && a.mode !== "open") {
    const was = a.mode === "limited" ? a : NOTHING;
    const hosts = uncovered(d, was.allow, b.allow);
    if (hosts.length) out.push(`${label} may reach ${list(hosts)}`);
    const presets = added(was.presets, b.presets);
    if (presets.length) out.push(`${label} may reach the hosts of preset${presets.length === 1 ? "" : "s"} ${list(presets)}`);
    if (b.dns && !was.dns) out.push(`${label} may use any DNS resolver`);
  }
  if (b.mode !== "none" && a.mode !== "none") {
    const unrefused = added(b.deny, a.deny);
    if (unrefused.length) out.push(`${label} no longer refuses ${list(unrefused)}`);
  }
  if (!unrestricted(b) && !unrestricted(a) && strength(NETWORK_ENFORCEMENT_STRENGTH, b.minEnforcement, 1) < strength(NETWORK_ENFORCEMENT_STRENGTH, a.minEnforcement, 1)) {
    out.push(
      b.minEnforcement === "advisory"
        ? `${label} may be advisory only (nothing stops code that ignores the proxy)`
        : `${label} may be enforced by the router's proxy, not only by the provider`,
    );
  }
  return out;
}

const isRef = (v: Json) => typeof v === "string" && v.startsWith("op://");

/** Where a repository goes in the box: its path, else its name (schema.ts repoName). */
function repoKey(r: Obj): string {
  const url = str(r["url"]) ?? "";
  const path = str(r["path"]) ?? (url.replace(/\/+$/, "").split("/").pop() ?? "repo").replace(/\.git$/, "");
  return `${url}\n${path || "repo"}`;
}

/**
 * What `after` allows that `before` didn't, one sentence each: a wider network (mode, hosts,
 * presets, DNS, a refusal dropped, a weaker enforcement), the same for the network setup runs with,
 * secrets and secret references that are new or sent elsewhere, repositories and files that are
 * new, a setup script, ready check or root that is new, a lower isolation or protection floor,
 * providers it may now run on, longer lives, and fields a request may now override. `before`
 * undefined (a new environment): what it allows at all, from nothing. Empty: nothing widened.
 */
export function wideningsWith(d: Destinations): (before: Json | undefined, after: Json) => string[] {
  return (before, after) => widen(d, before, after);
}

function widen(d: Destinations, before: Json | undefined, after: Json): string[] {
  const fresh = before === undefined;
  const a = obj(before);
  const b = obj(after);
  const out: string[] = [];

  const aNet = fresh ? NOTHING : net(a["network"]);
  const bNet = net(b["network"]);
  out.push(...networkWidens(d, aNet, bNet, "network"));

  // During setup the box has setup.network when given, else the runtime network: compare what
  // setup had with what it has, when either names its own.
  const aSetup = obj(a["setup"]);
  const bSetup = obj(b["setup"]);
  if (aSetup["network"] !== undefined || bSetup["network"] !== undefined) {
    const aSetupNet = fresh ? NOTHING : aSetup["network"] !== undefined ? net(aSetup["network"]) : aNet;
    const bSetupNet = bSetup["network"] !== undefined ? net(bSetup["network"]) : bNet;
    out.push(...networkWidens(d, aSetupNet, bSetupNet, "setup network"));
  }

  const aSecrets = obj(a["secrets"]);
  for (const [k, v] of Object.entries(obj(b["secrets"]))) {
    const s = obj(v);
    const where = typeof s["preset"] === "string" ? `preset ${s["preset"]}` : strings(s["hosts"]).length ? list(strings(s["hosts"])) : "its hosts";
    const was = aSecrets[k];
    if (was === undefined) {
      out.push(`secret ${k} (${str(s["ref"]) ?? "a reference"}), sent to ${where}`);
      continue;
    }
    const w = obj(was);
    if (stableJson(w) === stableJson(s)) continue;
    const before = out.length;
    if (s["preset"] !== w["preset"] && s["preset"] !== undefined) out.push(`secret ${k} is now sent to preset ${String(s["preset"])}`);
    const moreHosts = uncovered(d, strings(w["hosts"]), strings(s["hosts"]));
    if (moreHosts.length) out.push(`secret ${k} is now sent to ${list(moreHosts)}`);
    if (s["ref"] !== w["ref"] && typeof s["ref"] === "string") out.push(`secret ${k} reads another reference: ${s["ref"]}`);
    if (out.length === before) {
      const changed = [...new Set([...Object.keys(w), ...Object.keys(s)])].filter((f) => stableJson(w[f]) !== stableJson(s[f])).sort();
      out.push(`secret ${k} is sent differently (${changed.join(", ")})`);
    }
  }

  const aEnv = obj(a["env"]);
  for (const [k, v] of Object.entries(obj(b["env"]))) {
    if (isRef(v) && aEnv[k] !== v) out.push(`variable ${k} reads ${String(v)}`);
  }
  const aFrom = (Array.isArray(a["envFrom"]) ? a["envFrom"] : []).map(stableJson);
  for (const src of Array.isArray(b["envFrom"]) ? b["envFrom"] : []) {
    if (aFrom.includes(stableJson(src))) continue;
    const env = obj(obj(src)["onepassword"])["environment"];
    out.push(`every variable of 1Password Environment ${typeof env === "string" ? env : "(unknown)"}`);
  }

  const aRepos = new Map((Array.isArray(a["repos"]) ? a["repos"] : []).map((r) => [repoKey(obj(r)), obj(r)]));
  for (const raw of Array.isArray(b["repos"]) ? b["repos"] : []) {
    const r = obj(raw);
    const url = str(r["url"]);
    if (url === undefined) continue;
    const secret = str(obj(r["auth"])["secret"]);
    const was = aRepos.get(repoKey(r));
    if (!was) out.push(`checks out ${url}${secret ? ` with secret ${secret}` : ""}${r["path"] !== undefined ? ` to ${String(r["path"])}` : ""}`);
    else if (secret !== undefined && secret !== str(obj(was["auth"])["secret"])) out.push(`checks out ${url} with secret ${secret}`);
  }

  const aFiles = obj(a["files"]);
  for (const [path, f] of Object.entries(obj(b["files"]))) {
    if (!(path in aFiles)) out.push(`writes file ${path}`);
    else if (stableJson(aFiles[path]) !== stableJson(f)) out.push(`file ${path} changes`);
  }

  const script = bSetup["script"];
  const asRoot = bSetup["asRoot"] !== false;
  if (script !== undefined && stableJson(script) !== stableJson(aSetup["script"])) {
    out.push(aSetup["script"] === undefined ? `a setup script${asRoot ? ", run as root" : ""}` : "the setup script changes");
  }
  if (!fresh && aSetup["script"] !== undefined && script !== undefined && asRoot && aSetup["asRoot"] === false) out.push("setup runs as root");
  const ready = str(obj(bSetup["ready"])["command"]);
  if (ready !== undefined && ready !== str(obj(aSetup["ready"])["command"])) out.push(`the ready check runs ${ready}`);

  if (!fresh) {
    const aIso = a["minIsolation"];
    const bIso = b["minIsolation"];
    if (typeof aIso === "string" && (bIso === undefined || strength(ISOLATION_STRENGTH, bIso, 0) < strength(ISOLATION_STRENGTH, aIso, 0))) {
      out.push(`isolation floor lowered from ${aIso} to ${typeof bIso === "string" ? bIso : "any"}`);
    }
    const aProt = a["minSecretProtection"];
    const bProt = b["minSecretProtection"];
    if (typeof aProt === "string" && (bProt === undefined || strength(SECRET_PROTECTION_STRENGTH, bProt, 0) < strength(SECRET_PROTECTION_STRENGTH, aProt, 0))) {
      out.push(`secret protection floor lowered from ${aProt} to ${typeof bProt === "string" ? bProt : "any"}`);
    }
    if (Array.isArray(a["providers"])) {
      if (!Array.isArray(b["providers"])) out.push("may run on any provider (no list any more)");
      else {
        const more = added(strings(a["providers"]), strings(b["providers"]));
        if (more.length) out.push(`may run on ${list(more)}`);
      }
    }
    const unexcluded = added(strings(b["exclude"]), strings(a["exclude"]));
    if (unexcluded.length) out.push(`may run on ${list(unexcluded)} (no longer excluded)`);
    const aMax = a["maxTimeoutSec"];
    const bMax = b["maxTimeoutSec"];
    if (typeof aMax === "number" && (typeof bMax !== "number" || bMax > aMax)) out.push(`boxes may live ${typeof bMax === "number" ? `up to ${bMax}s` : "without a cap"} (was ${aMax}s)`);
    const unlocked = added(strings(b["locked"]), strings(a["locked"]));
    if (unlocked.length) out.push(`a request may now set ${list(unlocked)} (no longer locked)`);
  }
  return out;
}
