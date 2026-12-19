// Prepared builds: an environment set up once on a provider, so later boxes start from the result
// instead of running setup again. Builds are state, so they get one representation (BuildRecord,
// in `LedgerData.environmentBuilds`) and one function that decides their moves (`transitionBuild`),
// like state.ts, jobs/state.ts and marks.ts:
//
//   queued ──claim(lease)──▶ building ──built──▶ ready ──retire──▶ retired ──deleted──▶ gone
//      ▲                        │  ▲                                  ▲
//      │                        │  └─ snapshotted (ref known)         │
//      └──leaseLapsed───────────┤                                     │
//                               └──failed──▶ failed (claimable again after a backoff, until
//                                            environments.maxBuildAttempts; never when uncacheable)
//
// What is never stored: whether a ready build can still be used (the provider's expiry passed, the
// adapter's prepare version changed) and whether a failed one will be retried. `buildStatus` works
// both out on read; routing (candidates.ts) and every surface call it.
//
// The key is `<env>@<hash>/<provider>`, where `hash` is the build's cache key: what goes into the
// artifact (the start, setup and its network, files, repositories baked at full commit ids, the
// provider and the adapter's prepare version), not the environment's whole version. Editing an
// environment's description or runtime size keeps its builds; editing its setup supersedes them, and
// the sweep retires the old ones after a grace period.

import { createHash } from "node:crypto";
import type { LedgerData } from "../ledger.js";
import type { SandboxRecord } from "../state.js";
import type { ProviderAdapter, ResolvedSpec } from "../types.js";
import { canonicalJson } from "./store.js";
import type { AppliedEnvironment, RepoSpec } from "./types.js";

export type BuildState = "queued" | "building" | "ready" | "failed" | "retired";
export const BUILD_STATES: readonly BuildState[] = ["queued", "building", "ready", "failed", "retired"];

/** How a build makes its artifact: a set-up box snapshotted (`snapshotForReuse`), or a recipe (`buildPrepared`). */
export type BuildVia = "snapshot" | "recipe";

export interface BuildRecord {
  /** `<env>@<hash>/<provider>`, its key in `LedgerData.environmentBuilds`. */
  key: string;
  /** The environment's name. */
  environment: string;
  /** The environment version it was queued for (`<environment>@<version>` looks it up). */
  version: string;
  /** The build's cache key: 12 hex characters (prepareHash). */
  hash: string;
  provider: string;
  /** The artifact's name on the provider: `sbr-<env>-<hash12>`, in the provider's alphabet. */
  artifact: string;
  state: BuildState;
  via: BuildVia;
  /** The adapter's `info.prepareVersion` when it was queued. */
  prepareVersion: string;
  /** Claims so far (each claim is one attempt). */
  attempts: number;
  createdAt: string;
  updatedAt: string;
  /** What `create` takes as `prepared.ref`. Set from `snapshotted` on (a crash after it leaves the sweep something to delete). */
  ref?: string;
  bytes?: number;
  /** When the provider deletes the artifact by itself. */
  expiresAt?: string;
  buildMs?: number;
  /** How long the setup script took on the build box. */
  setupMs?: number;
  lastError?: string;
  /** Set with `failed`: why this build may never be made (setup writes a secret to disk). Never retried. */
  uncacheable?: string;
  /** While building: who holds it, and until when. */
  lease?: { owner: string; until: string };
  /** A failed build is not claimed again before this (backoff). */
  notBefore?: string;
  readyAt?: string;
  /** The last create that started from it. Superseded builds are retired a grace period after this. */
  usedAt?: string;
  retiredAt?: string;
  /** The current attempt's build box (router id), for `sbr show`. */
  sandboxId?: string;
}

/** What identifies a build before it exists: everything `queue` needs. */
export type PlannedBuild = Pick<BuildRecord, "key" | "environment" | "version" | "hash" | "provider" | "artifact" | "via" | "prepareVersion">;

export type BuildEvent =
  /** Queue a build (a lazy create, or `prepare`). `reset` (a person asked): a failed one starts its attempts over. */
  | { type: "queue"; build: PlannedBuild; reset?: boolean }
  | { type: "claim"; owner: string; leaseSec: number; maxAttempts: number }
  /** The artifact exists: its ref goes on the record before anything else can fail. */
  | { type: "snapshotted"; owner: string; ref: string; expiresAt?: string; bytes?: number; sandboxId?: string }
  | { type: "built"; owner: string; ref: string; buildMs: number; setupMs?: number; expiresAt?: string; bytes?: number }
  /** The attempt failed; whatever artifact it made was deleted first. */
  | { type: "failed"; owner: string; error: string; uncacheable?: string }
  /** The holder's lease ran out (its process died); any artifact it left was deleted first. */
  | { type: "leaseLapsed"; maxAttempts: number }
  | { type: "used" }
  | { type: "retire"; reason: string }
  /** The provider no longer has the artifact. */
  | { type: "deleted" };

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string | undefined) => (s === undefined ? Number.NaN : Date.parse(s));

/** How long a failed build waits before it is claimed again: 1 min, 4 min, 16 min, at most an hour. */
export function backoffMs(attempts: number): number {
  return Math.min(3_600_000, 60_000 * 4 ** Math.max(0, attempts - 1));
}

const holds = (rec: BuildRecord, owner: string, now: number) => rec.state === "building" && rec.lease?.owner === owner && ms(rec.lease.until) > now;

/**
 * The only function that moves a build. Pure: returns the new record, `undefined` for one that is
 * gone, or the record unchanged when the event doesn't apply (a lease someone else holds, a build
 * already ready). The caller compares to see whether it took.
 */
export function transitionBuild(rec: BuildRecord | undefined, ev: BuildEvent, now: number): BuildRecord | undefined {
  const at = iso(now);
  if (!rec) {
    if (ev.type !== "queue") return undefined;
    return { ...ev.build, state: "queued", attempts: 0, createdAt: at, updatedAt: at };
  }
  const base = { ...rec, updatedAt: at };
  switch (ev.type) {
    case "queue": {
      // A ready build of a stale version of the adapter can't share this key (the version is in it).
      if (rec.state === "queued" || rec.state === "building" || rec.state === "ready" || rec.state === "retired") return rec;
      if (rec.uncacheable && !ev.reset) return rec;
      if (!ev.reset) return rec; // failed: its own backoff re-claims it
      const out: BuildRecord = { ...base, ...ev.build, state: "queued", attempts: 0 };
      delete out.lastError;
      delete out.uncacheable;
      delete out.notBefore;
      return out;
    }
    case "claim": {
      if (!claimable(rec, now, ev.maxAttempts)) return rec;
      const out: BuildRecord = { ...base, state: "building", attempts: rec.attempts + 1, lease: { owner: ev.owner, until: iso(now + ev.leaseSec * 1000) } };
      delete out.notBefore;
      delete out.ref;
      return out;
    }
    case "snapshotted":
      if (!holds(rec, ev.owner, now)) return rec;
      return {
        ...base,
        ref: ev.ref,
        ...(ev.expiresAt === undefined ? {} : { expiresAt: ev.expiresAt }),
        ...(ev.bytes === undefined ? {} : { bytes: ev.bytes }),
        ...(ev.sandboxId === undefined ? {} : { sandboxId: ev.sandboxId }),
      };
    case "built": {
      if (!holds(rec, ev.owner, now)) return rec;
      const out: BuildRecord = {
        ...base,
        state: "ready",
        ref: ev.ref,
        buildMs: ev.buildMs,
        readyAt: at,
        ...(ev.setupMs === undefined ? {} : { setupMs: ev.setupMs }),
        ...(ev.expiresAt === undefined ? {} : { expiresAt: ev.expiresAt }),
        ...(ev.bytes === undefined ? {} : { bytes: ev.bytes }),
      };
      delete out.lease;
      delete out.lastError;
      return out;
    }
    case "failed": {
      if (!holds(rec, ev.owner, now)) return rec;
      const out: BuildRecord = { ...base, state: "failed", lastError: ev.error.slice(0, 2000), notBefore: iso(now + backoffMs(rec.attempts)) };
      if (ev.uncacheable) out.uncacheable = ev.uncacheable;
      delete out.lease;
      delete out.ref;
      return out;
    }
    case "leaseLapsed": {
      if (rec.state !== "building" || !rec.lease || ms(rec.lease.until) > now) return rec;
      const error = `the router building it stopped (its lease ran out at ${rec.lease.until})`;
      const out: BuildRecord =
        rec.attempts >= ev.maxAttempts
          ? { ...base, state: "failed", lastError: error, notBefore: iso(now + backoffMs(rec.attempts)) }
          : { ...base, state: "queued", lastError: error };
      delete out.lease;
      delete out.ref;
      return out;
    }
    case "used":
      return rec.state === "ready" ? { ...base, usedAt: at } : rec;
    case "retire":
      if (rec.state === "building" || rec.state === "retired") return rec;
      // Nothing on the provider to delete: gone at once.
      if (rec.ref === undefined) return undefined;
      return { ...base, state: "retired", retiredAt: at, lastError: ev.reason };
    case "deleted":
      return rec.state === "retired" ? undefined : rec;
  }
}

/** Whether a build may be claimed now: queued, or failed with attempts left and its backoff over. */
export function claimable(rec: BuildRecord, now: number, maxAttempts: number): boolean {
  if (rec.state === "queued") return true;
  if (rec.state !== "failed" || rec.uncacheable) return false;
  return rec.attempts < maxAttempts && !(ms(rec.notBefore) > now);
}

/** A build's status as every surface shows it, worked out on read. */
export type BuildStatus = "queued" | "building" | "ready" | "stale" | "retrying" | "failed" | "retired";

export interface BuildView extends BuildRecord {
  status: BuildStatus;
  /** A create on its provider would start from it now. */
  usable: boolean;
  /** Why it is stale, failed for good or retrying. */
  why?: string;
  /** It is the build the environment's current version would use on its provider (`environments.builds`). */
  current?: boolean;
}

/**
 * What a build is now: `ready` builds read as `stale` once the provider's expiry has passed or the
 * adapter's prepare version moved on; `failed` ones as `retrying` while attempts are left.
 */
export function buildStatus(rec: BuildRecord, now: number, o: { prepareVersion?: string; maxAttempts: number }): BuildView {
  const view = (status: BuildStatus, why?: string): BuildView => ({ ...rec, status, usable: status === "ready", ...(why ? { why } : {}) });
  switch (rec.state) {
    case "ready":
      if (ms(rec.expiresAt) <= now) return view("stale", `the provider's artifact expired at ${rec.expiresAt}`);
      if (o.prepareVersion !== rec.prepareVersion) return view("stale", `the adapter's prepare version is now ${o.prepareVersion ?? "none"} (built with ${rec.prepareVersion})`);
      return view("ready");
    case "failed":
      if (rec.uncacheable) return view("failed", `not cacheable: ${rec.uncacheable}`);
      if (rec.attempts < o.maxAttempts) return view("retrying", `attempt ${rec.attempts} of ${o.maxAttempts} failed; next after ${rec.notBefore}`);
      return view("failed", `gave up after ${rec.attempts} attempts`);
    default:
      return view(rec.state);
  }
}

/** Checks a build read back from a ledger file. */
export function validateBuild(key: string, b: BuildRecord): string | undefined {
  if (!b || typeof b !== "object") return "not an object";
  if (b.key !== key) return `its key says ${String(b.key)}`;
  if (!BUILD_STATES.includes(b.state)) return `unknown state ${String(b.state)}`;
  if (typeof b.provider !== "string" || typeof b.environment !== "string" || typeof b.hash !== "string") return "missing environment, hash or provider";
  if (b.state === "building" && !b.lease) return "building without a lease";
  if ((b.state === "ready" || b.state === "retired") && typeof b.ref !== "string") return `${b.state} without a ref`;
  return undefined;
}

// ------------------------------------------------------------------ the cache key

/** Whether an adapter can prepare at all. */
export function canPrepare(adapter: ProviderAdapter): boolean {
  return Boolean(adapter.info.prepareVersion && (adapter.snapshotForReuse || adapter.buildPrepared));
}

const FULL_COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Whether a repository goes into prepared artifacts: only at a full commit id (and not `bake: false`). Others are fetched fresh on every create. */
export function bakedRepo(repo: RepoSpec): boolean {
  return repo.bake !== false && repo.ref !== undefined && FULL_COMMIT.test(repo.ref);
}

/** Whether a merged spec's environment may be prepared at all (`setup.cacheable`, and something to prepare). */
export function cacheable(applied: AppliedEnvironment | undefined): boolean {
  if (!applied || applied.setup?.cacheable === false) return false;
  return applied.setup?.script !== undefined || Boolean(applied.repos?.some(bakedRepo)) || Boolean(applied.files && Object.keys(applied.files).length);
}

const keyCache = new WeakMap<AppliedEnvironment, Map<string, string>>();

/**
 * The build's cache key: sha256 over what goes into the artifact, first 12 hex characters. The
 * start (image, this provider's template, OS), the setup script and how it runs, the network setup
 * runs with, the files, repositories baked at full commit ids, the provider and its adapter's
 * prepare version. Not the runtime network, size, env or the readiness check, which a create
 * from the artifact applies itself.
 */
export function prepareHash(spec: ResolvedSpec, provider: string, prepareVersion: string): string {
  const applied = spec.environment!;
  let byProvider = keyCache.get(applied);
  if (!byProvider) keyCache.set(applied, (byProvider = new Map()));
  const memo = `${provider}\n${prepareVersion}\n${spec.image ?? ""}\n${spec.template?.[provider] ?? ""}`;
  const hit = byProvider.get(memo);
  if (hit) return hit;
  const s = applied.setup;
  const input = {
    start: { image: spec.image, template: spec.template?.[provider], os: spec.os },
    setup: s ? { script: s.script, asRoot: s.asRoot, cwd: s.cwd, network: s.network ?? spec.network } : undefined,
    files: applied.files,
    repos: (applied.repos ?? []).filter(bakedRepo).map((r) => ({ url: r.url, ref: r.ref, path: r.path, via: r.via, depth: r.depth })),
    provider,
    prepareVersion,
  };
  const out = createHash("sha256").update(canonicalJson(input)).digest("hex").slice(0, 12);
  byProvider.set(memo, out);
  return out;
}

/** `<env>@<hash>/<provider>`. */
export const buildKey = (environment: string, hash: string, provider: string) => `${environment}@${hash}/${provider}`;

/**
 * An artifact's name: `sbr-<env>-<hash12>-<ledger id>`, at most `max` characters (the environment's
 * name is shortened, never the hash or the id), so names never collide, an orphan is recognisable
 * by its prefix, and whose it is by its last part. The router names every build it queues with its
 * ledger's id; without `owner` (plans, before a ledger has one), `sbr-<env>-<hash12>`.
 */
export function artifactName(environment: string, hash: string, owner?: string, max = 63): string {
  const tail = owner ? `-${owner}` : "";
  const room = Math.max(1, max - 5 - hash.length - tail.length);
  const env = environment.slice(0, room).replace(/-+$/, "") || "env";
  return `sbr-${env}-${hash}${tail}`;
}

/** The prefix every artifact the router makes starts with (the orphan sweep lists by it). */
export const ARTIFACT_PREFIX = "sbr-";

/** What a build for `spec`'s environment on `adapter` would be. Undefined when the adapter can't prepare or there is nothing to prepare. */
export function plannedBuild(spec: ResolvedSpec, adapter: ProviderAdapter): PlannedBuild | undefined {
  const applied = spec.environment;
  if (!applied || !cacheable(applied) || !canPrepare(adapter)) return undefined;
  const provider = adapter.info.id;
  const prepareVersion = adapter.info.prepareVersion!;
  const hash = prepareHash(spec, provider, prepareVersion);
  return {
    key: buildKey(applied.name, hash, provider),
    environment: applied.name,
    version: applied.version,
    hash,
    provider,
    artifact: artifactName(applied.name, hash),
    via: adapter.snapshotForReuse ? "snapshot" : "recipe",
    prepareVersion,
  };
}

/** The ready, usable build a create of `spec` on `adapter` would start from, if there is one. Read from a ledger snapshot. */
export function preparedBuild(data: LedgerData, spec: ResolvedSpec, adapter: ProviderAdapter, now: number): BuildRecord | undefined {
  const planned = plannedBuild(spec, adapter);
  if (!planned) return undefined;
  const rec = data.environmentBuilds[planned.key];
  if (!rec) return undefined;
  return buildStatus(rec, now, { prepareVersion: adapter.info.prepareVersion, maxAttempts: 1 }).usable ? rec : undefined;
}

// ------------------------------------------------------------------ setup time, for routing

/** Bring-ups considered per provider (newest first). */
const SETUP_SAMPLES = 5;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : undefined;
};

/**
 * How long an environment's setup takes on a provider, from the bring-ups the ledger recorded (the
 * median of the newest few that ran the script; boxes started from a prepared artifact don't
 * count). Without one on this provider, the median across every provider, since a script takes
 * roughly as long anywhere. Undefined when it never ran. Derived on read.
 */
export function measuredSetupMs(data: LedgerData, environment: string, provider: string): number | undefined {
  const mine: { at: string; ms: number }[] = [];
  const all: { at: string; ms: number }[] = [];
  for (const rec of Object.values(data.sandboxes) as SandboxRecord[]) {
    const env = rec.environment;
    const ms = env?.bringUp?.setupMs;
    if (env?.name !== environment || ms === undefined || env.start === "prepared" || env.bringUp?.state !== "done") continue;
    const s = { at: rec.createdAt, ms };
    all.push(s);
    if (rec.provider === provider) mine.push(s);
  }
  const pick = (xs: { at: string; ms: number }[]) => median(xs.sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, SETUP_SAMPLES).map((x) => x.ms));
  return mine.length ? pick(mine) : pick(all);
}

// ------------------------------------------------------------------ the secret-baking check

/** The variable the build's marker travels in, passed per exec like every other variable on a build box. */
export const CANARY_ENV = "SBR_PREPARE_CANARY";

/** The shortest variable value the check looks for: shorter ones match too much by chance (`1`, `true`, `prod`). */
export const MIN_SECRET_SEARCH_LENGTH = 8;

/**
 * What the check box searches for, each a needle and what to call a hit (never the value): the
 * build's marker, and every secret value the build box got (variables read from references or
 * envFrom), as given and as base64 (its first whole groups, which every encoding of the value starts
 * with), so a script that writes `$NPM_TOKEN` to a file by name is caught, not only a dump of the
 * environment.
 */
export function searchNeedles(canary: string, secrets: Record<string, string>): { needle: string; what: string }[] {
  const out = [{ needle: canary, what: "the build's marker" }];
  const seen = new Set([canary]);
  for (const [name, value] of Object.entries(secrets).sort(([a], [b]) => a.localeCompare(b))) {
    if (value.length < MIN_SECRET_SEARCH_LENGTH) continue;
    const bytes = Buffer.from(value, "utf8");
    const b64 = bytes.subarray(0, bytes.length - (bytes.length % 3)).toString("base64");
    for (const [needle, what] of [
      [value, `the value of ${name}`],
      [b64, `the value of ${name}, base64-encoded`],
    ] as const) {
      if (needle.length < MIN_SECRET_SEARCH_LENGTH || seen.has(needle)) continue;
      seen.add(needle);
      out.push({ needle, what });
    }
  }
  return out;
}

/** The variables that carry the needles to the check box: each split in two, so no single variable holds one. */
export function needleEnv(needles: { needle: string }[]): Record<string, string> {
  const env: Record<string, string> = {};
  needles.forEach(({ needle }, i) => {
    const half = Math.floor(needle.length / 2);
    env[`SBR_NEEDLE_${i}_A`] = needle.slice(0, half);
    env[`SBR_NEEDLE_${i}_B`] = needle.slice(half);
  });
  return env;
}

/**
 * A shell script that looks for each of `count` needles on a box started from the artifact: in
 * files under /etc, $HOME, /root and the setup's scratch directory (its log), and in every
 * process's environment. Each needle comes split in two variables (`needleEnv`) and is joined in an
 * unexported shell variable, so the search itself never holds one in an environment. Prints
 * `hit <index> <where>` for the first it finds, or `clean`.
 */
export function canarySearchScript(count = 1): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i++) lines.push(`n${i}="\${SBR_NEEDLE_${i}_A}\${SBR_NEEDLE_${i}_B}"`, `unset SBR_NEEDLE_${i}_A SBR_NEEDLE_${i}_B`);
  lines.push(`[ \${#n0} -ge 16 ] || { echo "no marker"; exit 2; }`);
  for (let i = 0; i < count; i++) {
    lines.push(
      `f=$(grep -rlsF -- "$n${i}" /etc "$HOME" /root /tmp/sbr-env 2>/dev/null | head -n 1)`,
      `if [ -n "$f" ]; then echo "hit ${i} file $f"; exit 0; fi`,
      `for e in /proc/[0-9]*/environ; do if tr '\\000' '\\n' < "$e" 2>/dev/null | grep -qF -- "$n${i}"; then echo "hit ${i} environment of $(dirname "$e")"; exit 0; fi; done`,
    );
  }
  lines.push("echo clean");
  return lines.join("\n");
}

// ------------------------------------------------------------------ the declarative recipe

/** A Dockerfile for a declarative build: the base, the files (inlined), the setup script as one `RUN`. */
export function recipeDockerfile(base: string, applied: AppliedEnvironment): string {
  const lines = [`FROM ${base}`];
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  for (const [to, f] of Object.entries(applied.files ?? {})) {
    if (!("content" in f)) continue;
    const content = f.encoding === "base64" ? f.content : b64(f.content);
    const path = to.startsWith("/") ? to : `$HOME/${to}`;
    const mode = f.mode === undefined ? "" : ` && chmod ${f.mode.toString(8)} "${path}"`;
    lines.push(`RUN mkdir -p "$(dirname "${path}")" && echo ${content} | base64 -d > "${path}"${mode}`);
  }
  if (applied.setup?.script !== undefined) {
    const cwd = applied.setup.cwd ? (applied.setup.cwd.startsWith("/") ? applied.setup.cwd : `$HOME/${applied.setup.cwd}`) : "$HOME";
    lines.push(`RUN mkdir -p /tmp/sbr-env && echo ${b64(applied.setup.script)} | base64 -d > /tmp/sbr-env/setup.sh && cd "${cwd}" && if command -v bash >/dev/null; then bash -euo pipefail /tmp/sbr-env/setup.sh; else sh -eu /tmp/sbr-env/setup.sh; fi`);
  }
  return `${lines.join("\n")}\n`;
}
