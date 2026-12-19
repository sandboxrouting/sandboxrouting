// Using an environment: its fields are the defaults, and the request's own fields merge over them
// by one table (docs/environments.md, "Merge rules"). Security fields only tighten; repos, files
// and setup are the environment's alone. Pure: one function, tested row by row.

import { SandboxRouterError } from "../errors.js";
import { ISOLATION_STRENGTH, SECRET_PROTECTION_STRENGTH, type SandboxSpec } from "../types.js";
import { coveredBy, parseNetworkEntries } from "./entries.js";
import { expandPresets, NETWORK_PRESETS, type NetworkPreset } from "./presets.js";
import {
  NETWORK_ENFORCEMENT_STRENGTH,
  NETWORK_MODE_WIDTH,
  type AppliedEnvironment,
  type EnvironmentVersion,
  type LockableField,
  type NetworkEnforcement,
  type NetworkPolicy,
} from "./types.js";

export interface MergeResult {
  /** An ordinary request: the rest of the router sees nothing else. */
  spec: SandboxSpec;
  /** What bring-up still does with the environment after the box is made. */
  applied: AppliedEnvironment;
}

/** Fields only an environment may carry: a request can't add or remove setup. */
export const ENVIRONMENT_ONLY = ["repos", "files", "setup"] as const;

const invalid = (env: string, msg: string) => new SandboxRouterError("invalid", `environment ${env}: ${msg}`);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const union = (a: string[] | undefined, b: string[] | undefined) => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
/** The default minimum enforcement for `limited`: never advisory. */
const DEFAULT_MIN_ENFORCEMENT: NetworkEnforcement = "router";

/**
 * The request merged over the environment. Throws an invalid-request error naming the field when
 * the request breaks a rule: a locked field changed, a timeout over `maxTimeoutSec`, providers that
 * don't intersect, a key in both, a wider network, or repos/files/setup in the request.
 */
export function mergeEnvironment(env: EnvironmentVersion, req: SandboxSpec, opts: { presets?: Record<string, NetworkPreset>; defaultTimeoutSec?: number } = {}): MergeResult {
  const name = env.name;
  const table = opts.presets ?? NETWORK_PRESETS;
  // Presets become hosts here, so everything after (narrowing, the facet, the record) sees exactly what is allowed.
  const e = expandNetworks(env.spec, table, `environment ${name}: network`);
  if (req.network !== undefined) req = { ...req, network: expandPresets(req.network, table, `environment ${name}: network`) };
  const locked = new Set<LockableField>(e.locked ?? []);
  const r = req as SandboxSpec & Record<string, unknown>;
  for (const f of ENVIRONMENT_ONLY) {
    if (r[f] !== undefined) throw invalid(name, `${f} is the environment's own; a request can't add or change it (run per-request work with exec, or a job's setup)`);
  }
  const out: SandboxSpec = { ...req };
  delete out.environment;

  // Request wins, unless locked (then only the same value is accepted).
  const tunable = <K extends "image" | "cpu" | "memoryMiB" | "region" | "strategy" | "os">(k: K) => {
    const mine = e[k];
    if (req[k] === undefined) {
      if (mine !== undefined) (out as Record<string, unknown>)[k] = mine;
      return;
    }
    if (locked.has(k as LockableField) && mine !== undefined && !same(req[k], mine)) {
      throw invalid(name, `${k} is locked to ${JSON.stringify(mine)}; the request asked for ${JSON.stringify(req[k])}`);
    }
  };
  for (const k of ["image", "cpu", "memoryMiB", "region", "strategy", "os"] as const) tunable(k);

  // template: per provider, the request's entry wins, unless locked.
  if (e.template || req.template) {
    if (locked.has("template") && req.template) {
      for (const [p, t] of Object.entries(req.template)) {
        if (e.template?.[p] !== t) throw invalid(name, `template is locked; the request asked for ${JSON.stringify({ [p]: t })}`);
      }
    }
    out.template = { ...e.template, ...req.template };
  }

  // timeoutSec: request wins, up to maxTimeoutSec; the router's default (config) is held to it too.
  const timeoutSec = req.timeoutSec ?? e.timeoutSec;
  if (timeoutSec !== undefined) {
    if (e.maxTimeoutSec !== undefined && timeoutSec > e.maxTimeoutSec) throw invalid(name, `timeoutSec ${timeoutSec} is over its maxTimeoutSec ${e.maxTimeoutSec}`);
    out.timeoutSec = timeoutSec;
  } else if (e.maxTimeoutSec !== undefined && opts.defaultTimeoutSec !== undefined) out.timeoutSec = Math.min(opts.defaultTimeoutSec, e.maxTimeoutSec);
  // execTimeoutSec: both constraints hold, so the larger.
  if (e.execTimeoutSec !== undefined || req.execTimeoutSec !== undefined) out.execTimeoutSec = Math.max(e.execTimeoutSec ?? 0, req.execTimeoutSec ?? 0);

  // env: by key, request wins, unless locked; never a key the environment brokers.
  for (const k of Object.keys(req.env ?? {})) {
    if (e.secrets && Object.hasOwn(e.secrets, k)) throw invalid(name, `${k} is a brokered secret of the environment; the request can't set it in env`);
    if (locked.has("env") && e.env?.[k] !== req.env![k]) throw invalid(name, `env is locked; the request can't set ${k}`);
  }
  if (e.env || req.env) out.env = { ...e.env, ...req.env };
  if (e.envFrom || req.envFrom) out.envFrom = [...(e.envFrom ?? []), ...(req.envFrom ?? [])];

  // secrets: a union; a name in both would silently change where a key goes.
  for (const k of Object.keys(req.secrets ?? {})) {
    if (e.secrets && Object.hasOwn(e.secrets, k)) throw invalid(name, `secrets.${k} is already a secret of the environment; give it once`);
    if (e.env && Object.hasOwn(e.env, k)) throw invalid(name, `${k} is a variable of the environment; the request can't broker it instead`);
  }
  // A binding a repository's `auth` names is the router's alone (it fetches the archive with it):
  // never the box's, so the token can't be used from inside (docs/environments.md, "Repositories").
  const repoOnly = new Set((e.repos ?? []).flatMap((r) => (r.auth ? [r.auth.secret] : [])));
  const boxSecrets = e.secrets ? Object.fromEntries(Object.entries(e.secrets).filter(([k]) => !repoOnly.has(k))) : undefined;
  const merged = { ...boxSecrets, ...req.secrets };
  if (Object.keys(merged).length) out.secrets = merged;
  else delete out.secrets;

  // Security floors: the stronger of the two.
  if (e.minSecretProtection && req.minSecretProtection) {
    out.minSecretProtection =
      SECRET_PROTECTION_STRENGTH[req.minSecretProtection] >= SECRET_PROTECTION_STRENGTH[e.minSecretProtection] ? req.minSecretProtection : e.minSecretProtection;
  } else if (e.minSecretProtection) out.minSecretProtection = e.minSecretProtection;
  if (e.minIsolation && req.minIsolation) {
    // An unknown value is left for resolve() to refuse.
    const known = Object.hasOwn(ISOLATION_STRENGTH, req.minIsolation);
    out.minIsolation = known && ISOLATION_STRENGTH[req.minIsolation] >= ISOLATION_STRENGTH[e.minIsolation] ? req.minIsolation : known ? e.minIsolation : req.minIsolation;
  } else if (e.minIsolation) out.minIsolation = e.minIsolation;

  // network: the request may only narrow, and what it doesn't say is the environment's.
  if (req.network !== undefined) {
    const net = e.network ? inheritNetwork(e.network, req.network) : req.network;
    const problem = e.network ? narrows(e.network, net, table) : undefined;
    if (problem) throw invalid(name, `network: ${problem}; widening is an edit to the environment, by a person`);
    out.network = net;
  } else if (e.network) out.network = e.network;

  // providers: both lists hold, in the environment's order.
  if (e.providers && req.providers) {
    if (locked.has("providers") && !same(req.providers, e.providers)) throw invalid(name, `providers is locked to ${JSON.stringify(e.providers)}`);
    const both = e.providers.filter((p) => req.providers!.includes(p));
    if (!both.length) throw invalid(name, `no provider is in both the environment's list (${e.providers.join(", ")}) and the request's (${req.providers.join(", ")})`);
    out.providers = both;
  } else if (e.providers) out.providers = e.providers;
  const exclude = union(e.exclude, req.exclude);
  if (exclude) out.exclude = exclude;
  const avoid = union(e.avoid, req.avoid);
  if (avoid) out.avoid = avoid;
  // prefer is soft: the request's first.
  const prefer = union(req.prefer, e.prefer);
  if (prefer) out.prefer = prefer;
  const needs = union(e.needs, req.needs) as SandboxSpec["needs"];
  if (needs) out.needs = needs;
  if (e.metadata || req.metadata) out.metadata = { ...e.metadata, ...req.metadata };

  const applied: AppliedEnvironment = {
    name,
    version: env.version,
    hash: env.hash,
    ref: `${name}@${env.version}`,
    ...(e.repos?.length ? { repos: e.repos } : {}),
    ...(e.files && Object.keys(e.files).length ? { files: e.files } : {}),
    ...(e.setup ? { setup: e.setup } : {}),
    ...(e.secrets ? { secrets: e.secrets } : {}),
    ...(e.maxTimeoutSec !== undefined ? { maxTimeoutSec: e.maxTimeoutSec } : {}),
  };
  return { spec: out, applied };
}

/**
 * A request's network over the environment's (both with presets expanded): every field the request
 * doesn't give is the environment's (`allow` with its presets when the request names neither, `dns`,
 * `minEnforcement`), and the deny lists are joined. `narrows` then refuses whatever the result
 * would widen, so an omitted field never loosens what the environment closed.
 */
export function inheritNetwork(env: NetworkPolicy, req: NetworkPolicy): NetworkPolicy {
  const out: NetworkPolicy = { mode: req.mode };
  if (req.allow !== undefined || req.presets !== undefined) {
    if (req.allow !== undefined) out.allow = req.allow;
    if (req.presets !== undefined) out.presets = req.presets;
  } else if (req.mode === "limited" && env.mode === "limited") {
    if (env.allow !== undefined) out.allow = env.allow;
    if (env.presets !== undefined) out.presets = env.presets;
  }
  const deny = union(env.deny, req.deny);
  if (deny) out.deny = deny;
  const minEnforcement = req.minEnforcement ?? env.minEnforcement;
  if (minEnforcement !== undefined) out.minEnforcement = minEnforcement;
  const dns = req.dns ?? env.dns;
  if (dns !== undefined) out.dns = dns;
  return out;
}

/** The spec with its network's and setup network's presets expanded. */
function expandNetworks<T extends { network?: NetworkPolicy; setup?: { network?: NetworkPolicy } }>(spec: T, table: Record<string, NetworkPreset>, where: string): T {
  let out = spec;
  if (spec.network?.presets?.length) out = { ...out, network: expandPresets(spec.network, table, where) };
  if (spec.setup?.network?.presets?.length) out = { ...out, setup: { ...spec.setup, network: expandPresets(spec.setup.network, table, `${where} (setup)`) } };
  return out;
}

/**
 * Why `req` is wider than `env` anywhere, or undefined when it only narrows: its mode is no wider
 * (open > limited > none), every destination it allows is covered by one the environment allows
 * (a host by the same host or a covering `*.` wildcard, an address or CIDR by a covering CIDR), its
 * `minEnforcement` is no weaker, and it doesn't turn DNS on. Presets are compared by their hosts
 * (expanded from `table`), so a request naming a preset whose hosts the environment allows
 * otherwise narrows, and one naming the environment's preset with a changed meaning is still checked
 * host by host. Pass the router's table (`SandboxRouter.networkPresets`): the built-in one doesn't
 * know config's presets. `dns` and `minEnforcement` are compared as given: an omitted `dns` counts
 * as on, so merge first (`inheritNetwork`) when the request may leave fields out.
 */
export function narrows(env: NetworkPolicy, req: NetworkPolicy, table: Record<string, NetworkPreset> = NETWORK_PRESETS): string | undefined {
  if (NETWORK_MODE_WIDTH[req.mode] > NETWORK_MODE_WIDTH[env.mode]) return `mode "${req.mode}" is wider than the environment's "${env.mode}"`;
  if (req.mode === "none") return undefined;
  if (env.dns === false && req.dns !== false) return "the environment turns DNS off";
  const envMin = env.minEnforcement ?? DEFAULT_MIN_ENFORCEMENT;
  const reqMin = req.minEnforcement ?? DEFAULT_MIN_ENFORCEMENT;
  if (NETWORK_ENFORCEMENT_STRENGTH[reqMin] < NETWORK_ENFORCEMENT_STRENGTH[envMin]) return `minEnforcement "${reqMin}" is weaker than the environment's "${envMin}"`;
  if (req.mode === "limited" && env.mode === "limited") {
    let envX: NetworkPolicy;
    let reqX: NetworkPolicy;
    try {
      envX = expandPresets(env, table);
      reqX = expandPresets(req, table);
    } catch (err) {
      return err instanceof Error ? err.message.replace(/^network: /, "") : String(err);
    }
    const outer = parseNetworkEntries(envX.allow);
    const inner = parseNetworkEntries(reqX.allow);
    for (const [i, entry] of inner.entries()) {
      if (!coveredBy(outer, entry)) return `${JSON.stringify(reqX.allow![i])} isn't allowed by the environment`;
    }
  }
  // The environment's deny list stays (the merge keeps it); a request can only add to it.
  return undefined;
}
