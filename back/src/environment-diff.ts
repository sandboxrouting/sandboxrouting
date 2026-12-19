// What changed between two versions of an environment, and what the newer one allows that the
// older one didn't (docs/environments-plan.md, section 11: widening is visible). Pure, so the
// dashboard's editor runs the same code back writes to environment_events: it imports this file
// through the @sandboxrouting/back package (`@sandboxrouting/back/environment-diff`). It imports
// nothing, so the browser bundle gets this file alone.
//
// Specs here are plain JSON as stored (EnvironmentSpec); fields this file doesn't know are diffed
// but never called a widening.

type Json = unknown;
type Obj = Record<string, Json>;

const isObj = (v: Json): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: Json): Obj => (isObj(v) ? v : {});
const strings = (v: Json): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** JSON with object keys sorted, so equal content compares equal. */
export function stableJson(v: Json): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableJson(x))).join(",")}]`;
  const entries = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(",")}}`;
}

export interface SpecChange {
  /** Dotted path into the spec, e.g. `network.allow` or `env.HF_TOKEN`. Arrays change as a whole. */
  path: string;
  /** Absent: the field is new. */
  before?: Json;
  /** Absent: the field was removed. */
  after?: Json;
}

const pathOf = (base: string, key: string) => (base ? `${base}.${key}` : key);

/** Every field that differs, objects walked key by key, arrays and values compared whole. */
export function specChanges(before: Json, after: Json, base = ""): SpecChange[] {
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => {
      const a = before[k];
      const b = after[k];
      if (a === undefined && b === undefined) return [];
      if (a === undefined) return [{ path: pathOf(base, k), after: b }];
      if (b === undefined) return [{ path: pathOf(base, k), before: a }];
      return specChanges(a, b, pathOf(base, k));
    });
  }
  if (stableJson(before) === stableJson(after)) return [];
  return [{ path: base || "(spec)", ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }];
}

// ---------------------------------------------------------------- widening

const MODE_WIDTH: Record<string, number> = { none: 0, limited: 1, open: 2 };
const ENFORCEMENT: Record<string, number> = { advisory: 0, router: 1, provider: 2 };
const ISOLATION: Record<string, number> = { container: 0, gvisor: 1, microvm: 2, vm: 2 };
const PROTECTION: Record<string, number> = { injected: 0, brokered: 1, sealed: 2, native: 3 };

interface Net {
  mode: string;
  allow: string[];
  presets: string[];
  deny: string[];
  minEnforcement: string;
  dns: boolean;
}

/** A policy with its defaults filled in: no policy is `open`, limited's DNS is on, enforcement `router`. */
function net(v: Json): Net {
  const n = obj(v);
  const mode = typeof n["mode"] === "string" && n["mode"] in MODE_WIDTH ? n["mode"] : "open";
  return {
    mode,
    allow: strings(n["allow"]).map((s) => s.toLowerCase()),
    presets: strings(n["presets"]),
    deny: strings(n["deny"]).map((s) => s.toLowerCase()),
    minEnforcement: typeof n["minEnforcement"] === "string" && n["minEnforcement"] in ENFORCEMENT ? n["minEnforcement"] : "router",
    dns: n["dns"] !== false,
  };
}

const CLOSED: Net = { mode: "none", allow: [], presets: [], deny: [], minEnforcement: "provider", dns: false };
const added = (before: string[], after: string[]) => after.filter((x) => !before.includes(x));
const list = (xs: string[], max = 8) => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`);

function networkWidens(a: Net, b: Net, label: string): string[] {
  const out: string[] = [];
  if (b.mode !== "none" && MODE_WIDTH[b.mode]! > MODE_WIDTH[a.mode]!) {
    out.push(b.mode === "open" ? `${label} is open: any host` : `${label} goes from "${a.mode}" to "${b.mode}"`);
  }
  if (b.mode === "limited") {
    const was = a.mode === "limited" ? a : CLOSED;
    const hosts = added(was.allow, b.allow);
    if (hosts.length) out.push(`${label} may reach ${list(hosts)}`);
    const presets = added(was.presets, b.presets);
    if (presets.length) out.push(`${label} may reach the hosts of preset${presets.length === 1 ? "" : "s"} ${list(presets)}`);
    if (b.dns && !(a.mode === "limited" && a.dns)) out.push(`${label} may use any DNS resolver`);
  }
  if (b.mode !== "none") {
    const unrefused = a.mode === "none" ? [] : added(b.deny, a.deny);
    if (unrefused.length) out.push(`${label} no longer refuses ${list(unrefused)}`);
  }
  if (b.mode === "limited" && ENFORCEMENT[b.minEnforcement]! < ENFORCEMENT[a.mode === "limited" ? a.minEnforcement : "router"]!) {
    out.push(b.minEnforcement === "advisory" ? `${label} may be advisory only (nothing stops code that ignores the proxy)` : `${label} may be enforced by the router's proxy, not only by the provider`);
  }
  return out;
}

const isRef = (v: Json) => typeof v === "string" && /^op:\/\//.test(v);

/**
 * What `after` allows that `before` didn't, one sentence each: more hosts on the network, more
 * secrets or secrets sent to more places, a weaker isolation or protection floor, providers it may
 * now run on, longer lives. `before` undefined (a new environment): what it allows at all, from
 * nothing. An empty list: nothing widened.
 */
export function widening(before: Json | undefined, after: Json): string[] {
  const fresh = before === undefined;
  const a = obj(before);
  const b = obj(after);
  const out: string[] = [];

  const aNet = fresh ? CLOSED : net(a["network"]);
  const bNet = net(b["network"]);
  out.push(...networkWidens(aNet, bNet, "network"));
  const aSetup = obj(a["setup"]);
  const bSetup = obj(b["setup"]);
  // During setup the box has setup.network when given, else the runtime network.
  if (bSetup["network"] !== undefined) {
    const aSetupNet = fresh ? CLOSED : aSetup["network"] !== undefined ? net(aSetup["network"]) : aNet;
    out.push(...networkWidens(aSetupNet, net(bSetup["network"]), "setup network"));
  }

  const aSecrets = obj(a["secrets"]);
  for (const [k, v] of Object.entries(obj(b["secrets"]))) {
    const s = obj(v);
    const where = typeof s["preset"] === "string" ? `preset ${s["preset"]}` : strings(s["hosts"]).length ? list(strings(s["hosts"])) : "its hosts";
    const was = aSecrets[k];
    if (was === undefined) {
      out.push(`secret ${k} (${typeof s["ref"] === "string" ? s["ref"] : "a reference"}), sent to ${where}`);
      continue;
    }
    const w = obj(was);
    const moreHosts = added(strings(w["hosts"]), strings(s["hosts"]));
    if (s["preset"] !== w["preset"] && s["preset"] !== undefined) out.push(`secret ${k} is now sent to preset ${String(s["preset"])}`);
    if (moreHosts.length) out.push(`secret ${k} is now sent to ${list(moreHosts)}`);
    if (s["ref"] !== w["ref"] && typeof s["ref"] === "string") out.push(`secret ${k} reads another reference: ${s["ref"]}`);
  }

  const aEnv = obj(a["env"]);
  for (const [k, v] of Object.entries(obj(b["env"]))) {
    if (isRef(v) && aEnv[k] !== v) out.push(`variable ${k} reads ${String(v)}`);
  }
  const aFrom = (Array.isArray(a["envFrom"]) ? a["envFrom"] : []).map(stableJson);
  for (const src of Array.isArray(b["envFrom"]) ? b["envFrom"] : []) {
    if (aFrom.includes(stableJson(src))) continue;
    const env = obj(obj(obj(src)["onepassword"]))["environment"];
    out.push(`every variable of 1Password Environment ${typeof env === "string" ? env : "(unknown)"}`);
  }

  const aRepos = (Array.isArray(a["repos"]) ? a["repos"] : []).map((r) => obj(r)["url"]);
  for (const r of Array.isArray(b["repos"]) ? b["repos"] : []) {
    const url = obj(r)["url"];
    if (typeof url === "string" && !aRepos.includes(url)) out.push(`checks out ${url}${obj(obj(r)["auth"])["secret"] ? " with a token" : ""}`);
  }

  if (!fresh) {
    const aIso = a["minIsolation"];
    const bIso = b["minIsolation"];
    if (typeof aIso === "string" && (bIso === undefined || (typeof bIso === "string" && (ISOLATION[bIso] ?? 0) < (ISOLATION[aIso] ?? 0)))) {
      out.push(`isolation floor lowered from ${aIso} to ${typeof bIso === "string" ? bIso : "any"}`);
    }
    const aProt = a["minSecretProtection"];
    const bProt = b["minSecretProtection"];
    if (typeof aProt === "string" && (bProt === undefined || (typeof bProt === "string" && (PROTECTION[bProt] ?? 0) < (PROTECTION[aProt] ?? 0)))) {
      out.push(`secret protection floor lowered from ${aProt} to ${typeof bProt === "string" ? bProt : "any"}`);
    }
    const aProviders = a["providers"];
    if (Array.isArray(aProviders)) {
      if (!Array.isArray(b["providers"])) out.push("may run on any provider (no list any more)");
      else {
        const more = added(strings(aProviders), strings(b["providers"]));
        if (more.length) out.push(`may run on ${list(more)}`);
      }
    }
    const unexcluded = added(strings(b["exclude"]), strings(a["exclude"]));
    if (unexcluded.length) out.push(`may run on ${list(unexcluded)} (no longer excluded)`);
    const aMax = a["maxTimeoutSec"];
    const bMax = b["maxTimeoutSec"];
    if (typeof aMax === "number" && (typeof bMax !== "number" || bMax > aMax)) out.push(`boxes may live ${typeof bMax === "number" ? `up to ${bMax}s` : "without a cap"} (was ${aMax}s)`);
  }
  return out;
}
