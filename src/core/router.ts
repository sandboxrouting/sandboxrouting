// The router: picks a provider for each new sandbox (with a switchable strategy, free usage
// first by default), fails over when a provider refuses, records every sandbox's lifecycle and
// every provider's infrastructure outcomes in the ledger, and routes later calls on a sandbox
// back to the provider that owns it. Jobs (router.jobs) build on it to move work between boxes.

import { dirname, join, resolve as resolvePath } from "node:path";
import { randomBytes } from "node:crypto";
import { ISOLATION_STRENGTH, SANDBOX_OS, SECRET_PROTECTION_STRENGTH, type CreatedSandbox, type EnvSource, type ExecOptions, type NativeSecret, type ProviderAdapter, type ProviderContext, type ProviderUsage, type ResolvedSpec, type SandboxSpec } from "./types.js";
import { parseConfig, strategyNameFor, type RouterConfig } from "./config.js";
import { defaultHome, FileLedger, MemoryLedger, newSandboxId, type HealthSample, type Ledger, type LedgerData, type MarkKind } from "./ledger.js";
import { classify, NoProviderAvailableError, SandboxRouterError, type RouteAttempt } from "./errors.js";
import { bringUpOverdue, effectiveState, inBringUp, isLive, transition, type EffectiveState, type SandboxEvent, type SandboxRecord } from "./state.js";
import { billableSeconds, effectivePricing, freeStatus, monthKey, monthWindow, ratePerSecond, type FreeStatus } from "./metering.js";
import { availability, freeCreateWorked, markRefusal, refusalKind, type Availability } from "./marks.js";
import { billingProblem, eligibility, isConfigured, isEnabled, plan, type Plan } from "./policy.js";
import { holdProblem } from "./routing/candidates.js";
import type { PolicyInput, ProviderHealth, RoutingStrategy } from "./routing/types.js";
import { StrategyRegistry } from "./routing/registry.js";
import { providerHealth, recordHealth } from "./health.js";
import { Sandbox } from "./sandbox.js";
import type { CheckpointStore } from "./jobs/types.js";
import { FileCheckpointStore, MemoryCheckpointStore } from "./jobs/checkpoint.js";
import { moveSandbox } from "./jobs/move.js";
import type { RouterApi } from "./api.js";
import { JobManager } from "./jobs/manager.js";
import { hasSecretRefs, isSecretRef, onePasswordResolver, Secrets } from "./secrets/index.js";
import { autoBrokerEnv, normalizeSecrets, planSecrets, SECRET_PRESETS, SECRET_PROTECTIONS, type Binding, type SecretPreset, type SecretPlan } from "./secrets/bindings.js";
import { HttpBrokerClient, type BrokerClient, type GrantSecret, type ProxyInfo } from "../broker/client.js";
import { toWireNetwork } from "../broker/policy.js";
import { packageVersion } from "../version.js";
import type { AppliedEnvironment, BoxNetwork, CompiledNetwork, NetworkPolicy, EnvironmentPlan, EnvironmentPlanContext, EnvironmentRecord, EnvironmentSpec, EnvironmentSummary, EnvironmentVersion, RepoSpec } from "./environments/types.js";
import { contentVersion, FileEnvironmentStore, isWritable, loadEnvironment, type EnvironmentStore, type WritableEnvironmentStore } from "./environments/store.js";
import { mergeEnvironment } from "./environments/merge.js";
import { environmentPlan } from "./environments/plan.js";
import { networkFacet, networkSteps, secretConfinement, restricts, ROUTER_PROXY_UNAVAILABLE, type NetworkSteps } from "./environments/network.js";
import { compileNetwork } from "./environments/compile.js";
import { OPEN_NETWORK, widerNetwork } from "./environments/switch.js";
import { canUseImage, IMAGE_TARGET, imageBuilderTarget, imageBuildProblem } from "./environments/image.js";
import { expandPresets, presetTable, type NetworkPreset } from "./environments/presets.js";
import { checkEnvironment, type CheckOptions, type EnvironmentCheckReport } from "./environments/check.js";
import { checkContext, checkViews, secretFailureText, checkDue, lastCheckOf, latestChecks, recordCheck, type CheckRecord, type CheckView, type LastCheck } from "./environments/checks.js";
import { networkPolicySchema, formatIssues } from "./environments/schema.js";
import { bringUp, BringUpError, bringUpTimeoutSec, fetchRepoArchive, installProxyCa, needsBringUp, proxyVariables, type BringUpNetwork, type BringUpTransport } from "./environments/bringup.js";
import { parseEnvironmentRef } from "./environments/store.js";
import { repoName } from "./environments/schema.js";
import {
  ARTIFACT_PREFIX,
  artifactName,
  bakedRepo,
  buildStatus,
  cacheable,
  CANARY_ENV,
  canarySearchScript,
  needleEnv,
  searchNeedles,
  canPrepare,
  claimable,
  plannedBuild,
  preparedBuild,
  recipeDockerfile,
  transitionBuild,
  type BuildEvent,
  type BuildRecord,
  type BuildView,
  type PlannedBuild,
} from "./environments/builds.js";

export interface RouterOptions {
  config?: RouterConfig | unknown;
  providers?: ProviderAdapter[];
  ledger?: Ledger;
  env?: Record<string, string | undefined>;
  /** Clock, for tests. Server state uses one clock: this one. */
  now?: () => number;
  /** Strategies to add to the built-ins (free-first, cheapest, balanced, fastest, spread). */
  strategies?: RoutingStrategy[];
  /** Where job checkpoints live. Default: in memory (createRouter uses $SBR_HOME/checkpoints). */
  checkpoints?: CheckpointStore;
  /**
   * At most this many sandboxes live (creating or running) at once, across every provider. A
   * create past it is refused with a quota error, decided in the write that reserves the slot.
   * The hosted router sets it per account. Default: no limit.
   */
  maxLive?: number;
  /**
   * Who this router acts for, when one router serves several callers (the hosted router builds
   * one per request). Every sandbox it creates records `tag` as `sandboxrouting.owner`. With
   * `sees`, sandboxes whose owner it rejects don't exist for this router: get, list, connect,
   * kill and move answer as for an unknown id, and adopting a box by provider id is refused.
   * The sweep ignores it. Default: no owner; everything is visible.
   */
  owner?: { tag: string; sees?: (owner: string | undefined) => boolean };
  /**
   * Metadata the caller can't choose, set on every sandbox this router creates over whatever
   * the request asked for (the hosted router: what a verified credential says about the caller).
   */
  stamp?: Record<string, string>;
  /** Finished records older than this many days are folded into monthly totals. Default 62. */
  compactAfterDays?: number;
  /**
   * How secret references (`op://…`) are resolved. Default: from config `secrets` and the
   * environment (the 1Password CLI, or its SDK with OP_SERVICE_ACCOUNT_TOKEN).
   */
  secrets?: Secrets;
  /**
   * The broker that carries brokered secrets (`spec.secrets`) for providers that don't inject them
   * natively. Default: from config `secrets.broker.url` with the admin token in SBR_BROKER_TOKEN.
   */
  broker?: BrokerClient;
  /**
   * Where named environments come from (`spec.environment`). Default: config
   * `environments.definitions` only (createRouter adds the `environments/` directory and
   * `$SBR_HOME/environments/versions`). The hosted router gives its own.
   */
  environments?: EnvironmentStore;
  /** Fetch, clock and poll interval for bringing up boxes made from environments. For tests. */
  bringUp?: BringUpTransport;
  /**
   * Preparation when config `environments.prepare` doesn't say: `lazy` (a create on a provider
   * without a ready build queues one) or `explicit` (only `environments.prepare`). Default
   * `explicit`; `sbr serve` uses `lazy` (setPrepareDefault). Queued builds run only in
   * `environments.runBuilds()`, which `sbr serve` and `sweep({ remote })` call.
   */
  prepare?: "lazy" | "explicit";
  /**
   * The image tier's build target (config `environments.imageBuilder` makes one with local Docker).
   * Tests pass their own. Never routed to: it only builds, lists and deletes images.
   */
  imageBuilder?: ProviderAdapter;
  /**
   * How routing says a provider has no credentials. Default: `not configured (set E2B_API_KEY)`,
   * the variables a local router reads. The hosted router names where its keys are saved instead.
   */
  unconfigured?: (adapter: ProviderAdapter) => string;
}

/** The router's own metadata namespace: keys it sets. A caller's request may not use it (`checkCallerSpec`). */
export const ROUTER_METADATA_PREFIX = "sandboxrouting.";
export const OWNER_KEY = "sandboxrouting.owner";
export const IDEMPOTENCY_KEY = "sandboxrouting.idempotency";
/** Brokered secrets on a sandbox: their names, how well they are kept, and whether the broker holds a grant. */
export const SECRETS_KEY = "sandboxrouting.secrets";
export const SECRET_PROTECTION_KEY = "sandboxrouting.secretProtection";
export const BROKER_KEY = "sandboxrouting.broker";
/** The environment a sandbox was made from: `name@version`. */
export const ENVIRONMENT_KEY = "sandboxrouting.environment";
/** Why the router made a box itself: `prepare` for the boxes that build and check a prepared artifact. */
export const PURPOSE_KEY = "sandboxrouting.purpose";
/** A grant outlives its sandbox's deadline by this much, for clocks that disagree. */
const GRANT_SLACK_MS = 60_000;
/** How long an idempotency key keeps answering with the sandbox it made. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 3600_000;
const IDEMPOTENCY_KEY_SHAPE = /^[A-Za-z0-9._:-]{1,200}$/;

export interface CreateOptions {
  /**
   * Makes a retried create safe: while a sandbox made with this key in the last 24 hours is
   * running or paused, a create with the same key returns it instead of making another. One
   * still being made is a conflict (retry shortly). One that ended, or a create that made
   * nothing, doesn't count: the next create with the key makes a new sandbox.
   */
  idempotencyKey?: string;
}

/**
 * Checks a spec that came from outside the process (REST, MCP): its metadata may not use the
 * router's own namespace, which records who made a sandbox and with which idempotency key.
 */
export function checkCallerSpec(spec: unknown): void {
  if (!spec || typeof spec !== "object") return;
  const environment = (spec as { environment?: unknown }).environment;
  // An inline definition can read files on the router's machine (`files: {path}`): the SDK's only.
  if (environment !== undefined && typeof environment !== "string") throw new SandboxRouterError("invalid", "environment must be a name (name or name@version); inline definitions are for the SDK only");
  const secrets = (spec as { secrets?: unknown }).secrets;
  if (secrets && typeof secrets === "object") {
    for (const [k, v] of Object.entries(secrets)) {
      // A value sent over the wire is a value someone typed into a request: references only.
      if (v && typeof v === "object" && "value" in v) throw new SandboxRouterError("invalid", `secrets.${k}: give a reference (ref: "op://…"), not a value`);
    }
  }
  const metadata = (spec as { metadata?: unknown }).metadata;
  if (metadata === undefined) return;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new SandboxRouterError("invalid", "metadata must be an object of strings");
  for (const [k, v] of Object.entries(metadata)) {
    if (k.startsWith(ROUTER_METADATA_PREFIX)) throw new SandboxRouterError("invalid", `metadata key ${JSON.stringify(k)} is in the router's own namespace (${ROUTER_METADATA_PREFIX}*)`);
    if (typeof v !== "string") throw new SandboxRouterError("invalid", `metadata.${k} must be a string`);
  }
}

/**
 * Checks an environment reference that came from outside the process (REST, MCP): with config
 * `environments.allowOldVersions` off (the default), `name@version` must name the current version.
 * An older one may be wider (a person narrowed the environment since), and only a person may widen.
 * Jobs and moves pin their version themselves, past this check.
 */
export async function checkCallerVersion(router: SandboxRouter, ref: unknown): Promise<void> {
  if (typeof ref !== "string" || router.config.environments.allowOldVersions) return;
  const parsed = parseEnvironmentRef(ref);
  if (parsed?.version === undefined) return;
  const current = await router.environments.get(parsed.name);
  if (current?.version === parsed.version) return;
  throw new SandboxRouterError(
    "invalid",
    `environment ${ref} isn't ${parsed.name}'s current version${current ? ` (${current.version})` : ""}; over REST and MCP only the current one can be used (config environments.allowOldVersions)`,
  );
}

/**
 * The sandbox an idempotency key already stands for, if any: the newest record the same owner
 * made with it inside the window. Keys are per owner, so two callers' keys never collide.
 */
function idempotentHit(data: LedgerData, key: string, owner: string | undefined, now: number): SandboxRecord | undefined {
  let hit: SandboxRecord | undefined;
  for (const rec of Object.values(data.sandboxes)) {
    if (rec.metadata[IDEMPOTENCY_KEY] !== key || rec.metadata[OWNER_KEY] !== owner || now - Date.parse(rec.createdAt) > IDEMPOTENCY_WINDOW_MS) continue;
    if (!hit || rec.createdAt > hit.createdAt) hit = rec;
  }
  return hit;
}

export interface StrategyInfo {
  name: string;
  description: string;
  active: boolean;
}

export interface ProviderStatus {
  id: string;
  name: string;
  configured: boolean;
  enabled: boolean;
  selfHosted: boolean;
  free: FreeStatus;
  availability: Availability;
  /** Recent infrastructure outcomes and the circuit breaker, derived on read. */
  health: ProviderHealth;
  live: number;
  concurrency?: number;
  capabilities: string[];
  isolation?: string;
  freeTierNotes?: string;
  missingEnv: string[];
}

export interface SandboxView {
  id: string;
  provider: string;
  providerSandboxId?: string;
  state: EffectiveState;
  cpu: number;
  memoryMiB: number;
  createdAt: string;
  expiresAt?: string;
  endedAt?: string;
  costUsd: number;
  metadata: Record<string, string>;
  error?: string;
  /** `name@version` of the environment it was made from, when it was made from one. */
  environment?: string;
  /**
   * Over REST only, on an answer about one sandbox the server reached (GET /v1/sandboxes/{id},
   * timeout, pause, resume), and only when there is one: what `connect` would say in the handle's
   * `warnings` (docs/rest.md, the sandbox object).
   */
  warnings?: string[];
}

/** Per provider, how it would honour an environment (`router.environments.plan`). */
export interface EnvironmentPlanReport {
  name: string;
  version: string;
  hash: string;
  /** Every provider: its facets (with `problem` when a facet rules it out), and why routing skips it, if it does. */
  providers: { provider: string; plan: EnvironmentPlan; skipped?: string; lastCheck?: LastCheck }[];
  /** The ranked plan for a request with this environment (and the request's own fields). */
  route: Plan;
}

/** `router.environments`: the definitions this router can use, and how each provider would take one. */
export interface EnvironmentsApi {
  list(): Promise<EnvironmentSummary[]>;
  /** `name`, `name@version`. Undefined when there is no such environment or version. */
  get(ref: string): Promise<EnvironmentVersion | undefined>;
  plan(environment: string | EnvironmentSpec, spec?: SandboxSpec): Promise<EnvironmentPlanReport>;
  /**
   * Saves a definition (stored form: scripts and files inline, secrets as references) as `name`'s
   * new version, compare-and-set: `baseVersion` is the version the change was made from (`null`
   * for a new one); a conflict error when it is no longer current. Unsupported when the store
   * takes no writes.
   */
  save(name: string, spec: unknown, opts: { baseVersion: string | null }): Promise<EnvironmentVersion>;
  /** Deletes `name` (with `baseVersion`, only while it is still that version). False when there was none. */
  delete(name: string, opts?: { baseVersion?: string }): Promise<boolean>;
  /** Saves a draft of `name` that no box can use until a person promotes it. */
  propose(name: string, spec: unknown): Promise<EnvironmentVersion>;
  /** The draft of `name`, if there is one. */
  draft(name: string): Promise<EnvironmentVersion | undefined>;
  /** Makes the draft `name`'s current version; with `draft` (its hash), only while it is still the draft a person reviewed. */
  promote(name: string, opts?: { draft?: string }): Promise<EnvironmentVersion>;
  /**
   * Queues a prepared build of the environment on each provider (default: every provider routing
   * would use that can prepare). With `wait`, runs them here and resolves once each is ready or failed.
   */
  prepare(environment: string, opts?: { providers?: string[]; wait?: boolean }): Promise<PrepareReport>;
  /** The environment's builds on every provider, with their status worked out now. */
  builds(environment: string): Promise<BuildView[]>;
  /**
   * Runs queued builds (and failed ones whose backoff is over) to the end. `sbr serve` calls it on
   * an interval. `max`: claims at most that many this call (oldest first; the hosted sweep's
   * per-account cap), the rest wait for the next one.
   */
  runBuilds(opts?: { keys?: string[]; max?: number }): Promise<BuildView[]>;
  /**
   * Creates a box per provider from the environment and probes it from inside (`sbr environment
   * check`). Records each provider's result in the ledger unless `record: false`.
   */
  check(environment: string | EnvironmentSpec, opts?: CheckOptions): Promise<EnvironmentCheckReport>;
  /** The latest recorded check per provider and facet, newest first (`sbr environment checks`). */
  checks(opts?: { provider?: string; environment?: string }): Promise<CheckView[]>;
  /**
   * Runs the checks config `environments.checks.schedule` makes due (the environment's latest record
   * on a provider older than `everyHours`, or none), most overdue first, one at a time: none starts
   * once `budgetMs` is spent or `maxProviders` ran; those are `deferred`. `sbr serve` and the hosted
   * router's POST /internal/checks call it.
   */
  runScheduledChecks(opts?: ScheduledChecksOptions): Promise<ScheduledChecksReport>;
}

export interface ScheduledChecksOptions {
  /** No check starts after this many ms into the call (one that started runs to its end). Default no limit; 0 runs none and counts what is due. */
  budgetMs?: number;
  /** Checks (environment and provider) this call runs, at most. Default no limit. */
  maxProviders?: number;
  /** Probe options for every check (canary, timeouts, box spec). Tests point the canary at their own server. */
  check?: Omit<CheckOptions, "providers" | "record">;
}

export interface ScheduledChecksReport {
  ran: { environment: string; version: string; provider: string; status: "checked" | "skipped" | "failed"; passed: number; failed: number; reason?: string }[];
  /** Checks that ran with no failing row; and that failed (a row, or the box itself). */
  passed: number;
  failed: number;
  /** Due checks left for the next call (the budget or `maxProviders` ran out). */
  deferred: number;
  /** Schedule entries that couldn't be planned (an environment that no longer exists). */
  errors: { environment: string; error: string }[];
}

/** What `environments.prepare` did: the builds it queued (or found), and the providers it couldn't use, with why. */
export interface PrepareReport {
  name: string;
  version: string;
  builds: BuildView[];
  skipped: { provider: string; reason: string }[];
}

/** What a box the router makes for itself is for (`createBox`). */
interface BoxPurpose {
  /** A build box: started fresh (never from a prepared build), every variable passed per exec with the canary, the setup network. */
  build?: {
    canary: string;
    /** Filled by createBox: the secret values the build box gets (variables read from references or envFrom), by name, for the check. */
    secrets?: Record<string, string>;
  };
  /** A check box: started from this artifact (setup skipped, as any create from it). */
  verify?: { ref: string };
  /**
   * A box `sbr environment check` probes: routing leaves recorded check results out (so a check can
   * clear a downgrade), one at a time per provider (guarded in the reservation write), no lazy build.
   */
  check?: true;
}

const DAY = 86_400_000;

/** Refuses a lifetime over the box's environment's `maxTimeoutSec` (a check inside the write that moves the deadline). */
function overMax(rec: SandboxRecord, timeoutSec: number): void {
  const max = rec.environment?.maxTimeoutSec;
  if (max !== undefined && timeoutSec > max) {
    throw new SandboxRouterError("invalid", `${rec.id} was made from environment ${rec.environment!.name}, whose maxTimeoutSec is ${max}; ${timeoutSec} s is over it`);
  }
}
const until = (t: number | undefined) => (t === undefined ? {} : { until: t });
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Hex characters of a ledger's id in the names of the artifacts it makes. */
const LEDGER_ID_LENGTH = 8;

/**
 * A build about to be queued, named with this ledger's id (made here, in the write, the first time
 * one is): routers with different ledgers on one provider account never make, or delete, each
 * other's artifacts (docs/environments.md, "Preparation").
 */
function ownedBuild(data: LedgerData, planned: PlannedBuild): PlannedBuild {
  data.id ??= randomBytes(LEDGER_ID_LENGTH / 2).toString("hex");
  return { ...planned, artifact: artifactName(planned.environment, planned.hash, data.id) };
}

/**
 * What bring-up still does on a box started from a prepared artifact: repositories that weren't
 * baked (a moving ref) are fetched fresh, files are pushed again, the readiness check is polled;
 * the setup script already ran on the build box. Its working directory stays what it was.
 */
function preparedApplied(applied: AppliedEnvironment): AppliedEnvironment {
  const out: AppliedEnvironment = { ...applied, repos: (applied.repos ?? []).filter((r) => !bakedRepo(r)) };
  const s = applied.setup;
  delete out.setup;
  if (s?.ready) {
    const first = applied.repos?.[0];
    const cwd = s.cwd ?? (first ? (first.path ?? repoName(first.url)) : undefined);
    out.setup = { ready: s.ready, ...(cwd === undefined ? {} : { cwd }) };
  }
  return out;
}

/** How a stored variable writes the grant's credential (`SandboxRecord.execEnv.grant`). */
export const GRANT_MARK = "{grant}";
/** How long a reconnecting process waits before asking the broker again after it couldn't be reached. */
const CREDENTIAL_RETRY_MS = 30_000;

/**
 * What brokering added to a box's variables beyond the placeholders (gateway base URLs, proxy and
 * CA variables), with the grant's token written as GRANT_MARK: what a box that takes its variables
 * per command records, so another process can rebuild them with the token read from the broker.
 */
function grantTemplates(before: Record<string, string>, after: Record<string, string>, token: string, bindings: Binding[]): Record<string, string> | undefined {
  const names = new Set(bindings.map((b) => b.name));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(after)) {
    if (names.has(k) || before[k] === v) continue;
    out[k] = v.split(token).join(GRANT_MARK);
  }
  return Object.keys(out).length ? out : undefined;
}

/** The handle, with `env` added to every command it runs (a build box's variables, passed per exec). */
function withExecEnv(sbx: Sandbox, env: Record<string, string> | undefined): Sandbox {
  if (!env) return sbx;
  const wrapped = Object.create(sbx) as Sandbox & { commands: Sandbox["commands"] };
  Object.defineProperty(wrapped, "commands", { value: { run: (c: string, o: ExecOptions = {}) => sbx.commands.run(c, { ...o, env: { ...env, ...o.env } }) } });
  return wrapped;
}

export class SandboxRouter implements RouterApi {
  readonly config: RouterConfig;
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly registry: StrategyRegistry;
  private readonly env: Record<string, string | undefined>;
  readonly now: () => number;
  private usageCache = new Map<string, { at: number; usage: ProviderUsage }>();
  private jobManager?: JobManager;
  private readonly maxLive?: number;
  private readonly unconfigured?: RouterOptions["unconfigured"];
  private readonly owner?: RouterOptions["owner"];
  private readonly stamp: Record<string, string>;
  private readonly compactAfterMs: number;
  /** Secret references: resolved at the last moment, masked in command output. */
  readonly secrets: Secrets;
  /** Carries brokered secrets for providers that don't inject them. */
  readonly broker?: BrokerClient;
  /** Why there is no broker, when config asked for one. */
  private readonly brokerProblem?: string;
  private readonly presets: Record<string, SecretPreset>;
  /** Network presets: built-in, config's (`environments.networkPresets`), `llm-apis` from the secret presets. */
  readonly networkPresets: Record<string, NetworkPreset>;
  /** Named environments (`spec.environment`). */
  readonly environmentStore: EnvironmentStore;
  private readonly bringUpTransport: BringUpTransport;
  /**
   * Per sandbox on a provider that takes no variables at create: the variables, resolved, that the
   * router adds to every command. In this process's memory only; the record keeps them unresolved.
   */
  private readonly execEnvs = new Map<string, Record<string, string>>();
  /**
   * Per box whose grant-bearing variables couldn't be rebuilt on reconnect: why, and whether (and
   * when) to ask the broker again. Warned about once per box in this process.
   */
  private readonly grantProblems = new Map<string, { problem: string; retryAt?: number }>();
  /** `environments.prepare` when config leaves it unset. */
  private prepareDefault: "lazy" | "explicit";
  /** Who holds the leases on builds this router runs. */
  private readonly buildOwner = `bld_${randomBytes(9).toString("base64url")}`;
  /** The OCI image tier's build target (`oci-image`), when config turns it on. */
  private readonly imageTarget?: ProviderAdapter;

  constructor(opts: RouterOptions = {}) {
    this.config = parseConfig(opts.config ?? {});
    this.ledger = opts.ledger ?? new MemoryLedger();
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.checkpoints = opts.checkpoints ?? new MemoryCheckpointStore(this.now);
    if (opts.maxLive !== undefined) this.maxLive = opts.maxLive;
    if (opts.owner) this.owner = opts.owner;
    if (opts.unconfigured) this.unconfigured = opts.unconfigured;
    this.stamp = { ...opts.stamp };
    for (const k of Object.keys(this.stamp)) {
      if (k.startsWith(ROUTER_METADATA_PREFIX)) throw new Error(`stamp key ${k} is in the router's own namespace`);
    }
    this.compactAfterMs = (opts.compactAfterDays ?? 62) * DAY;
    const sc = this.config.secrets;
    this.secrets =
      opts.secrets ??
      new Secrets({
        resolver: onePasswordResolver(sc.onepassword, this.env, packageVersion),
        ...(sc.onepassword.allow ? { allow: sc.onepassword.allow } : {}),
        ...(sc.onepassword.requireAllow ? { requireAllow: true } : {}),
        mask: sc.mask,
        cacheTtlMs: sc.onepassword.cacheTtlSec * 1000,
        now: this.now,
      });
    this.presets = { ...SECRET_PRESETS, ...(sc.broker.presets as Record<string, SecretPreset>) };
    this.networkPresets = presetTable(this.config.environments.networkPresets, this.presets);
    if (opts.broker) this.broker = opts.broker;
    else if (sc.broker.url) {
      const token = this.env["SBR_BROKER_TOKEN"];
      if (token) {
        this.broker = new HttpBrokerClient({
          url: sc.broker.url,
          ...(sc.broker.adminUrl ? { adminUrl: sc.broker.adminUrl } : {}),
          token,
          resolves: sc.broker.resolve === "broker",
          ...(sc.broker.proxyUrl ? { proxyUrl: sc.broker.proxyUrl } : {}),
        });
      } else this.brokerProblem = "secrets.broker.url is set, but SBR_BROKER_TOKEN (its admin token) isn't";
    }
    this.environmentStore = opts.environments ?? new FileEnvironmentStore({ definitions: this.config.environments.definitions });
    this.bringUpTransport = { ...opts.bringUp };
    this.prepareDefault = opts.prepare ?? "explicit";
    const ib = this.config.environments.imageBuilder;
    if (opts.imageBuilder) this.imageTarget = opts.imageBuilder;
    else if (ib) this.imageTarget = imageBuilderTarget(ib);
    this.registry = new StrategyRegistry();
    for (const s of opts.strategies ?? []) this.registry.register(s);
    for (const p of opts.providers ?? []) this.register(p);
  }

  /** Adds a provider. Adding one is this call plus an adapter file; nothing else changes. */
  register(adapter: ProviderAdapter): this {
    if (this.adapters.has(adapter.info.id)) throw new Error(`provider "${adapter.info.id}" is already registered`);
    this.adapters.set(adapter.info.id, adapter);
    return this;
  }

  /** Adds a routing strategy; use it with `routing.strategy` in config or `strategy` in a request. */
  registerStrategy(strategy: RoutingStrategy): this {
    this.registry.register(strategy);
    return this;
  }

  /** Every strategy this router knows, built-in and registered. */
  strategies(): RoutingStrategy[] {
    return this.registry.list();
  }

  /** Every strategy with its description, and whether it is the configured one. */
  async listStrategies(): Promise<StrategyInfo[]> {
    const active = strategyNameFor(this.config);
    return this.strategies().map((s) => ({ name: s.name, description: s.description, active: s.name === active }));
  }

  /** The plan for one request under every strategy, by strategy name (the request's own `strategy` doesn't matter). */
  async planAll(spec: SandboxSpec = {}): Promise<Record<string, Plan>> {
    // The environment once, so every strategy plans the same version.
    const base = await this.resolveRequest(spec);
    const data = await this.ledger.read();
    const plans = this.strategies().map((s) => {
      // The environment's own strategy is just a default here: every strategy is compared.
      return this.planWith(data, { ...base, strategy: s.name });
    });
    return Object.fromEntries(plans.map((p) => [p.strategy, p]));
  }

  /** The environments this router can use, and how each provider would honour one. */
  get environments(): EnvironmentsApi {
    return {
      list: () => this.environmentStore.list(),
      get: (ref) => this.environmentStore.get(ref),
      plan: (environment, spec = {}) => this.planEnvironment(environment, spec),
      save: (name, spec, opts) => this.writableStore().save(name, spec, opts),
      delete: (name, opts) => this.writableStore().remove(name, opts),
      propose: (name, spec) => this.writableStore().saveDraft(name, spec),
      draft: (name) => this.writableStore().getDraft(name),
      promote: (name, opts) => this.writableStore().promote(name, opts),
      prepare: (environment, opts = {}) => this.prepareEnvironment(environment, opts),
      builds: (environment) => this.environmentBuilds(environment),
      runBuilds: (opts = {}) => this.runBuilds(opts),
      check: (environment, opts = {}) => checkEnvironment(this, environment, opts),
      checks: async (opts = {}) => checkViews(latestChecks(await this.ledger.read(), opts), this.now(), this.config.environments.checks.maxAgeDays),
      runScheduledChecks: (opts = {}) => this.runScheduledChecks(opts),
    };
  }

  /** For check.ts only: the environment's plan with recorded check results left out, so a downgraded provider can be checked again. */
  planForCheck(environment: string | EnvironmentSpec, spec: SandboxSpec): Promise<EnvironmentPlanReport> {
    return this.planEnvironment(environment, spec, true);
  }

  /** For check.ts only: a box made the way a check makes it (see `BoxPurpose.check`). */
  createForCheck(spec: SandboxSpec): Promise<Sandbox> {
    return this.createBox({ ...spec, metadata: { ...spec.metadata, [PURPOSE_KEY]: "check" } }, {}, { check: true });
  }

  /** For check.ts only: records what a check found on one provider (environments/checks.ts). */
  async recordCheckResult(records: CheckRecord[]): Promise<void> {
    if (!records.length) return;
    await this.ledger.update((data) => recordCheck(data, records, this.now(), this.config.environments.checks.maxAgeDays));
  }

  private async runScheduledChecks(opts: ScheduledChecksOptions): Promise<ScheduledChecksReport> {
    const startedAt = this.now();
    const report: ScheduledChecksReport = { ran: [], passed: 0, failed: 0, deferred: 0, errors: [] };
    const schedule = this.config.environments.checks.schedule;
    if (!schedule.length) return report;
    const data = await this.ledger.read();
    // Due pairs, each once (the shortest interval wins when two entries name the same pair).
    const due = new Map<string, { environment: string; provider: string; everyHours: number; overdueMs: number }>();
    for (const entry of schedule) {
      let name: string;
      let providers = entry.providers;
      try {
        name = (await this.lookupEnvironment(entry.environment)).name;
        providers ??= (await this.planEnvironment(entry.environment, {}, true)).route.ordered.map((e) => e.provider);
      } catch (err) {
        report.errors.push({ environment: entry.environment, error: errText(err) });
        continue;
      }
      for (const provider of providers) {
        const d = checkDue(data, name, provider, entry.everyHours, startedAt);
        const key = `${name}/${provider}`;
        const prev = due.get(key);
        if (d.due && (!prev || prev.everyHours > entry.everyHours)) due.set(key, { environment: entry.environment, provider, everyHours: entry.everyHours, overdueMs: d.overdueMs });
      }
    }
    const order = [...due.values()].sort((a, b) => b.overdueMs - a.overdueMs || a.provider.localeCompare(b.provider));
    const budgetMs = opts.budgetMs ?? Number.POSITIVE_INFINITY;
    const max = opts.maxProviders ?? Number.POSITIVE_INFINITY;
    for (const d of order) {
      if (report.ran.length >= max || this.now() - startedAt >= budgetMs) {
        report.deferred++;
        continue;
      }
      // Again on fresh data: another router (or an earlier call) may have checked it meanwhile.
      const fresh = await this.ledger.read();
      const name = (await this.lookupEnvironment(d.environment).catch(() => undefined))?.name;
      if (!name || !checkDue(fresh, name, d.provider, d.everyHours, this.now()).due) continue;
      let r: EnvironmentCheckReport;
      try {
        r = await checkEnvironment(this, d.environment, { ...opts.check, providers: [d.provider] });
      } catch (err) {
        report.errors.push({ environment: d.environment, error: errText(err) });
        continue;
      }
      const p = r.providers[0];
      if (!p) continue;
      report.ran.push({ environment: r.name, version: r.version, provider: p.provider, status: p.status, passed: p.passed, failed: p.failed, ...(p.reason ? { reason: p.reason } : {}) });
      if (p.status === "failed" || p.failed > 0) report.failed++;
      else if (p.status === "checked") report.passed++;
    }
    return report;
  }

  private writableStore(): WritableEnvironmentStore {
    if (!isWritable(this.environmentStore)) throw new SandboxRouterError("unsupported", "this router's environments can't be written to");
    return this.environmentStore;
  }

  /** Sets what `environments.prepare` means when config leaves it unset (`sbr serve`: lazy). */
  setPrepareDefault(mode: "lazy" | "explicit"): void {
    this.prepareDefault = mode;
  }

  /** Whether a create queues a prepared build where there is none: config, else the router's default. */
  get prepareMode(): "lazy" | "explicit" {
    return this.config.environments.prepare ?? this.prepareDefault;
  }

  private async planEnvironment(environment: string | EnvironmentSpec, spec: SandboxSpec, ignoreChecks = false): Promise<EnvironmentPlanReport> {
    const resolved = await this.resolveRequest({ ...spec, environment });
    const applied = resolved.environment!;
    const data = await this.ledger.read();
    const route = this.planWith(data, resolved, ignoreChecks);
    const skipped = new Map(route.skipped.map((s) => [s.provider, s.reason]));
    const now = this.now();
    const ctx = this.environmentCaps();
    return {
      name: applied.name,
      version: applied.version,
      hash: applied.hash,
      providers: this.providers().map((a) => {
        const reason = skipped.get(a.info.id);
        const build = preparedBuild(data, resolved, a, now);
        const maxAgeDays = this.config.environments.checks.maxAgeDays;
        const checks = ignoreChecks ? {} : checkContext(data, a.info.id, now, maxAgeDays);
        const plan = environmentPlan(resolved, a, { ...ctx, ...checks, ...(build?.ref ? { prepared: build.ref } : {}) });
        const lastCheck = lastCheckOf(data, a.info.id, now, maxAgeDays);
        return { provider: a.info.id, plan, ...(reason === undefined ? {} : { skipped: reason }), ...(lastCheck ? { lastCheck } : {}) };
      }),
      route,
    };
  }

  /** One environment version by reference or inline definition. Throws invalid when there is none. */
  async lookupEnvironment(ref: string | EnvironmentSpec): Promise<EnvironmentVersion> {
    if (typeof ref !== "string") {
      if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw new SandboxRouterError("invalid", "environment must be a name or, from the SDK, a definition object");
      return contentVersion(await loadEnvironment(ref, { baseDir: process.cwd(), where: "environment", inline: true }));
    }
    const v = await this.environmentStore.get(ref);
    if (!v) throw new SandboxRouterError("invalid", `environment ${JSON.stringify(ref)} not found`);
    return v;
  }

  /**
   * The request with its environment (named, inline, or config's default) merged in, as an
   * ordinary spec plus what bring-up still has to do. Unknown environments and broken merge rules
   * are invalid here, before anything touches the ledger.
   */
  private async applyEnvironment(spec: SandboxSpec): Promise<{ spec: SandboxSpec; applied?: AppliedEnvironment }> {
    if (spec.network !== undefined) {
      const n = networkPolicySchema.safeParse(spec.network);
      if (!n.success) throw new SandboxRouterError("invalid", formatIssues(n.error, "network"));
    }
    const ref = spec.environment === undefined ? this.config.environments.default : spec.environment;
    if (ref === undefined || ref === "") {
      const rest = { ...spec };
      delete rest.environment;
      if (rest.network) rest.network = expandPresets(rest.network, this.networkPresets);
      return { spec: rest };
    }
    return mergeEnvironment(await this.lookupEnvironment(ref), spec, { presets: this.networkPresets, defaultTimeoutSec: this.config.defaults.timeoutSec });
  }

  /** `resolve`, after merging the request's environment: what create and plan route. */
  async resolveRequest(spec: SandboxSpec): Promise<ResolvedSpec> {
    const { spec: merged, applied } = await this.applyEnvironment(spec);
    const out = this.resolve(merged);
    if (applied) out.environment = applied;
    return out;
  }

  /** The strategy a request would use (its own `strategy`, else config). Throws if unknown. */
  strategyFor(spec: SandboxSpec = {}): RoutingStrategy {
    return this.registry.get(strategyNameFor(this.config, spec));
  }

  providers(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  adapter(id: string): ProviderAdapter {
    const a = this.adapters.get(id);
    if (!a) throw new SandboxRouterError("invalid", `unknown provider "${id}"`);
    return a;
  }

  /** The provider's context as configured: its variables may still be references. For planning. */
  ctxFor(adapter: ProviderAdapter): ProviderContext {
    return { env: this.env, options: this.config.providers[adapter.info.id]?.options ?? {} };
  }

  /**
   * The context a provider call gets: references in its variables resolved. Throws an auth (or
   * rate-limit) error naming the provider when one of its required variables can't be read.
   */
  async contextFor(adapter: ProviderAdapter): Promise<ProviderContext> {
    const ctx = this.ctxFor(adapter);
    return hasSecretRefs(ctx.env) ? { ...ctx, env: await this.secrets.providerEnv(ctx.env, adapter) } : ctx;
  }

  /** Jobs: steps plus a workdir that move between boxes when one fails or runs out. */
  get jobs(): JobManager {
    return (this.jobManager ??= new JobManager(this, { store: this.checkpoints }));
  }

  /** Copies a sandbox's workdir to a new box (routed like `create`) and kills the old one. */
  move(id: string, opts: { workdir?: string; spec?: SandboxSpec } = {}): Promise<Sandbox> {
    return moveSandbox(this, id, opts);
  }

  // ------------------------------------------------------------------ routing

  /** Defaults and checks for a request whose environment is already merged (`resolveRequest` does both). */
  resolve(request: SandboxSpec): ResolvedSpec {
    const { environment, ...spec } = request;
    if (environment !== undefined && environment !== "") {
      throw new SandboxRouterError("invalid", "resolve() takes a request whose environment is merged already; use resolveRequest (create and plan do)");
    }
    if (spec.minIsolation !== undefined && !Object.hasOwn(ISOLATION_STRENGTH, spec.minIsolation)) {
      // Unknown, it would compare as weaker than nothing and match every provider.
      throw new SandboxRouterError("invalid", `minIsolation "${spec.minIsolation}" is not one of ${Object.keys(ISOLATION_STRENGTH).join(", ")}`);
    }
    if (spec.os !== undefined && !SANDBOX_OS.includes(spec.os)) {
      throw new SandboxRouterError("invalid", `os "${spec.os}" is not one of ${SANDBOX_OS.join(", ")}`);
    }
    if (spec.minSecretProtection !== undefined && !SECRET_PROTECTIONS.includes(spec.minSecretProtection)) {
      throw new SandboxRouterError("invalid", `minSecretProtection "${spec.minSecretProtection}" is not one of ${SECRET_PROTECTIONS.join(", ")}`);
    }
    const op = this.config.secrets.onepassword;
    let { env, secrets } = spec;
    if (op.autoBroker) ({ env, secrets } = autoBrokerEnv(env, secrets, this.presets));
    if (op.brokerOnly) {
      const injected = Object.entries(env ?? {}).find(([, v]) => isSecretRef(v));
      if (injected) throw new SandboxRouterError("invalid", `${injected[0]}: references go in secrets here, not env (secrets.onepassword.brokerOnly)`);
      if (spec.envFrom?.length) throw new SandboxRouterError("invalid", "envFrom puts values in the box; it is off here (secrets.onepassword.brokerOnly)");
    }
    const bindings = normalizeSecrets(secrets, this.presets);
    for (const b of bindings) {
      if (env && Object.hasOwn(env, b.name)) throw new SandboxRouterError("invalid", `${b.name} is in both env and secrets; give it once`);
      if (b.baseUrlEnv && env && Object.hasOwn(env, b.baseUrlEnv)) throw new SandboxRouterError("invalid", `secrets.${b.name} sets ${b.baseUrlEnv}, which env also sets`);
    }
    const d = this.config.defaults;
    const out: ResolvedSpec = {
      ...spec,
      cpu: spec.cpu ?? d.cpu ?? 0,
      memoryMiB: spec.memoryMiB ?? d.memoryMiB ?? 0,
      timeoutSec: spec.timeoutSec ?? d.timeoutSec,
      env: env ?? {},
      metadata: spec.metadata ?? {},
    };
    delete out.secrets;
    if (bindings.length) out.secretBindings = bindings;
    return out;
  }

  /** What brokered secrets can use on this router, for routing. */
  private secretCaps(): { broker: boolean; nativeAllowed: boolean; noBroker?: string } {
    return {
      broker: this.broker !== undefined,
      nativeAllowed: this.config.secrets.broker.nativeInjection,
      ...(this.brokerProblem ? { noBroker: this.brokerProblem } : {}),
    };
  }

  /**
   * Whether the router's forward proxy can enforce a network policy (plan 6.4, `router`): a broker
   * that runs one (`secrets.broker.proxyUrl`, or a broker in this process with a CA), and where
   * boxes reach it, which is what a lock to it allows.
   */
  private routerProxy(): NonNullable<EnvironmentPlanContext["routerProxy"]> {
    const b = this.broker;
    if (!b) return { available: false, reason: this.brokerProblem ? `the router's proxy needs the broker: ${this.brokerProblem}` : ROUTER_PROXY_UNAVAILABLE };
    const p = b.proxy;
    if (!p) return { available: false, reason: "the broker runs no forward proxy (secrets.broker.proxyUrl)" };
    if ("unavailable" in p) return { available: false, reason: p.unavailable };
    const u = new URL(p.url);
    const addresses = this.config.secrets.broker.proxyAddresses;
    return {
      available: true,
      endpoint: { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), ...(addresses?.length ? { addresses } : {}) },
    };
  }

  /** What the environment facets know about this router. */
  environmentCaps(): EnvironmentPlanContext {
    const declared: Record<string, "none" | "egress-to-proxy"> = {};
    for (const [id, p] of Object.entries(this.config.providers)) if (p.network?.declared) declared[id] = p.network.declared;
    return { secretCaps: this.secretCaps(), routerProxy: this.routerProxy(), presets: this.networkPresets, ...(Object.keys(declared).length ? { declared } : {}) };
  }

  /** The network policies the router hands this adapter, and when (create, after create, after setup). */
  private networkStepsFor(spec: ResolvedSpec, adapter: ProviderAdapter, prepared = false): NetworkSteps {
    return networkSteps(spec.network, adapter, this.environmentCaps(), prepared ? undefined : spec.environment?.setup?.network);
  }

  /** How `adapter` would carry `spec`'s brokered secrets (routing already checked it can). */
  private secretPlan(spec: ResolvedSpec, adapter: ProviderAdapter, data?: LedgerData): SecretPlan | undefined {
    const bindings = spec.secretBindings;
    if (!bindings?.length) return undefined;
    const min = spec.minSecretProtection ?? this.config.secrets.broker.minProtection;
    const override = this.config.providers[adapter.info.id]?.secretProtection;
    const seal = SECRET_PROTECTION_STRENGTH[min] >= SECRET_PROTECTION_STRENGTH.sealed;
    // The same recorded check results routing read (none for a check's own box), so the level
    // recorded on the box is the one routing judged.
    const checks = data ? checkContext(data, adapter.info.id, this.now(), this.config.environments.checks.maxAgeDays) : {};
    const failed = checks.secretChecks?.[adapter.info.id];
    const sp = planSecrets(adapter, bindings, {
      ...this.secretCaps(),
      seal,
      confinement: secretConfinement(spec.network, adapter, { ...this.environmentCaps(), ...checks }, spec.environment?.setup?.network, bindings.flatMap((b) => b.hosts), seal),
      ...(failed ? { checkFailure: secretFailureText(failed) } : {}),
      ...(override ? { override } : {}),
    });
    if ("reason" in sp) throw new SandboxRouterError("invalid", `${adapter.info.id}: ${sp.reason}`);
    return sp;
  }

  /** Per-provider resolution: fills the provider's default size and native template. */
  private resolveFor(spec: ResolvedSpec, adapter: ProviderAdapter, id: string, sp?: SecretPlan): ResolvedSpec {
    const pricing = adapter.info.pricing;
    const secretMeta: Record<string, string> = sp
      ? {
          [SECRETS_KEY]: Object.keys(sp.levels).join(","),
          [SECRET_PROTECTION_KEY]: sp.level,
          ...(Object.values(sp.delivery).includes("gateway") ? { [BROKER_KEY]: "1" } : {}),
        }
      : {};
    if (spec.environment) secretMeta[ENVIRONMENT_KEY] = spec.environment.ref;
    const steps = this.networkStepsFor(spec, adapter);
    // Behind the router's proxy the box holds a grant too: extended and revoked like a secret's.
    if (steps.proxy) secretMeta[BROKER_KEY] = "1";
    const out: ResolvedSpec = {
      ...spec,
      cpu: spec.cpu || pricing.defaultCpu,
      memoryMiB: spec.memoryMiB || pricing.defaultMemoryMiB,
      nativeTemplate: spec.template?.[adapter.info.id],
      // The router's own keys and the stamp go last: a request can't set them.
      metadata: { ...spec.metadata, ...this.stamp, ...(this.owner ? { [OWNER_KEY]: this.owner.tag } : {}), ...secretMeta, "sandboxrouting.id": id },
    };
    delete out.secretBindings;
    // Router-internal: bring-up is the router's job. The network policy goes to the adapter only
    // compiled, and only when its egress control expresses it exactly and is set at create.
    delete out.environment;
    delete out.network;
    delete out.compiledNetwork;
    if (steps.create) out.compiledNetwork = steps.create;
    return out;
  }

  /**
   * Puts brokered secrets in a provider's spec: each variable holds its placeholder; native ones
   * go to the adapter resolved, gateway ones get a grant on the broker and their base-URL
   * variable pointing at it. Returns the grant's token when one was made (so a failed create
   * revokes it, and a box that takes its variables per command records where the token goes).
   * `readable`: the broker keeps the token so a process that reconnects can read it back.
   */
  private async applySecrets(
    spec: ResolvedSpec,
    bindings: Binding[],
    sp: SecretPlan | undefined,
    id: string,
    values: () => Promise<Map<string, string>>,
    proxy?: { network: CompiledNetwork; info: ProxyInfo; reachAt?: string },
    readable = false,
  ): Promise<string | undefined> {
    const env = { ...spec.env };
    const native: NativeSecret[] = [];
    const gateway: Binding[] = [];
    for (const b of sp ? bindings : []) {
      env[b.name] = b.placeholder;
      if (sp!.delivery[b.name] === "native") {
        const value = (await values()).get(b.name)!;
        native.push({ name: b.name, value, hosts: b.hosts, header: b.header, headerValue: b.format.split("{value}").join(value), placeholder: b.placeholder });
      } else gateway.push(b);
    }
    if (native.length) spec.nativeSecrets = native;
    let granted: string | undefined;
    if (gateway.length || proxy) {
      const broker = this.broker!;
      const byRouter = !broker.resolves || this.config.secrets.broker.resolve === "router";
      const vals = byRouter || gateway.some((b) => b.value !== undefined) ? await values() : undefined;
      const secrets: GrantSecret[] = gateway.map((b) => ({
        name: b.name,
        ...(b.ref !== undefined && !byRouter ? { ref: b.ref } : { value: vals!.get(b.name)! }),
        hosts: b.hosts,
        header: b.header,
        format: b.format,
        placeholder: b.placeholder,
      }));
      const { token } = await broker.grant({
        id,
        expiresAt: this.now() + spec.timeoutSec * 1000 + GRANT_SLACK_MS,
        secrets,
        ...(proxy ? { network: toWireNetwork(proxy.network), proxy: true } : {}),
        ...(readable ? { readable: true } : {}),
      });
      granted = token;
      for (const b of gateway) env[b.baseUrlEnv!] = `${broker.url}/g/${token}/${b.name}${b.baseUrlPath}`;
      if (proxy) {
        // The grant is the proxy's password: `https://sbr:<grant>@broker:port`.
        const u = new URL(proxy.info.url);
        u.username = "sbr";
        u.password = token;
        if (proxy.reachAt) u.hostname = proxy.reachAt.includes(":") ? `[${proxy.reachAt}]` : proxy.reachAt;
        Object.assign(env, proxyVariables(u.toString().replace(/\/$/, "")));
      }
      if (sp?.level === "sealed" && !proxy) spec.egressAllow = [new URL(broker.url).origin];
    }
    spec.env = env;
    return granted;
  }

  /** Brokered secrets' values by variable: references resolved (allow list checked), given values as they are. */
  private async bindingValues(bindings: Binding[]): Promise<Map<string, string>> {
    const refs = Object.fromEntries(bindings.filter((b) => b.ref !== undefined).map((b) => [b.name, b.ref!]));
    const got = Object.keys(refs).length ? await this.secrets.callerEnv(refs) : {};
    const out = new Map<string, string>();
    for (const b of bindings) {
      if (b.value !== undefined) {
        this.secrets.learn(b.value);
        out.set(b.name, b.value);
      } else out.set(b.name, got[b.name]!);
    }
    return out;
  }

  /** Revokes a sandbox's grant, if it has one. Best effort: a grant also lapses at its deadline. */
  private async revokeGrant(rec: SandboxRecord | undefined): Promise<void> {
    if (!rec || rec.metadata[BROKER_KEY] !== "1" || !this.broker) return;
    await this.broker.revoke(rec.id).catch((err) => process.emitWarning(`sandboxrouting: revoking ${rec.id}'s broker grant failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Moves a sandbox's grant to its new deadline, if it has one. */
  private async extendGrant(rec: SandboxRecord | undefined): Promise<void> {
    if (!rec || rec.metadata[BROKER_KEY] !== "1" || !this.broker || !("expiresAt" in rec) || !rec.expiresAt) return;
    await this.broker
      .extend(rec.id, Date.parse(rec.expiresAt) + GRANT_SLACK_MS)
      .catch((err) => process.emitWarning(`sandboxrouting: extending ${rec.id}'s broker grant failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Whether this router may see a sandbox (its `owner` option). */
  private visible(rec: SandboxRecord): boolean {
    return !this.owner?.sees || this.owner.sees(rec.metadata[OWNER_KEY]);
  }

  /** The ranked plan for a request, without creating anything. */
  async plan(spec: SandboxSpec = {}): Promise<Plan> {
    const resolved = await this.resolveRequest(spec);
    const data = await this.ledger.read();
    return this.planWith(data, resolved);
  }

  private policyInput(data: LedgerData, spec: ResolvedSpec, ignoreChecks = false): PolicyInput {
    // Size-dependent ranking needs a size; use a common one when the request leaves it unset.
    const sized = { ...spec, cpu: spec.cpu || 2, memoryMiB: spec.memoryMiB || 2048 };
    return {
      adapters: this.providers(),
      config: this.config,
      data,
      spec: sized,
      requested: { cpu: spec.cpu, memoryMiB: spec.memoryMiB },
      now: this.now(),
      ctxFor: (a) => this.ctxFor(a),
      ...(this.unconfigured ? { unconfigured: this.unconfigured } : {}),
      reported: Object.fromEntries([...this.usageCache].map(([k, v]) => [k, v.usage])),
      secretCaps: this.secretCaps(),
      environmentCaps: this.environmentCaps(),
      ...(ignoreChecks ? { ignoreChecks } : {}),
    };
  }

  private planWith(data: LedgerData, spec: ResolvedSpec, ignoreChecks = false): Plan {
    return plan({ ...this.policyInput(data, spec, ignoreChecks), strategy: this.strategyFor(spec) });
  }

  async create(spec: SandboxSpec = {}, opts: CreateOptions = {}): Promise<Sandbox> {
    return this.createBox(spec, opts, {});
  }

  /** `create`, or a box the router makes for itself (`purpose`: a prepared build's build or check box). */
  private async createBox(spec: SandboxSpec, opts: CreateOptions, purpose: BoxPurpose): Promise<Sandbox> {
    const key = opts.idempotencyKey;
    if (key !== undefined && !IDEMPOTENCY_KEY_SHAPE.test(key)) {
      throw new SandboxRouterError("invalid", "an idempotency key is 1 to 200 letters, digits, '.', '_', ':' or '-'");
    }
    await this.sweepLocal();
    const resolved = await this.resolveRequest(key === undefined ? spec : { ...spec, metadata: { ...spec.metadata, [IDEMPOTENCY_KEY]: key } });
    // A build box runs setup with the network setup asks for; the artifact gets the runtime one at each create.
    if (purpose.build && resolved.environment?.setup?.network) resolved.network = resolved.environment.setup.network;
    const snapshot = await this.ledger.read();
    // Before planning: the sandbox this key made may be what now fills a free tier or `maxLive`.
    if (key !== undefined) {
      const reused = this.reuse(snapshot, key);
      if (reused) return reused;
    }
    const first = this.planWith(snapshot, resolved, purpose.check === true);
    const attempts: RouteAttempt[] = first.skipped.map((s) => ({ provider: s.provider, outcome: "skipped", detail: s.reason, ...until(s.until) }));
    const keep = this.config.routing.healthSamples;
    // Providers that take no variables at create get them on every command instead; their records
    // keep them as the request gave them (plain values and references, never what a reference read).
    const unresolved = { env: { ...resolved.env }, ...(resolved.envFrom?.length ? { envFrom: resolved.envFrom } : {}) };
    // The caller's references and envFrom, resolved once for every candidate. Only the adapter
    // sees the values: the record keeps neither env.
    if (first.ordered.length && (hasSecretRefs(resolved.env) || resolved.envFrom?.length)) {
      resolved.env = await this.secrets.callerEnv(resolved.env, resolved.envFrom);
      // What a build's artifact is searched for: every value that wasn't in the request as it is.
      if (purpose.build) {
        purpose.build.secrets = {};
        for (const [k, v] of Object.entries(resolved.env)) if (unresolved.env[k] !== v) purpose.build.secrets[k] = v;
      }
    }
    delete resolved.envFrom;
    // Brokered secrets: references are checked against the allow list now, even where the broker
    // will be the one to read them; values are read once, and only if a provider needs them here.
    const bindings = resolved.secretBindings ?? [];
    if (first.ordered.length) for (const b of bindings) if (b.ref !== undefined) this.secrets.checkRef(b.name, b.ref);
    let valuesP: Promise<Map<string, string>> | undefined;
    const values = () => (valuesP ??= this.bindingValues(bindings));
    // Repository archives: fetched by the router once for every candidate, only when a box needs one.
    const archives = new Map<RepoSpec, Promise<Uint8Array>>();
    const archive = (repo: RepoSpec) => {
      let p = archives.get(repo);
      if (!p) archives.set(repo, (p = this.fetchArchive(resolved.environment!, repo)));
      return p;
    };

    // Providers tried again from setup after their prepared build turned out to be gone.
    const refreshed = new Set<string>();
    for (const entry of first.ordered) {
      const adapter = this.adapter(entry.provider);
      const id = newSandboxId();
      const sp = this.secretPlan(resolved, adapter, purpose.check ? undefined : snapshot);
      const forProvider = this.resolveFor(resolved, adapter, id, sp);
      const recordExecEnv = adapter.info.envAtCreate === false ? this.execEnvRecord(unresolved, bindings) : undefined;
      // What the box starts from is decided in the reservation write below: a prepared build that is
      // still ready there is used (and marked used) in the same write that reserves the box.
      let startRef: string | undefined;
      // Or the image tier's image (a provider without a prepared build of its own).
      let imageRef: string | undefined;
      let envRecord: EnvironmentRecord | undefined;
      let usedKey: string | undefined;
      const caps = this.environmentCaps();
      // The lifetime the caller asked for, and what the box is made with: that plus the bring-up's
      // time limit, so a long setup never runs the box out of time; the asked-for one is set again
      // once the box is brought up (restoreLifetime).
      const requestedSec = forProvider.timeoutSec;
      let lifetimeSec = requestedSec;

      // Reserve under the lock: re-check this provider on fresh data so two callers can't both
      // take the last free slot or the last of a budget. A request planned as free never
      // quietly becomes paid: it moves on to the next candidate, which may still be free.
      const reserved = await this.ledger.update((data): true | Sandbox | { reason: string; until?: number } => {
        // Again under the lock, so two creates with one key can't both get past the read above.
        if (key !== undefined) {
          const reused = this.reuse(data, key);
          if (reused) return reused;
        }
        if (this.maxLive !== undefined) {
          const now = this.now();
          const live = Object.values(data.sandboxes).filter((r) => isLive(r, now)).length;
          // Not this provider's refusal, so no mark: nothing changes until a sandbox ends.
          if (live >= this.maxLive) throw new SandboxRouterError("quota", `${live} sandboxes are live, and this account may have at most ${this.maxLive} at once; kill one first`);
        }
        const again = eligibility(this.policyInput(data, resolved, purpose.check === true), entry.provider);
        if (!again.ok) return again;
        // One check box per provider at a time, whoever started it (another process, a schedule).
        if (purpose.check) {
          const now = this.now();
          const busy = Object.values(data.sandboxes).find((r) => r.provider === entry.provider && r.metadata[PURPOSE_KEY] === "check" && isLive(r, now));
          if (busy) return { reason: `a check is already running on ${entry.provider} (sandbox ${busy.id})` };
        }
        const problem = billingProblem(again.candidate, entry.billing);
        // Lost to a parallel request: capacity that may come back at any time.
        if (problem) return { reason: `planned as ${entry.billing}, but ${problem}`, until: this.now() };
        if (resolved.environment) {
          const now = this.now();
          const build = purpose.build || purpose.verify ? undefined : preparedBuild(data, resolved, adapter, now);
          const image = build || purpose.build || purpose.verify ? undefined : this.imageBuildFor(data, resolved, adapter, now);
          const used = build ?? image;
          if (used) data.environmentBuilds[used.key] = transitionBuild(used, { type: "used" }, now)!;
          usedKey = build?.key;
          startRef = purpose.verify?.ref ?? build?.ref;
          imageRef = image?.ref;
          const applied = startRef || imageRef ? preparedApplied(resolved.environment) : resolved.environment;
          const startCtx = startRef ? { prepared: startRef } : imageRef ? { image: imageRef } : {};
          envRecord = this.environmentRecord(applied, environmentPlan(resolved, adapter, { ...caps, ...startCtx }), resolved.network, used?.key);
          const extra = needsBringUp(applied) ? bringUpTimeoutSec(applied) : 0;
          lifetimeSec = Math.min(requestedSec + extra, Math.max(requestedSec, adapter.info.maxTimeoutSec ?? Number.POSITIVE_INFINITY));
        }
        data.sandboxes[id] = {
          id,
          provider: entry.provider,
          state: "creating",
          cpu: forProvider.cpu,
          memoryMiB: forProvider.memoryMiB,
          createdAt: new Date(this.now()).toISOString(),
          metadata: forProvider.metadata,
          billing: entry.billing,
          timeoutSec: lifetimeSec,
          ...(envRecord ? { environment: envRecord } : {}),
          ...(recordExecEnv ? { execEnv: recordExecEnv } : {}),
        };
        return true;
      });
      if (reserved instanceof Sandbox) return reserved;
      if (reserved !== true) {
        attempts.push({ provider: entry.provider, outcome: "skipped", detail: reserved.reason, ...until(reserved.until) });
        continue;
      }

      forProvider.timeoutSec = lifetimeSec;
      if (startRef) forProvider.prepared = { ref: startRef };
      if (imageRef) forProvider.image = imageRef;
      const baked = startRef ?? imageRef;
      // The network, now that the start is known: a box started from a prepared build skips setup,
      // so it gets the runtime policy at create (never whatever the artifact was built with) and
      // no setup network to narrow later; the post-create lock still applies.
      const net = this.networkStepsFor(resolved, adapter, baked !== undefined);
      delete forProvider.compiledNetwork;
      if (net.create) forProvider.compiledNetwork = net.create;
      let granted = false;
      // A box that takes its variables per command: the ones that carry its grant, with the token
      // as `{grant}`, for the record (a process that reconnects fills the token in from the broker).
      let grantEnv: Record<string, string> | undefined;
      let proxyInfo: ProxyInfo | undefined;
      if (sp || net.proxy) {
        try {
          if (net.proxy) {
            if (!this.broker?.proxyInfo) throw new SandboxRouterError("invalid", "the broker can't say where its forward proxy is");
            proxyInfo = await this.broker.proxyInfo();
          }
          const perExec = adapter.info.envAtCreate === false && !purpose.build;
          const before = forProvider.env;
          const token = await this.applySecrets(
            forProvider,
            bindings,
            sp,
            id,
            values,
            proxyInfo && net.proxy ? { network: net.proxy.initial, info: proxyInfo, reachAt: net.proxy.reachAt } : undefined,
            perExec && Boolean(this.broker?.credential),
          );
          granted = token !== undefined;
          if (token !== undefined && perExec) grantEnv = grantTemplates(before, forProvider.env, token, bindings);
        } catch (err) {
          // Not this provider's failure: a reference that can't be read, or the broker refusing.
          await this.ledger.update((data) => {
            const rec = data.sandboxes[id];
            if (rec?.state === "creating") data.sandboxes[id] = transition(rec, { type: "createFailed", error: `brokered secrets: ${err instanceof Error ? err.message : String(err)}` }, this.now());
          });
          throw err;
        }
      }

      // A build box gets every variable per exec, never at create, so a snapshot of it holds none of them (docs/environments.md, "Preparation").
      let buildExecEnv: Record<string, string> | undefined;
      if (purpose.build) {
        buildExecEnv = { ...forProvider.env, [CANARY_ENV]: purpose.build.canary };
        forProvider.env = {};
      }
      const started = this.now();
      let made: CreatedSandbox;
      try {
        made = await adapter.create(forProvider, await this.contextFor(adapter));
      } catch (raw) {
        if (granted) await this.broker!.revoke(id).catch(() => undefined);
        const err = classify(raw, entry.provider);
        // A prepared build the provider no longer has (or no longer takes): not the provider's
        // failure. The build is retired in the same write as the failed record, so no create tries
        // it again, and this provider is tried once more, from setup (docs/environments.md, "Preparation").
        if (startRef && usedKey && !purpose.verify && (err.kind === "not_found" || err.kind === "invalid") && !refreshed.has(entry.provider)) {
          const reason = `a create from it failed: ${err.message.slice(0, 300)}`;
          await this.ledger.update((data) => {
            const now = this.now();
            const rec = data.sandboxes[id];
            if (rec?.state === "creating") data.sandboxes[id] = transition(rec, { type: "createFailed", error: `the prepared build is gone: ${err.message}` }, now);
            const b = data.environmentBuilds[usedKey!];
            if (b?.ref === startRef) {
              // Not found: nothing left at the provider to delete, so the record goes too (and a
              // lazy create may queue the build again). Refused: retired, and its artifact deleted by the sweep.
              let next = transitionBuild(b, { type: "retire", reason }, now);
              if (next && err.kind === "not_found") next = transitionBuild(next, { type: "deleted" }, now);
              if (next) data.environmentBuilds[usedKey!] = next;
              else delete data.environmentBuilds[usedKey!];
            }
          });
          refreshed.add(entry.provider);
          attempts.push({ provider: entry.provider, outcome: "failed", kind: err.kind, detail: `its prepared build ${startRef} is gone; trying again from setup` });
          first.ordered.splice(first.ordered.indexOf(entry) + 1, 0, entry);
          continue;
        }
        // One write for the failed record and its sample or mark: a refused probe of a half-open
        // free tier and the mark that renews it land together, so no plan sees the tier half-open
        // with nothing in flight and sends another create into the same refusal.
        const marked = await this.ledger.update((data) => {
          const now = this.now();
          const rec = data.sandboxes[id];
          // A create this slow may already be recorded as lost by the sweep.
          if (rec?.state === "creating") data.sandboxes[id] = transition(rec, { type: "createFailed", error: err.message }, now);
          // Only infrastructure trouble counts toward health; refusals have their own marks.
          if (err.kind === "transient") recordHealth(data, entry.provider, { at: new Date(now).toISOString(), op: "create", ok: false, kind: err.kind }, keep);
          return this.mark(data, entry.provider, err, now);
        });
        // A refusal lapses with its mark; a transient failure may pass at once (the circuit breaker
        // benches a provider that keeps failing); anything else won't change by waiting.
        const retry = marked ?? (err.kind === "transient" ? this.now() : undefined);
        attempts.push({ provider: entry.provider, outcome: "failed", kind: err.kind, detail: err.message.slice(0, 300), ...until(retry) });
        continue;
      }

      const applied = resolved.environment && baked ? preparedApplied(resolved.environment) : resolved.environment;
      // A lock set after create, or a setup network narrowed after setup: through setNetwork, and
      // behind the router's proxy its CA put in the box and the grant's policy replaced.
      const lock = this.networkLock(adapter, id, made.providerSandboxId, net, proxyInfo?.ca);
      // The box exists, and until this write lands nothing else knows its id. Its failure is the
      // ledger's, not the provider's, so it gets its own handling instead of the catch above.
      let problem: string | undefined;
      if (lock && !needsBringUp(applied)) {
        // Nothing else to bring up: the lock alone, while the record still says `creating` (nobody
        // can connect to the box or reuse it by key), with the box's id on it for the sweep to reap
        // after a crash. Only a locked box becomes `running`.
        try {
          problem = await this.ledger.update((data) => {
            const rec = data.sandboxes[id];
            if (rec?.state !== "creating") return `its record was already ${rec?.state ?? "gone"}`;
            data.sandboxes[id] = transition(rec, { type: "made", providerSandboxId: made.providerSandboxId }, this.now());
            return undefined;
          });
        } catch (err) {
          problem = `recording it failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (problem === undefined) {
          if (adapter.info.envAtCreate === false) this.execEnvs.set(id, { ...forProvider.env });
          const failed = await this.lockOnly(adapter, withExecEnv(new Sandbox(this, id, entry.provider, made.providerSandboxId, attempts), buildExecEnv), lock, granted);
          if (failed) {
            this.execEnvs.delete(id);
            attempts.push({ provider: entry.provider, outcome: "failed", kind: "transient", detail: failed.slice(0, 300), until: this.now() });
            continue;
          }
        }
      }
      if (problem === undefined) {
        try {
          problem = await this.ledger.update((data) => {
            const rec = data.sandboxes[id];
            // The sweep records a create as lost after 10 minutes; this one took longer.
            if (rec?.state !== "creating") return `its record was already ${rec?.state ?? "gone"}`;
            const now = this.now();
            data.sandboxes[id] = transition(
              rec,
              { type: "created", providerSandboxId: made.providerSandboxId, timeoutSec: forProvider.timeoutSec, cpu: made.cpu, memoryMiB: made.memoryMiB, ...(grantEnv ? { grantEnv } : {}) },
              now,
            );
            recordHealth(data, entry.provider, { at: new Date(now).toISOString(), op: "create", ok: true, ms: Math.max(0, now - started) }, keep);
            // A free create that works is what a half-open free tier was waiting for: it's back.
            if (rec.billing === "free") freeCreateWorked(data, entry.provider, now);
            return undefined;
          });
        } catch (err) {
          problem = `recording it failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      if (problem === undefined) {
        // Everything the adapter was given as variables (resolved, brokered placeholders, the
        // broker's base URLs), for every command this process runs in the box.
        if (adapter.info.envAtCreate === false) this.execEnvs.set(id, { ...forProvider.env });
        let environment = envRecord;
        if (needsBringUp(applied)) {
          // Never hand over a half-set-up box: it is brought up here, or killed.
          const handle = new Sandbox(this, id, entry.provider, made.providerSandboxId, attempts);
          let up: Awaited<ReturnType<typeof this.bringUpBox>>;
          try {
            up = await this.bringUpBox(withExecEnv(handle, buildExecEnv), adapter, applied, archive, granted, { replaceRepos: baked !== undefined, ...(lock ? { network: lock } : {}) });
          } catch (err) {
            this.execEnvs.delete(id);
            throw err;
          }
          if ("failed" in up) {
            this.execEnvs.delete(id);
            attempts.push({ provider: entry.provider, outcome: "failed", kind: "transient", detail: up.failed.slice(0, 300), until: this.now() });
            continue;
          }
          environment = up.environment;
          if (lifetimeSec > requestedSec) await this.restoreLifetime(adapter, id, made.providerSandboxId, requestedSec);
        }
        attempts.push({ provider: entry.provider, outcome: "created", detail: entry.lane, lane: entry.lane, billing: entry.billing });
        // Lazy preparation: set up on create this time, so queue a build here for next time.
        if (!baked && !purpose.build && !purpose.verify && !purpose.check && resolved.environment && this.prepareMode === "lazy") await this.queueLazy(resolved, adapter);
        return new Sandbox(this, id, entry.provider, made.providerSandboxId, attempts, false, environment);
      }
      const error = `created ${made.providerSandboxId}, but ${problem}`;
      await this.discard(adapter, id, made.providerSandboxId, error);
      if (granted) await this.broker!.revoke(id).catch(() => undefined);
      // Nothing to wait for: the next candidate, or a retry, may work at once.
      attempts.push({ provider: entry.provider, outcome: "failed", kind: "transient", detail: error.slice(0, 300), until: this.now() });
    }
    throw new NoProviderAvailableError(attempts);
  }

  /**
   * What the record of a box on a provider that takes no variables at create keeps of them: the
   * request's variables and envFrom as given, plus brokered placeholders (not secret). Not the
   * grant's token: the variables that carry it (gateway base URLs, the proxy URL) are recorded by
   * `created` with the token written as `{grant}` (`grantTemplates`), and filled in from the broker.
   */
  private execEnvRecord(unresolved: { env: Record<string, string>; envFrom?: EnvSource[] }, bindings: Binding[]): SandboxRecord["execEnv"] {
    const env = { ...unresolved.env };
    for (const b of bindings) env[b.name] = b.placeholder;
    if (!Object.keys(env).length && !unresolved.envFrom?.length) return undefined;
    return { env, ...(unresolved.envFrom ? { envFrom: unresolved.envFrom } : {}) };
  }

  /**
   * The variables to add to every command in a box on a provider that takes none at create:
   * this process's own copy when it made the box, else the record's, references read again (and
   * checked against the allow list, as at create), and the grant-bearing ones rebuilt with the
   * grant's credential read from the broker (`BrokerClient.credential`). Undefined for every other
   * provider.
   *
   * When the credential can't be had (the grant was revoked or has expired, the broker can't be
   * reached or can't read credentials back), commands still run, without the variables that need
   * it: a process warning says so once per box, and `grantProblem` (and `connect`'s `warnings`)
   * give the reason. A broker that couldn't be reached is asked again after 30 seconds; a refusal
   * stands.
   */
  async execEnvFor(id: string, provider: string): Promise<Record<string, string> | undefined> {
    if (this.adapters.get(provider)?.info.envAtCreate !== false) return undefined;
    const mine = this.execEnvs.get(id);
    if (mine) return mine;
    const src = (await this.ledger.read()).sandboxes[id]?.execEnv;
    if (!src) {
      // Nothing to add (its create had no variables): don't read the ledger again for it.
      this.execEnvs.set(id, {});
      return undefined;
    }
    const base = hasSecretRefs(src.env) || src.envFrom?.length ? await this.secrets.callerEnv(src.env, src.envFrom) : src.env;
    if (!src.grant) {
      this.execEnvs.set(id, base);
      return base;
    }
    const held = this.grantProblems.get(id);
    let token: string | undefined;
    let problem = held && (held.retryAt === undefined || held.retryAt > this.now()) ? held.problem : undefined;
    if (problem === undefined) {
      try {
        if (!this.broker) throw new SandboxRouterError("invalid", this.brokerProblem ? `no broker: ${this.brokerProblem}` : "no broker is configured (secrets.broker.url)");
        if (!this.broker.credential) throw new SandboxRouterError("invalid", "this router's broker can't read a grant's credential back");
        token = (await this.broker.credential(id)).token;
      } catch (err) {
        const e = classify(err, "broker");
        problem = e.message.replace(/^broker: /, "");
        this.grantProblems.set(id, { problem, ...(e.kind === "transient" || e.kind === "rate_limit" ? { retryAt: this.now() + CREDENTIAL_RETRY_MS } : {}) });
        if (!held) {
          const names = Object.entries(src.grant).filter(([, v]) => v.includes(GRANT_MARK)).map(([k]) => k);
          process.emitWarning(`sandboxrouting: ${id}: commands run without ${names.join(", ")}, which carry its broker grant: ${problem}`);
        }
      }
    }
    const env: Record<string, string> = { ...base };
    for (const [k, v] of Object.entries(src.grant)) {
      if (!v.includes(GRANT_MARK)) env[k] = v;
      else if (token !== undefined) env[k] = v.split(GRANT_MARK).join(token);
    }
    if (token === undefined) {
      // A refusal stands, so this is what the box's commands get here from now on; a broker that
      // couldn't be reached is asked again once its wait is over.
      if (this.grantProblems.get(id)?.retryAt === undefined) this.execEnvs.set(id, env);
      return env;
    }
    this.grantProblems.delete(id);
    this.execEnvs.set(id, env);
    return env;
  }

  /**
   * Why a box's grant-bearing variables are missing from its commands in this process (see
   * `execEnvFor`), or undefined when they aren't.
   */
  grantProblem(id: string): string | undefined {
    return this.grantProblems.get(id)?.problem;
  }

  // ------------------------------------------------------------------ preparation

  /** A build's target: a provider, or the image tier's pseudo-provider. */
  private buildTarget(id: string): ProviderAdapter | undefined {
    return this.adapters.get(id) ?? (id === IMAGE_TARGET ? this.imageTarget : undefined);
  }

  /** Every build target: the providers that can prepare, and the image tier when it is on. */
  private buildTargets(): ProviderAdapter[] {
    return [...this.providers(), ...(this.imageTarget ? [this.imageTarget] : [])];
  }

  /** The build `spec`'s environment would have on `target`; for the image tier, only an environment it can build. */
  private plannedFor(spec: ResolvedSpec, target: ProviderAdapter): PlannedBuild | undefined {
    if (target === this.imageTarget && imageBuildProblem(spec) !== undefined) return undefined;
    return plannedBuild(spec, target);
  }

  /**
   * The image a create on `adapter` would start from: a usable image-tier build, for a provider
   * that runs custom images and would start from the environment's `image` (no template for it).
   */
  private imageBuildFor(data: LedgerData, spec: ResolvedSpec, adapter: ProviderAdapter, now: number): BuildRecord | undefined {
    const t = this.imageTarget;
    if (!t || !spec.environment || spec.template?.[adapter.info.id] || !canUseImage(adapter, this.config.environments.imageBuilder?.registry)) return undefined;
    if (imageBuildProblem(spec) !== undefined) return undefined;
    return preparedBuild(data, spec, t, now);
  }

  /**
   * Queues a build of `spec`'s environment on `adapter` if there is none (a lazy create). Only for
   * environments the store knows (an SDK caller's inline definition isn't prepared), only when the
   * request leaves what the artifact holds as the environment says, and only a ledger write:
   * queued builds run in `runBuilds`, never inside a create.
   */
  private async queueLazy(spec: ResolvedSpec, adapter: ProviderAdapter): Promise<void> {
    // A provider with no prepared builds of its own may still start from the image tier's image.
    const viaImage = !canPrepare(adapter) && this.imageTarget && canUseImage(adapter, this.config.environments.imageBuilder?.registry) && !spec.template?.[adapter.info.id];
    const planned = viaImage ? this.plannedFor(spec, this.imageTarget!) : plannedBuild(spec, adapter);
    if (!planned) return;
    try {
      if ((await this.ledger.read()).environmentBuilds[planned.key]) return;
      if (!(await this.environmentStore.get(`${planned.environment}@${planned.version}`))) return;
      // Builds are of the environment's version alone (runBuild makes them from it): a request
      // whose own fields change what the artifact would hold (image, template, os, network) queues none.
      const own = await this.resolveRequest({ environment: `${planned.environment}@${planned.version}` });
      const base = viaImage ? this.plannedFor(own, this.imageTarget!) : plannedBuild(own, adapter);
      if (base?.key !== planned.key) return;
      await this.ledger.update((data) => {
        if (data.environmentBuilds[planned.key]) return;
        data.environmentBuilds[planned.key] = transitionBuild(undefined, { type: "queue", build: ownedBuild(data, planned) }, this.now())!;
      });
    } catch (err) {
      process.emitWarning(`sandboxrouting: queueing a prepared build of ${planned.environment} on ${planned.provider} failed: ${errText(err)}`);
    }
  }

  private buildView(rec: BuildRecord, now: number, current?: boolean): BuildView {
    const adapter = this.buildTarget(rec.provider);
    const view = buildStatus(rec, now, { prepareVersion: adapter?.info.prepareVersion, maxAttempts: this.config.environments.maxBuildAttempts });
    return current === undefined ? view : { ...view, current };
  }

  /** For each provider, the key of the build the environment's current version would use there (none when it is gone). */
  private async currentBuildKeys(environment: string): Promise<Map<string, string> | undefined> {
    let resolved: ResolvedSpec;
    try {
      resolved = await this.resolveRequest({ environment });
    } catch {
      return undefined;
    }
    const out = new Map<string, string>();
    for (const a of this.buildTargets()) {
      const planned = this.plannedFor(resolved, a);
      if (planned) out.set(a.info.id, planned.key);
    }
    return out;
  }

  private async environmentBuilds(environment: string): Promise<BuildView[]> {
    const ref = parseEnvironmentRef(environment);
    if (!ref) throw new SandboxRouterError("invalid", `${JSON.stringify(environment)} is not an environment name`);
    const current = await this.currentBuildKeys(ref.name);
    const data = await this.ledger.read();
    const now = this.now();
    return Object.values(data.environmentBuilds)
      .filter((b) => b.environment === ref.name)
      .map((b) => this.buildView(b, now, current?.get(b.provider) === b.key))
      .sort((a, b) => a.provider.localeCompare(b.provider) || b.createdAt.localeCompare(a.createdAt));
  }

  private async prepareEnvironment(environment: string, opts: { providers?: string[]; wait?: boolean }): Promise<PrepareReport> {
    if (typeof environment !== "string") throw new SandboxRouterError("invalid", "prepare takes an environment's name (name or name@version)");
    const resolved = await this.resolveRequest({ environment });
    const applied = resolved.environment!;
    if (!cacheable(applied)) {
      throw new SandboxRouterError(
        "invalid",
        applied.setup?.cacheable === false ? `environment ${applied.name}: setup.cacheable is false` : `environment ${applied.name} has nothing to prepare (no setup script, files or baked repositories)`,
      );
    }
    const data = await this.ledger.read();
    const route = this.planWith(data, resolved);
    const routable = new Set(route.ordered.map((e) => e.provider));
    const skippedBy = new Map(route.skipped.map((x) => [x.provider, x.reason]));
    const registry = this.config.environments.imageBuilder?.registry;
    // The image serves the providers routing would use that run custom images and prepare nothing themselves.
    const imageUsers = route.ordered.map((e) => this.adapter(e.provider)).filter((a) => !canPrepare(a) && canUseImage(a, registry) && !resolved.template?.[a.info.id]);
    const wanted =
      opts.providers ??
      [...route.ordered.map((e) => e.provider).filter((p) => canPrepare(this.adapter(p))), ...(this.imageTarget && imageUsers.length && !imageBuildProblem(resolved) ? [IMAGE_TARGET] : [])];
    const skipped: PrepareReport["skipped"] = [];
    const keys: string[] = [];
    for (const provider of wanted) {
      if (provider === IMAGE_TARGET) {
        const problem = !this.imageTarget
          ? "the image tier is off (config environments.imageBuilder)"
          : (imageBuildProblem(resolved) ?? (routable.size && !route.ordered.some((e) => canUseImage(this.adapter(e.provider), registry)) ? `no provider routing would use can start from it (${registry ? "none runs custom images" : "without a registry, only the docker provider can"})` : undefined));
        if (problem) {
          skipped.push({ provider, reason: problem });
          continue;
        }
      }
      const adapter = provider === IMAGE_TARGET ? this.imageTarget! : this.adapter(provider);
      const planned = this.plannedFor(resolved, adapter);
      if (!planned) {
        skipped.push({ provider, reason: `${provider} can't prepare an environment (no snapshotForReuse or buildPrepared)` });
        continue;
      }
      if (provider !== IMAGE_TARGET && !routable.has(provider)) {
        skipped.push({ provider, reason: skippedBy.get(provider) ?? "routing wouldn't use it" });
        continue;
      }
      const why = await this.ledger.update((d) => {
        const cur = d.environmentBuilds[planned.key];
        if (cur?.uncacheable) return `not cacheable: ${cur.uncacheable}`;
        const next = transitionBuild(cur, { type: "queue", build: ownedBuild(d, planned), reset: true }, this.now());
        if (next) d.environmentBuilds[planned.key] = next;
        return undefined;
      });
      if (why) skipped.push({ provider, reason: why });
      else keys.push(planned.key);
    }
    if (opts.wait && keys.length) await this.runBuilds({ keys });
    const after = await this.ledger.read();
    const now = this.now();
    const builds = keys.flatMap((k) => (after.environmentBuilds[k] ? [this.buildView(after.environmentBuilds[k], now, true)] : []));
    return { name: applied.name, version: applied.version, builds, skipped };
  }

  /** Claims every claimable build (or those in `keys`) under a lease and runs them, in parallel. */
  async runBuilds(opts: { keys?: string[]; max?: number } = {}): Promise<BuildView[]> {
    const data = await this.ledger.read();
    const max = this.config.environments.maxBuildAttempts;
    const todo = Object.values(data.environmentBuilds)
      .filter((b) => (!opts.keys || opts.keys.includes(b.key)) && claimable(b, this.now(), max))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key))
      .slice(0, opts.max === undefined ? undefined : Math.max(0, opts.max));
    const ran = await Promise.all(
      todo.map(async (b): Promise<BuildView | undefined> => {
        let leaseSec = 3600;
        try {
          const v = await this.lookupEnvironment(`${b.environment}@${b.version}`);
          const setup = v.spec.setup;
          // Two bring-ups (the build box, then the check box) and the snapshot.
          leaseSec = 2 * bringUpTimeoutSec({ name: v.name, version: v.version, hash: v.hash, ref: "", ...(setup ? { setup } : {}), ...(v.spec.repos ? { repos: v.spec.repos } : {}) }) + 900;
        } catch {
          // runBuild says why
        }
        const claimed = await this.ledger.update((d) => {
          const cur = d.environmentBuilds[b.key];
          const next = cur && transitionBuild(cur, { type: "claim", owner: this.buildOwner, leaseSec, maxAttempts: max }, this.now());
          if (!next || next === cur) return undefined;
          d.environmentBuilds[b.key] = next;
          return next;
        });
        return claimed ? this.runBuild(claimed) : undefined;
      }),
    );
    return ran.filter((v): v is BuildView => v !== undefined);
  }

  /** Writes a build event under the lock; returns the record after it (unchanged when it didn't apply). */
  private async buildEvent(key: string, ev: BuildEvent): Promise<BuildRecord | undefined> {
    return this.ledger.update((d) => {
      const next = transitionBuild(d.environmentBuilds[key], ev, this.now());
      if (next) d.environmentBuilds[key] = next;
      else delete d.environmentBuilds[key];
      return next;
    });
  }

  /**
   * One attempt at a claimed build. Box then snapshot: a create routed to the provider with the
   * environment's start and setup network, every variable (and a random marker) passed per exec,
   * brought up exactly as any create; then `snapshotForReuse`, whose ref goes on the record at once;
   * then a check box started from the artifact, where the marker is searched for (a hit fails the
   * build for good: setup wrote a secret to disk). Declarative: `buildPrepared` from a recipe.
   */
  private async runBuild(rec: BuildRecord): Promise<BuildView> {
    const owner = this.buildOwner;
    const started = this.now();
    const adapter = this.buildTarget(rec.provider);
    let ref: string | undefined;
    const kill = (sbx: Sandbox | undefined) => sbx?.kill().catch(() => undefined);
    const removeArtifact = async () => {
      if (ref === undefined || !adapter?.deletePrepared) return;
      const r = ref;
      await this.contextFor(adapter)
        .then((ctx) => adapter.deletePrepared!(r, ctx))
        .catch((err) => process.emitWarning(`sandboxrouting: deleting ${rec.provider} artifact ${r} failed (the sweep retries): ${errText(err)}`));
    };
    const finish = async (ev: BuildEvent): Promise<BuildView> => {
      const after = await this.buildEvent(rec.key, ev);
      return this.buildView(after ?? rec, this.now());
    };
    let box: Sandbox | undefined;
    let check: Sandbox | undefined;
    try {
      if (!adapter || !canPrepare(adapter)) throw new Error(`${rec.provider} can't prepare environments`);
      const envRef = `${rec.environment}@${rec.version}`;
      const resolved = await this.resolveRequest({ environment: envRef });
      const planned = this.plannedFor(resolved, adapter);
      if (planned?.key !== rec.key) throw new Error(`the build for ${envRef} on ${rec.provider} is now ${planned?.key ?? "nothing"} (the adapter's prepare version changed?)`);
      const applied = resolved.environment!;
      const ctx = await this.contextFor(adapter);
      // A retry after a crash may find the artifact its last attempt made: start clean.
      if (adapter.listPrepared && adapter.deletePrepared) {
        for (const a of await adapter.listPrepared(rec.artifact, ctx)) if (a.name === rec.artifact) await adapter.deletePrepared(a.ref, ctx);
      }
      const spec: SandboxSpec = { environment: envRef, providers: [rec.provider], metadata: { [PURPOSE_KEY]: "prepare" } };

      if (rec.via === "recipe" || !adapter.snapshotForReuse) {
        // Declarative: no box, no variables (nothing to bake), the recipe from the definition.
        if (applied.repos?.length) throw new Error("a recipe build can't fetch repositories; this provider needs snapshotForReuse for this environment");
        const base = resolved.template?.[rec.provider] ?? resolved.image ?? "";
        const files: Record<string, { content: Uint8Array; mode?: number }> = {};
        for (const [to, f] of Object.entries(applied.files ?? {})) {
          if ("content" in f) files[to] = { content: f.encoding === "base64" ? Buffer.from(f.content, "base64") : new TextEncoder().encode(f.content), ...(f.mode === undefined ? {} : { mode: f.mode }) };
        }
        const pricing = adapter.info.pricing;
        const res = await adapter.buildPrepared!(
          {
            name: rec.artifact,
            base: { ...(resolved.image ? { image: resolved.image } : {}), ...(resolved.template?.[rec.provider] ? { template: resolved.template[rec.provider] } : {}) },
            dockerfile: recipeDockerfile(base || "scratch", applied),
            files,
            ...(applied.setup?.script === undefined ? {} : { script: applied.setup.script }),
            cpu: resolved.cpu || pricing.defaultCpu,
            memoryMiB: resolved.memoryMiB || pricing.defaultMemoryMiB,
            timeoutSec: bringUpTimeoutSec(applied),
            metadata: { [PURPOSE_KEY]: "prepare", [ENVIRONMENT_KEY]: applied.ref },
            ...(applied.setup?.network ?? resolved.network ? { setupNetwork: (applied.setup?.network ?? resolved.network)! } : {}),
          },
          ctx,
        );
        ref = res.ref;
        await this.buildEvent(rec.key, { type: "snapshotted", owner, ...res });
        return await finish({ type: "built", owner, buildMs: Math.max(0, this.now() - started), ...res });
      }

      const build: NonNullable<BoxPurpose["build"]> = { canary: `sbrc_${randomBytes(18).toString("hex")}` };
      box = await this.createBox(spec, {}, { build });
      const setupMs = box.environment?.bringUp?.setupMs;
      const res = await adapter.snapshotForReuse(box.providerSandboxId, rec.artifact, ctx);
      ref = res.ref;
      // Before anything else can fail: a crash after this leaves a record that knows the artifact.
      const noted = await this.buildEvent(rec.key, { type: "snapshotted", owner, ...res, sandboxId: box.id });
      if (noted?.ref !== ref) {
        // Someone else holds the build now (our lease ran out): this artifact is nobody's.
        await kill(box);
        await removeArtifact();
        return this.buildView(noted ?? rec, this.now());
      }
      await kill(box);
      box = undefined;

      // The artifact's first boot: no variables at all, then the marker searched for.
      check = await this.createBox(spec, {}, { verify: { ref } });
      // The marker and every secret value the build box had, each split across two variables.
      const needles = searchNeedles(build.canary, build.secrets ?? {});
      const found = await check.commands.run(canarySearchScript(needles.length), { env: needleEnv(needles), timeoutSec: Math.max(1, Math.min(120, adapter.info.maxExecSec ?? 120)) });
      await kill(check);
      check = undefined;
      const out = found.stdout.trim();
      const hit = /^hit (\d+) (.*)$/s.exec(out);
      if (hit) {
        await removeArtifact();
        // Where, and whose value: never the value itself.
        const what = needles[Number(hit[1])]?.what ?? "a secret";
        return await finish({ type: "failed", owner, error: `setup writes a secret to disk: ${what} was found (${hit[2]!.slice(0, 300)})`, uncacheable: "setup writes a secret to disk; use brokered secrets for what setup needs" });
      }
      if (found.exitCode !== 0 || out !== "clean") throw new Error(`checking the artifact for baked secrets failed (exit ${found.exitCode}): ${(found.stderr || out).slice(0, 300)}`);
      return await finish({ type: "built", owner, buildMs: Math.max(0, this.now() - started), ...res, ...(setupMs === undefined ? {} : { setupMs }) });
    } catch (err) {
      await kill(box);
      await kill(check);
      await removeArtifact();
      const msg = err instanceof NoProviderAvailableError ? `no box for the build: ${err.attempts.map((a) => `${a.provider}: ${a.detail ?? a.outcome}`).join("; ")}` : errText(err);
      return finish({ type: "failed", owner, error: msg });
    }
  }

  /**
   * Converges prepared builds. Locally: builds whose holder died (lease lapsed) go back to the queue,
   * builds of superseded versions are retired a grace period after their last use, expired ones at
   * once, and each provider keeps at most `maxPreparedPerProvider` ready builds. With `remote`:
   * retired artifacts are deleted, an artifact a dead holder left is deleted before its build is
   * queued again, and artifacts named like ours that no build record knows (a crash between the
   * snapshot and its ledger write) are deleted.
   */
  private async sweepBuilds(remote: boolean): Promise<void> {
    const max = this.config.environments.maxBuildAttempts;
    let data = await this.ledger.read();
    const lapsed = (b: BuildRecord, now: number) => b.state === "building" && b.lease !== undefined && Date.parse(b.lease.until) <= now;
    for (const b of Object.values(data.environmentBuilds)) {
      if (!lapsed(b, this.now())) continue;
      if (b.ref !== undefined) {
        const adapter = this.buildTarget(b.provider);
        if (!remote || !adapter?.deletePrepared) continue;
        try {
          await adapter.deletePrepared(b.ref, await this.contextFor(adapter));
        } catch {
          continue;
        }
      }
      await this.ledger.update((d) => {
        const cur = d.environmentBuilds[b.key];
        // Under the lock: still the same lapsed lease, and no artifact we didn't just delete.
        if (!cur || !lapsed(cur, this.now()) || (cur.ref !== undefined && cur.ref !== b.ref)) return;
        const next = transitionBuild(cur, { type: "leaseLapsed", maxAttempts: max }, this.now());
        if (next) d.environmentBuilds[b.key] = next;
      });
    }

    // Retire: superseded (after the grace period), expired, or past the per-provider cap.
    data = await this.ledger.read();
    const names = [...new Set(Object.values(data.environmentBuilds).map((b) => b.environment))];
    const current = new Map<string, Map<string, string> | undefined>();
    for (const n of names) current.set(n, await this.currentBuildKeys(n));
    const grace = this.config.environments.retireAfterSec * 1000;
    const cap = this.config.environments.maxPreparedPerProvider;
    const lastUse = (b: BuildRecord) => Math.max(Date.parse(b.readyAt ?? b.createdAt), Date.parse(b.usedAt ?? b.createdAt));
    const retireWhy = (b: BuildRecord, now: number): string | undefined => {
      const isCurrent = current.get(b.environment)?.get(b.provider) === b.key;
      if (b.state === "ready") {
        if (b.expiresAt !== undefined && Date.parse(b.expiresAt) <= now) return "the provider's artifact expired";
        if (!isCurrent && now - lastUse(b) >= grace) return "superseded by a newer version";
      } else if ((b.state === "queued" || b.state === "failed") && !isCurrent) return "superseded by a newer version";
      return undefined;
    };
    await this.ledger.update((d) => {
      const now = this.now();
      for (const [k, b] of Object.entries(d.environmentBuilds)) {
        const why = retireWhy(b, now);
        if (!why) continue;
        const next = transitionBuild(b, { type: "retire", reason: why }, now);
        if (next) d.environmentBuilds[k] = next;
        else delete d.environmentBuilds[k];
      }
      const ready = new Map<string, BuildRecord[]>();
      for (const b of Object.values(d.environmentBuilds)) if (b.state === "ready") ready.set(b.provider, [...(ready.get(b.provider) ?? []), b]);
      for (const list of ready.values()) {
        for (const b of list.sort((x, y) => lastUse(y) - lastUse(x)).slice(cap)) {
          d.environmentBuilds[b.key] = transitionBuild(b, { type: "retire", reason: `over environments.maxPreparedPerProvider (${cap})` }, now)!;
        }
      }
    });
    if (!remote) return;

    // Delete retired artifacts.
    data = await this.ledger.read();
    for (const b of Object.values(data.environmentBuilds)) {
      if (b.state !== "retired" || b.ref === undefined) continue;
      const adapter = this.buildTarget(b.provider);
      if (!adapter?.deletePrepared) continue;
      try {
        await adapter.deletePrepared(b.ref, await this.contextFor(adapter));
      } catch (err) {
        // Already gone at the provider: as deleted as it gets.
        if (classify(err, b.provider).kind !== "not_found") continue;
      }
      await this.buildEvent(b.key, { type: "deleted" });
    }

    // Orphans: artifacts named like ours (sbr-<one of our environments>-<hash12>-<this ledger's id>)
    // that no record knows. Another ledger's, and names from before ledgers had ids, are never touched.
    const ours = new Set([...names, ...(await this.environmentStore.list().catch(() => [])).map((e) => e.name)]);
    const ledgerId = data.id;
    for (const adapter of this.buildTargets()) {
      if (!adapter.listPrepared || !adapter.deletePrepared || !isConfigured(adapter, this.ctxFor(adapter))) continue;
      let listed: { ref: string; name: string }[];
      let ctx: ProviderContext;
      try {
        ctx = await this.contextFor(adapter);
        listed = await adapter.listPrepared(ARTIFACT_PREFIX, ctx);
      } catch {
        continue;
      }
      const fresh = await this.ledger.read();
      const now = this.now();
      const known = new Set<string>();
      const inProgress = new Set<string>();
      for (const b of Object.values(fresh.environmentBuilds)) {
        if (b.provider !== adapter.info.id) continue;
        if (b.ref !== undefined) known.add(b.ref);
        if (b.state === "building" && !lapsed(b, now)) inProgress.add(b.artifact);
      }
      for (const a of listed) {
        if (known.has(a.ref) || inProgress.has(a.name)) continue;
        const m = /^sbr-(.+)-([0-9a-f]{12})-([0-9a-f]{8})$/.exec(a.name);
        if (!m || ledgerId === undefined || m[3] !== ledgerId || ![...ours].some((env) => artifactName(env, m[2]!, ledgerId) === a.name)) continue;
        await adapter.deletePrepared(a.ref, ctx).catch(() => undefined);
      }
    }
  }

  /**
   * After bring-up: the box gets the lifetime its create asked for, from now (it was made with the
   * bring-up's time limit on top). Where the provider can't change a live box's timeout, or
   * refuses, it keeps the longer one, and its record says so.
   */
  private async restoreLifetime(adapter: ProviderAdapter, id: string, providerSandboxId: string, timeoutSec: number): Promise<void> {
    if (!adapter.setTimeout) return;
    try {
      await adapter.setTimeout(providerSandboxId, timeoutSec, await this.contextFor(adapter));
      await this.ledger.update((data) => {
        const rec = data.sandboxes[id];
        if (rec?.state === "running" && effectiveState(rec, this.now()) === "running") data.sandboxes[id] = transition(rec, { type: "timeoutSet", timeoutSec }, this.now());
      });
      await this.extendGrant((await this.ledger.read()).sandboxes[id]);
    } catch (err) {
      process.emitWarning(`sandboxrouting: setting ${id}'s lifetime back to ${timeoutSec} s after bring-up failed (it keeps the longer one): ${errText(err)}`);
    }
  }

  /**
   * What bring-up does to the network for these steps, or undefined when nothing: setNetwork calls
   * (a lock after create, the runtime policy after setup), and behind the router's proxy the CA put
   * in the box and the grant's policy replaced after setup.
   */
  private networkLock(adapter: ProviderAdapter, id: string, providerSandboxId: string, steps: NetworkSteps, ca?: string): BringUpNetwork | undefined {
    const proxy = steps.proxy;
    if (!steps.afterCreate && !steps.afterSetup && !proxy) return undefined;
    const apply = (n: CompiledNetwork, when: string) => async () => {
      if (!adapter.setNetwork) throw new BringUpError("infrastructure", `${adapter.info.id} can't set egress ${when}`);
      try {
        await adapter.setNetwork(providerSandboxId, n, await this.contextFor(adapter));
      } catch (err) {
        throw new BringUpError("infrastructure", `setting the network policy ${when} failed: ${err instanceof Error ? err.message : String(err)}`, undefined, {}, { cause: err });
      }
    };
    const narrowGrant = proxy?.afterSetup
      ? async () => {
          if (!this.broker?.setNetwork) throw new BringUpError("infrastructure", "the broker can't replace a grant's network policy");
          try {
            await this.broker.setNetwork(id, toWireNetwork(proxy.afterSetup!));
          } catch (err) {
            throw new BringUpError("infrastructure", `narrowing the proxy's policy after setup failed: ${err instanceof Error ? err.message : String(err)}`, undefined, {}, { cause: err });
          }
        }
      : undefined;
    const afterSetup = steps.afterSetup ? apply(steps.afterSetup, "after setup") : undefined;
    return {
      ...(steps.afterCreate ? { afterCreate: apply(steps.afterCreate, "after create") } : {}),
      ...(proxy && ca !== undefined
        ? {
            bootstrap: async (sbx) => {
              await installProxyCa(sbx, ca, Math.max(1, Math.min(60, adapter.info.maxExecSec ?? 60)));
            },
          }
        : {}),
      ...(afterSetup || narrowGrant
        ? {
            afterSetup: async () => {
              await afterSetup?.();
              await narrowGrant?.();
            },
          }
        : {}),
    };
  }

  /** Applies a network lock (and the proxy's CA) to a box with nothing else to bring up. Answers why it failed (the box is then killed), or undefined. */
  private async lockOnly(adapter: ProviderAdapter, sbx: Sandbox, lock: BringUpNetwork, granted: boolean): Promise<string | undefined> {
    const id = sbx.id;
    const providerSandboxId = sbx.providerSandboxId;
    try {
      await lock.afterCreate?.();
      await lock.bootstrap?.(sbx);
      await lock.afterSetup?.();
      return undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // The provider's trouble: it counts toward its health, and create tries the next one.
      await this.ledger
        .update((data) => {
          const now = this.now();
          recordHealth(data, adapter.info.id, { at: new Date(now).toISOString(), op: "create", ok: false, kind: "transient" }, this.config.routing.healthSamples);
        })
        .catch(() => undefined);
      await this.discard(adapter, id, providerSandboxId, `network lock: ${msg}`);
      if (granted) await this.broker!.revoke(id).catch(() => undefined);
      return `network lock: ${msg}`;
    }
  }

  /** What a box made from `applied` records at reservation, on the provider `plan` is for. */
  private environmentRecord(applied: AppliedEnvironment, plan: EnvironmentPlan, policy: NetworkPolicy | undefined, build?: string): EnvironmentRecord {
    return {
      name: applied.name,
      version: applied.version,
      hash: applied.hash,
      start: plan.start.via,
      ...(build ? { build } : {}),
      network: { mode: plan.network.mode, enforcement: plan.network.enforcement, ...(restricts(policy) ? { policy } : {}) },
      ...(needsBringUp(applied) ? { bringUp: { state: "pending" as const, timeoutSec: bringUpTimeoutSec(applied) } } : {}),
      ...(applied.maxTimeoutSec !== undefined ? { maxTimeoutSec: applied.maxTimeoutSec } : {}),
    };
  }

  /** A repository's archive, fetched by the router with the binding's value when it names one (the box never sees it). */
  private async fetchArchive(applied: AppliedEnvironment, repo: RepoSpec): Promise<Uint8Array> {
    let token: string | undefined;
    if (repo.auth) {
      const name = repo.auth.secret;
      const b = applied.secrets?.[name];
      if (b?.value !== undefined) {
        this.secrets.learn(b.value);
        token = b.value;
      } else if (b?.ref !== undefined) {
        try {
          token = (await this.secrets.callerEnv({ [name]: b.ref }))[name];
        } catch (err) {
          throw new BringUpError("environment", `reading ${name} for ${repo.url}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else throw new BringUpError("environment", `${repo.url}: auth.secret ${name} has no reference to read`);
    }
    return fetchRepoArchive(repo, token, this.bringUpTransport.fetch);
  }

  /**
   * Brings up a box made from an environment (bringup.ts) and records how it went. The
   * environment's own failure kills the box and throws invalid, with the setup log's tail: no
   * mark, no health sample, no failover, since the next provider would most likely fail the same
   * way. An infrastructure failure kills the box, counts against the provider's health, and
   * answers `failed` so create tries the next candidate.
   */
  private async bringUpBox(
    sbx: Sandbox,
    adapter: ProviderAdapter,
    applied: AppliedEnvironment,
    archive: (repo: RepoSpec) => Promise<Uint8Array>,
    granted: boolean,
    opts: { replaceRepos?: boolean; network?: BringUpNetwork } = {},
  ): Promise<{ environment: EnvironmentRecord } | { failed: string }> {
    const id = sbx.id;
    const provider = adapter.info.id;
    let err: BringUpError;
    try {
      const out = await bringUp({ sbx, id, info: adapter.info, applied, archive, mask: (t) => this.secrets.mask(t), transport: this.bringUpTransport, replaceRepos: opts.replaceRepos ?? false, ...(opts.network ? { network: opts.network } : {}) });
      const done = await this.ledger.update((data): EnvironmentRecord | string => {
        const rec = data.sandboxes[id];
        // The sweep gave up on it, or someone killed it meanwhile: it isn't ours to hand over.
        if (!rec || !inBringUp(rec)) return `its record was already ${rec?.state ?? "gone"}`;
        const next = transition(rec, { type: "bringUpDone", ...out }, this.now());
        data.sandboxes[id] = next;
        return next.environment!;
      });
      if (typeof done !== "string") return { environment: done };
      err = new BringUpError("infrastructure", `brought up, but ${done}`);
    } catch (raw) {
      err = raw instanceof BringUpError ? raw : new BringUpError("infrastructure", raw instanceof Error ? raw.message : String(raw), undefined, {}, { cause: raw });
    }
    if (err.fault === "infrastructure") {
      // The box's lifetime ran out while it was being brought up: not the provider's doing (the box
      // was made with the bring-up's time limit on top of its own), so no failover and no health sample.
      const rec = (await this.ledger.read().catch(() => undefined))?.sandboxes[id];
      const ranOut = rec !== undefined && (effectiveState(rec, this.now()) === "expired" || (rec.state === "stopped" && rec.reason === "expired"));
      if (ranOut) err = new BringUpError("environment", `the box's lifetime ran out during bring-up (${err.message}); give it a longer timeoutSec`, err.logTail, err.detail, { cause: err });
    }
    const keep = this.config.routing.healthSamples;
    await this.ledger
      .update((data) => {
        const rec = data.sandboxes[id];
        const now = this.now();
        if (rec?.environment?.bringUp?.state === "pending") {
          data.sandboxes[id] = transition(
            rec,
            {
              type: "bringUpFailed",
              error: `environment ${applied.name}: ${err.message}`.slice(0, 2000),
              ...(err.logTail === undefined ? {} : { logTail: err.logTail }),
              ...(err.detail.setupMs === undefined ? {} : { setupMs: err.detail.setupMs }),
              ...(err.detail.asRoot === undefined ? {} : { asRoot: err.detail.asRoot }),
            },
            now,
          );
        }
        // Only the provider's trouble counts toward its health.
        if (err.fault === "infrastructure") recordHealth(data, provider, { at: new Date(now).toISOString(), op: "create", ok: false, kind: "transient" }, keep);
      })
      .catch(() => undefined); // the kill goes ahead; the sweep reconciles the record
    await this.contextFor(adapter)
      .then((ctx) => adapter.kill(sbx.providerSandboxId, ctx))
      .catch(() => undefined);
    if (granted) await this.broker!.revoke(id).catch(() => undefined);
    if (err.fault === "environment") {
      // No provider on the error: it isn't the provider's, and a 400 stays {error, kind} (docs/rest.md).
      const log = err.logTail ? `\n--- setup log (last 4 KiB) ---\n${err.logTail}` : "";
      throw new SandboxRouterError("invalid", `environment ${applied.name}: ${err.message} (on ${provider}, sandbox ${id}, now killed)${log}`, undefined, { cause: err });
    }
    return { failed: `environment ${applied.name}: bring-up failed: ${err.message}` };
  }

  /**
   * What a create with this idempotency key gets instead of a new sandbox: the live one the key
   * made (`reused`), a conflict while that one is still being made, or nothing (none, or it ended).
   */
  private reuse(data: LedgerData, key: string): Sandbox | undefined {
    const hit = idempotentHit(data, key, this.owner?.tag, this.now());
    if (!hit) return undefined;
    if (hit.state === "creating" || inBringUp(hit)) throw new SandboxRouterError("conflict", `a create with idempotency key ${key} is still in progress; retry in a few seconds`);
    if (hit.state !== "running" && hit.state !== "paused") return undefined;
    if (effectiveState(hit, this.now()) === "expired") return undefined;
    return new Sandbox(this, hit.id, hit.provider, hit.providerSandboxId, [], true, hit.environment);
  }

  /**
   * A box the provider made that nobody will use: its record couldn't be written, or the sweep
   * gave up on its create. Its id goes on the record before the kill, so a kill that fails, or a
   * crash in between, leaves the remote sweep something to reap.
   */
  private async discard(adapter: ProviderAdapter, id: string, providerSandboxId: string, error: string): Promise<void> {
    await this.ledger
      .update((data) => {
        const rec = data.sandboxes[id];
        const now = this.now();
        if (rec?.state === "running" || rec?.state === "paused") {
          // The "created" write landed after all; what failed came after it.
          data.sandboxes[id] = transition(rec, { type: "stopped", reason: "killed" }, now);
        } else if (rec?.state === "creating" || (rec?.state === "failed" && rec.providerSandboxId === undefined)) {
          data.sandboxes[id] = transition(rec, { type: "createFailed", error, providerSandboxId }, now);
        }
      })
      .catch(() => undefined); // the ledger may be what is failing; the kill goes ahead anyway
    await this.contextFor(adapter)
      .then((ctx) => adapter.kill(providerSandboxId, ctx))
      .catch(() => undefined);
  }

  /** Reattach to a sandbox by router id, or adopt one by `provider:providerSandboxId`. */
  async connect(id: string): Promise<Sandbox> {
    const found = (await this.ledger.read()).sandboxes[id];
    const rec = found && this.visible(found) ? found : undefined;
    if (found && !rec) throw new SandboxRouterError("not_found", `no sandbox ${id}`);
    if (rec) {
      if (rec.state === "creating") throw new SandboxRouterError("invalid", `${id} is still being created`);
      if (inBringUp(rec)) throw new SandboxRouterError("invalid", `${id} is still being set up (environment ${rec.environment!.name})`);
      if (!rec.providerSandboxId) throw new SandboxRouterError("not_found", `${id} never started (${rec.state})`);
      const sbx = new Sandbox(this, id, rec.provider, rec.providerSandboxId, [], false, rec.environment);
      sbx.warnings.push(...(await this.connectWarnings(rec)));
      return sbx;
    }
    const sep = id.indexOf(":");
    if (sep > 0) {
      // Adopting by provider id would let a caller who sees only its own sandboxes take any box.
      if (this.owner?.sees) throw new SandboxRouterError("invalid", "adopting a sandbox by provider id isn't allowed with this credential");
      const provider = id.slice(0, sep);
      const psid = id.slice(sep + 1);
      const adapter = this.adapter(provider);
      const routerId = newSandboxId();
      // Adopted sandboxes are metered from now with the provider's default size.
      await this.ledger.update((data) => {
        const now = this.now();
        data.sandboxes[routerId] = transition(
          {
            id: routerId,
            provider,
            state: "creating",
            cpu: adapter.info.pricing.defaultCpu,
            memoryMiB: adapter.info.pricing.defaultMemoryMiB,
            createdAt: new Date(now).toISOString(),
            metadata: { adopted: "true", ...this.stamp, ...(this.owner ? { [OWNER_KEY]: this.owner.tag } : {}) },
          },
          { type: "created", providerSandboxId: psid, timeoutSec: this.config.defaults.timeoutSec },
          now,
        );
      });
      return new Sandbox(this, routerId, provider, psid, []);
    }
    throw new SandboxRouterError("not_found", `no sandbox ${id}`);
  }

  async get(id: string): Promise<SandboxView | undefined> {
    const data = await this.ledger.read();
    const rec = data.sandboxes[id];
    return rec && this.visible(rec) ? this.view(rec, this.now()) : undefined;
  }

  /**
   * What `connect(id)` would put in the handle's `warnings`, for a sandbox this caller sees (empty
   * for any other id): REST's GET /v1/sandboxes/{id} answers with them, so a caller of a router
   * elsewhere hears what a local `connect` says.
   */
  async sandboxWarnings(id: string): Promise<string[]> {
    const rec = (await this.ledger.read()).sandboxes[id];
    return rec && this.visible(rec) ? this.connectWarnings(rec) : [];
  }

  /**
   * What is wrong with a box that doesn't stop it working: for now, variables that carry its broker
   * grant (on a provider that takes them with every command) that this process can't rebuild. They
   * are rebuilt now, so a missing credential is said at connect rather than found by the first
   * command that needed it.
   */
  private async connectWarnings(rec: SandboxRecord): Promise<string[]> {
    const grant = rec.execEnv?.grant;
    if (!grant || !isLive(rec, this.now()) || this.adapters.get(rec.provider)?.info.envAtCreate !== false) return [];
    await this.execEnvFor(rec.id, rec.provider);
    const problem = this.grantProblem(rec.id);
    if (!problem) return [];
    const names = Object.keys(grant).filter((k) => grant[k]!.includes(GRANT_MARK));
    return [`commands run without the variables that carry its broker grant (${names.join(", ")}): ${problem}`];
  }

  async list(opts: { all?: boolean; metadata?: Record<string, string> } = {}): Promise<SandboxView[]> {
    const data = await this.ledger.read();
    const now = this.now();
    const want = Object.entries(opts.metadata ?? {});
    return Object.values(data.sandboxes)
      .filter((r) => this.visible(r) && (opts.all || isLive(r, now) || r.state === "paused"))
      .filter((r) => want.every(([k, v]) => Object.hasOwn(r.metadata, k) && r.metadata[k] === v))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.view(r, now));
  }

  async kill(id: string): Promise<void> {
    const sbx = await this.connect(id);
    await sbx.kill();
  }

  /**
   * Switches a running box's network (Claude's "network only" switch): to another environment's
   * network (`"name"`, `"name@version"`, `{ environment }`) or to a policy of its own (`{ network }`),
   * through the provider's live update (`info.egress.liveUpdate`), confirmed by the adapter before
   * the record says so. Only for a box made from an environment, running and handed over, on a
   * provider whose own control (or Docker's proxy) can express the new policy exactly.
   *
   * `mayWiden` (default true: the SDK and CLI are a person's surfaces) lets the new network reach
   * what the box's current one doesn't; false (MCP, REST without environments.restWrites) refuses
   * that, so an agent can only narrow its own box.
   */
  async switchNetwork(id: string, target: string | { environment: string } | { network: NetworkPolicy }, opts: { mayWiden?: boolean } = {}): Promise<{ id: string; provider: string; network: BoxNetwork }> {
    const mayWiden = opts.mayWiden !== false;
    const rec = (await this.ledger.read()).sandboxes[id];
    if (!rec || !this.visible(rec)) throw new SandboxRouterError("not_found", `no sandbox ${id}`);
    const now = this.now();
    if (effectiveState(rec, now) !== "running") throw new SandboxRouterError("invalid", `${id} is ${effectiveState(rec, now)}; only a running box can switch networks`);
    if (!rec.environment) throw new SandboxRouterError("invalid", `${id} wasn't made from an environment, so the router doesn't know its network; switching applies to boxes made from one`);
    if (inBringUp(rec)) throw new SandboxRouterError("invalid", `${id} is still being set up`);
    const psid = (rec as Extract<SandboxRecord, { state: "running" }>).providerSandboxId;

    // The new network, presets expanded, as a create would have it.
    let policy: NetworkPolicy;
    let from: string | undefined;
    const ref = typeof target === "string" ? target : "environment" in target ? target.environment : undefined;
    if (ref !== undefined) {
      const v = await this.lookupEnvironment(ref);
      policy = v.spec.network ? expandPresets(v.spec.network, this.networkPresets) : OPEN_NETWORK;
      from = `${v.name}@${v.version}`;
    } else {
      const n = networkPolicySchema.safeParse((target as { network: unknown }).network);
      if (!n.success) throw new SandboxRouterError("invalid", formatIssues(n.error, "network"));
      policy = expandPresets(n.data as NetworkPolicy, this.networkPresets);
    }

    // What the box has now. A record from before the policy was kept knows only the mode.
    const cur = rec.environment.network;
    const current: NetworkPolicy | undefined = cur.policy ?? (cur.mode === "open" ? OPEN_NETWORK : undefined);
    const wider = current === undefined ? (policy.mode === "none" ? undefined : `the box's current ${cur.mode} network isn't on its record`) : widerNetwork(current, policy, this.networkPresets);
    if (wider !== undefined && !mayWiden) {
      throw new SandboxRouterError("invalid", `switching ${id}'s network would widen it (${wider}); only a person can widen a box's network`);
    }

    const adapter = this.adapter(rec.provider);
    const eg = adapter.info.egress;
    if (!eg?.liveUpdate || !adapter.setNetwork) throw new SandboxRouterError("unsupported", `${rec.provider} can't change a running box's network`, rec.provider);
    if (eg.liveUpdate === "unconfirmed") throw new SandboxRouterError("unsupported", `${rec.provider} can't confirm a running box's new network (its API doesn't read the policy back), so the router won't say the box has it`, rec.provider);
    const checks = checkContext(await this.ledger.read(), rec.provider, this.now(), this.config.environments.checks.maxAgeDays);
    const facet = networkFacet(restricts(policy) ? policy : undefined, adapter, { ...this.environmentCaps(), ...checks });
    if ("problem" in facet) throw new SandboxRouterError("invalid", `${rec.provider} can't take that network: ${facet.problem}`, rec.provider);
    if (facet.enforcement === "advisory" || (facet.enforcement === "router" && eg.control !== "force-proxy") || this.config.providers[rec.provider]?.network?.declared) {
      throw new SandboxRouterError("unsupported", `${rec.provider} would enforce that network through ${facet.via ?? facet.enforcement}, which a live switch can't change`, rec.provider);
    }

    const ctx = await this.contextFor(adapter);
    await adapter.setNetwork(psid, compileNetwork(policy), ctx);
    const network: BoxNetwork = { mode: facet.mode, enforcement: facet.enforcement, ...(restricts(policy) ? { policy } : {}), ...(from ? { from } : {}), ...(wider !== undefined ? { widened: true } : {}) };
    const before = JSON.stringify(cur);
    // The guard in the write: still the network the decision above compared against.
    const outcome = await this.ledger.update((data): BoxNetwork | string => {
      const r = data.sandboxes[id];
      if (!r?.environment || JSON.stringify(r.environment.network) !== before) return r?.environment ? "its network changed meanwhile" : "its record is gone";
      let next: SandboxRecord;
      try {
        next = transition(r, { type: "networkSwitched", network }, this.now());
      } catch {
        return `it is ${effectiveState(r, this.now())} now`;
      }
      data.sandboxes[id] = next;
      return next.environment!.network;
    });
    if (typeof outcome === "string") {
      // Converge: the provider gets back whatever the record says the box has now.
      const fresh = (await this.ledger.read()).sandboxes[id];
      const keep = fresh?.environment?.network.policy ?? (fresh?.environment?.network.mode === "open" ? OPEN_NETWORK : undefined);
      if (fresh && effectiveState(fresh, this.now()) === "running" && keep) await adapter.setNetwork(psid, compileNetwork(keep), ctx).catch(() => undefined);
      throw new SandboxRouterError("conflict", `switching ${id}'s network: ${outcome}`);
    }
    return { id, provider: rec.provider, network: outcome };
  }

  // ------------------------------------------------------------------ status

  async status(opts: { refreshUsage?: boolean } = {}): Promise<ProviderStatus[]> {
    if (opts.refreshUsage) await this.refreshUsage();
    const data = await this.ledger.read();
    const now = this.now();
    return this.providers().map((a) => {
      const cfg = this.config.providers[a.info.id];
      const ctx = this.ctxFor(a);
      return {
        id: a.info.id,
        name: a.info.name,
        configured: isConfigured(a, ctx),
        enabled: isEnabled(a.info, cfg),
        selfHosted: Boolean(a.info.selfHosted),
        free: freeStatus(a.info, cfg, data, now, this.usageCache.get(a.info.id)?.usage),
        availability: availability(data, a.info.id, now),
        health: providerHealth(data, a.info.id, now, this.config.routing.circuitBreaker),
        live: Object.values(data.sandboxes).filter((r) => r.provider === a.info.id && isLive(r, now)).length,
        concurrency: cfg?.concurrency ?? a.info.freeTier.concurrency,
        capabilities: a.info.capabilities,
        isolation: cfg?.isolation ?? a.info.isolation,
        freeTierNotes: a.info.freeTier.notes,
        missingEnv: a.info.env.filter((e) => !ctx.env[e]),
      };
    });
  }

  /** Asks providers that have a usage API how much free credit is left. Cached 5 minutes. */
  async refreshUsage(): Promise<void> {
    const now = this.now();
    await Promise.all(
      this.providers().map(async (a) => {
        if (!a.usage || !isConfigured(a, this.ctxFor(a))) return;
        const cached = this.usageCache.get(a.info.id);
        if (cached && now - cached.at < 300_000) return;
        try {
          this.usageCache.set(a.info.id, { at: now, usage: await a.usage(await this.contextFor(a)) });
        } catch {
          // Usage APIs are advisory; the local ledger still meters.
        }
      }),
    );
  }

  /** Clears marks on a provider (e.g. after topping up credit or fixing a key), and its health history. */
  async clearMarks(provider: string, kind?: MarkKind): Promise<void> {
    await this.ledger.update((data) => {
      data.marks = data.marks.filter((m) => m.provider !== provider || (kind !== undefined && m.kind !== kind));
      if (kind === undefined) delete data.health[provider];
    });
  }

  // ------------------------------------------------------------------ lifecycle bookkeeping

  /** Applies a lifecycle event under the lock. The transition table lives in state.ts. */
  async apply(id: string, ev: SandboxEvent): Promise<SandboxRecord> {
    return this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      if (!rec) throw new SandboxRouterError("not_found", `no sandbox ${id} in the ledger`);
      const next = transition(rec, ev, this.now());
      data.sandboxes[id] = next;
      return next;
    });
  }

  /** Records a kill: a running or paused sandbox becomes stopped ("killed"); any other stays as it is. */
  async recordKill(id: string): Promise<void> {
    this.execEnvs.delete(id);
    this.grantProblems.delete(id);
    const rec = await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      if (rec?.state === "running" || rec?.state === "paused") data.sandboxes[id] = transition(rec, { type: "stopped", reason: "killed" }, this.now());
      return rec;
    });
    await this.revokeGrant(rec);
  }

  /**
   * Moves a running sandbox's deadline to `timeoutSec` from now, in the same write as the check
   * that what it may then spend still fits its free tier or the month's budget (holdProblem).
   * Throws a quota error, changing nothing, when it doesn't. Returns the old deadline, so a
   * provider that then refuses can be given it back (`restoreDeadline`).
   */
  async reserveDeadline(id: string, timeoutSec: number): Promise<number> {
    return this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      const now = this.now();
      if (!rec || rec.state !== "running" || effectiveState(rec, now) !== "running") {
        throw new SandboxRouterError("invalid", `${id} isn't running, so its deadline can't move`);
      }
      overMax(rec, timeoutSec);
      const problem = holdProblem({ adapters: this.providers(), config: this.config, data, now }, rec, timeoutSec);
      if (problem) throw new SandboxRouterError("quota", `can't keep ${id} for ${timeoutSec} s: ${problem}`, rec.provider);
      data.sandboxes[id] = transition(rec, { type: "timeoutSet", timeoutSec }, now);
      return Date.parse(rec.expiresAt);
    }).then(async (old) => {
      await this.extendGrant((await this.ledger.read()).sandboxes[id]);
      return old;
    });
  }

  /** Puts back a deadline `reserveDeadline` moved, when the provider didn't move it. */
  async restoreDeadline(id: string, expiresAt: number): Promise<void> {
    await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      const now = this.now();
      if (rec?.state !== "running" || effectiveState(rec, now) !== "running") return; // gone or over meanwhile
      data.sandboxes[id] = transition(rec, { type: "timeoutSet", timeoutSec: (expiresAt - now) / 1000 }, now);
    });
  }

  /**
   * Resumes a paused sandbox in the ledger for `timeoutSec`, in the same write as the check that
   * what it may then spend fits (holdProblem). Throws a quota error, changing nothing, when it
   * doesn't. `pauseAgain` undoes it when the provider then fails to resume.
   */
  async reserveResume(id: string, timeoutSec?: number): Promise<void> {
    await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      if (rec?.state !== "paused") throw new SandboxRouterError("invalid", `${id} isn't paused`);
      // Unsaid: the router's default, held to the environment's maxTimeoutSec.
      const max = rec.environment?.maxTimeoutSec;
      timeoutSec ??= max === undefined ? this.config.defaults.timeoutSec : Math.min(this.config.defaults.timeoutSec, max);
      overMax(rec, timeoutSec);
      const now = this.now();
      const problem = holdProblem({ adapters: this.providers(), config: this.config, data, now }, rec, timeoutSec);
      if (problem) throw new SandboxRouterError("quota", `can't resume ${id} for ${timeoutSec} s: ${problem}`, rec.provider);
      data.sandboxes[id] = transition(rec, { type: "resumed", timeoutSec }, now);
    });
    await this.extendGrant((await this.ledger.read()).sandboxes[id]);
  }

  /** Undoes `reserveResume` when the provider didn't resume the sandbox. */
  async pauseAgain(id: string): Promise<void> {
    await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      const now = this.now();
      if (rec?.state !== "running" || effectiveState(rec, now) !== "running") return;
      data.sandboxes[id] = transition(rec, { type: "paused" }, now);
    });
  }

  /**
   * The provider says the sandbox is gone. Records it as stopped and, when that happened
   * before its deadline (not just the provider enforcing the timeout), as a lost box in the
   * provider's health, in the same write.
   */
  async markGone(id: string): Promise<void> {
    this.execEnvs.delete(id);
    this.grantProblems.delete(id);
    await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      if (!rec || rec.state === "creating" || rec.state === "stopped" || rec.state === "failed") return;
      const now = this.now();
      if (effectiveState(rec, now) === "running") {
        const sample: HealthSample = { at: new Date(now).toISOString(), op: "lost", ok: false, kind: "not_found" };
        recordHealth(data, rec.provider, sample, this.config.routing.healthSamples);
      }
      data.sandboxes[id] = transition(rec, { type: "stopped", reason: "gone" }, now);
    });
  }

  /** Marks a provider after a refusal; returns when its mark lapses (ms epoch), if the error is a refusal. */
  async markFromError(provider: string, err: SandboxRouterError): Promise<number | undefined> {
    if (refusalKind(err.kind) === undefined) return undefined;
    return this.ledger.update((data) => this.mark(data, provider, err, this.now()));
  }

  /** The mark for a refusal, under the ledger lock. How long it lasts is decided in marks.ts. */
  private mark(data: LedgerData, provider: string, err: SandboxRouterError, now: number): number | undefined {
    const kind = refusalKind(err.kind);
    if (kind === undefined) return undefined;
    const tier = this.config.providers[provider]?.freeTier ?? this.adapter(provider).info.freeTier.tier;
    // A monthly grant comes back at the reset; any other refusal is checked again later each time.
    const monthly = tier.kind === "monthly-credit" || tier.kind === "monthly-hours";
    const resetsAt = kind === "quota" && monthly ? monthWindow(now).to : undefined;
    return markRefusal(data, { provider, kind, detail: err.message.slice(0, 200), now, resetsAt });
  }

  /**
   * Reconciles the ledger with reality. Locally: records past their deadline become
   * stopped at the deadline, and creates a crash left half done become failed. With
   * `remote`, asks each provider which sandboxes are alive, closes the rest, and deletes
   * the alive ones the ledger has already closed. Then runs queued builds, unless `builds` is
   * false (the hosted sweep runs them itself, with a cap and a time budget).
   */
  async sweep(opts: { remote?: boolean; builds?: boolean } = {}): Promise<{ stopped: number; failed: number; reaped: number }> {
    const result = await this.sweepLocal();
    await this.sweepBuilds(opts.remote === true).catch((err) => process.emitWarning(`sandboxrouting: sweeping prepared builds failed: ${errText(err)}`));
    if (!opts.remote) return result;
    for (const adapter of this.providers()) {
      if (!adapter.listAlive || !isConfigured(adapter, this.ctxFor(adapter))) continue;
      // A box that started running after this may be missing from the list without being gone.
      const listedAt = this.now();
      let alive: Set<string>;
      try {
        alive = new Set(await adapter.listAlive(await this.contextFor(adapter)));
      } catch {
        continue;
      }
      const n = await this.ledger.update((data) => {
        let count = 0;
        const now = this.now();
        for (const [id, rec] of Object.entries(data.sandboxes)) {
          if (rec.provider !== adapter.info.id || (rec.state !== "running" && rec.state !== "paused")) continue;
          // The first segment opens when the create is recorded.
          if (alive.has(rec.providerSandboxId) || Date.parse(rec.segments[0]?.start ?? rec.createdAt) >= listedAt) continue;
          data.sandboxes[id] = transition(rec, { type: "stopped", reason: "gone" }, now);
          count++;
        }
        return count;
      });
      result.stopped += n;

      // The ledger says these are over, yet the provider still runs them: a kill that failed
      // after recording its stop, a create whose record couldn't be written, a deadline the
      // provider doesn't enforce. A box a newer record holds (an adoption) is left alone.
      const data = await this.ledger.read();
      const held = new Set<string>();
      const doomed = new Set<string>();
      for (const rec of Object.values(data.sandboxes)) {
        if (rec.provider !== adapter.info.id) continue;
        if (rec.state === "running" || rec.state === "paused") held.add(rec.providerSandboxId);
        else if ((rec.state === "stopped" || rec.state === "failed") && rec.providerSandboxId && alive.has(rec.providerSandboxId)) doomed.add(rec.providerSandboxId);
      }
      for (const psid of doomed) {
        if (held.has(psid)) continue;
        await this.contextFor(adapter)
          .then((ctx) => adapter.kill(psid, ctx))
          .then(
            () => result.reaped++,
            () => undefined,
          );
      }
    }
    // Queued builds run here too (and in `sbr serve`'s loop): this is where a long-lived router converges.
    if (opts.builds === false) return result;
    await this.runBuilds().catch((err) => process.emitWarning(`sandboxrouting: running prepared builds failed: ${errText(err)}`));
    return result;
  }

  private async sweepLocal(): Promise<{ stopped: number; failed: number; reaped: number }> {
    const now = this.now();
    const data = await this.ledger.read();
    const due = Object.values(data.sandboxes).some(
      (r) => effectiveState(r, now) === "expired" || (r.state === "creating" && now - Date.parse(r.createdAt) > 10 * 60_000) || bringUpOverdue(r, now),
    );
    if (!due) {
      await this.compactIfDue(data);
      return { stopped: 0, failed: 0, reaped: 0 };
    }
    const toKill: { provider: string; psid: string }[] = [];
    const result = await this.ledger.update((d) => {
      let stopped = 0;
      let failed = 0;
      for (const [id, rec] of Object.entries(d.sandboxes)) {
        if (effectiveState(rec, now) === "expired") {
          d.sandboxes[id] = transition(rec, { type: "stopped", reason: "expired" }, now);
          if (rec.state === "running" && this.adapters.get(rec.provider)?.info.enforcesTimeout === false) {
            toKill.push({ provider: rec.provider, psid: rec.providerSandboxId });
          }
          stopped++;
        } else if (rec.state === "creating" && now - Date.parse(rec.createdAt) > 10 * 60_000) {
          d.sandboxes[id] = transition(rec, { type: "lost", error: "create never finished (process exited?)" }, now);
          // Made, but its network lock never finished: nobody has the box, so it goes.
          if (rec.providerSandboxId !== undefined) toKill.push({ provider: rec.provider, psid: rec.providerSandboxId });
          failed++;
        } else if (bringUpOverdue(rec, now)) {
          // Nobody will hand this box over: the process bringing it up is gone.
          d.sandboxes[id] = transition(rec, { type: "bringUpFailed", error: `environment ${rec.environment!.name}: bring-up never finished (process exited?)` }, now);
          if (rec.state === "running") toKill.push({ provider: rec.provider, psid: rec.providerSandboxId });
          failed++;
        }
      }
      return { stopped, failed, reaped: 0 };
    });
    // The provider won't stop these itself. Best effort here; `sweep({ remote })` retries.
    for (const { provider, psid } of toKill) {
      const adapter = this.adapter(provider);
      await this.contextFor(adapter)
        .then((ctx) => adapter.kill(psid, ctx))
        .then(
          () => result.reaped++,
          () => undefined,
        );
    }
    return result;
  }

  /** Folds finished records older than `compactAfterDays` (default 62) into per-month totals so the ledger stays small. */
  private async compactIfDue(snapshot: LedgerData): Promise<void> {
    const now = this.now();
    const cutoff = now - this.compactAfterMs;
    const old = (r: SandboxRecord) => (r.state === "stopped" || r.state === "failed") && Date.parse(r.endedAt) < cutoff;
    if (!Object.values(snapshot.sandboxes).some(old)) return;
    await this.ledger.update((data) => {
      for (const [id, rec] of Object.entries(data.sandboxes)) {
        if (!old(rec) || rec.state === "creating") continue;
        const adapter = this.adapters.get(rec.provider);
        if (adapter) {
          const pricing = effectivePricing(adapter.info, this.config.providers[rec.provider]);
          const usd = billableSeconds(rec, { from: 0, to: Number.POSITIVE_INFINITY }, now) * ratePerSecond(pricing, rec.cpu, rec.memoryMiB);
          const byMonth = (data.archivedUsd[rec.provider] ??= {});
          const key = monthKey(Date.parse(rec.createdAt));
          byMonth[key] = (byMonth[key] ?? 0) + usd;
        }
        delete data.sandboxes[id];
      }
    });
  }

  private view(rec: SandboxRecord, now: number): SandboxView {
    const adapter = this.adapters.get(rec.provider);
    const pricing = adapter ? effectivePricing(adapter.info, this.config.providers[rec.provider]) : undefined;
    const secs = billableSeconds(rec, { from: 0, to: Number.POSITIVE_INFINITY }, now);
    return {
      id: rec.id,
      provider: rec.provider,
      providerSandboxId: rec.state === "creating" ? undefined : rec.providerSandboxId,
      state: effectiveState(rec, now),
      cpu: rec.cpu,
      memoryMiB: rec.memoryMiB,
      createdAt: rec.createdAt,
      expiresAt: rec.state === "running" || rec.state === "paused" ? rec.expiresAt : undefined,
      endedAt: rec.state === "stopped" || rec.state === "failed" ? rec.endedAt : undefined,
      costUsd: pricing ? secs * ratePerSecond(pricing, rec.cpu, rec.memoryMiB) : 0,
      metadata: rec.metadata,
      error: rec.state === "failed" ? rec.error : undefined,
      ...(rec.environment ? { environment: `${rec.environment.name}@${rec.environment.version}` } : {}),
    };
  }
}

/**
 * The local environment store: config `environments.definitions`, plus the `environments/`
 * directory (`environments.dir`, relative to the config file; default next to it, or
 * `$SBR_HOME/environments` without a config file), with used versions kept in
 * `$SBR_HOME/environments/versions`.
 */
export function environmentStoreFor(config: RouterConfig, configPath: string | undefined, home: string): FileEnvironmentStore {
  const base = configPath ? dirname(configPath) : undefined;
  const dir = config.environments.dir ? resolvePath(base ?? process.cwd(), config.environments.dir) : base ? join(base, "environments") : join(home, "environments");
  return new FileEnvironmentStore({
    definitions: config.environments.definitions,
    configDir: base ?? process.cwd(),
    dir,
    versionsDir: join(home, "environments", "versions"),
  });
}

/** A router wired from the environment: config file, on-disk ledger, every built-in provider. */
export async function createRouter(opts: Partial<RouterOptions> = {}): Promise<SandboxRouter> {
  const { loadConfigFile } = await import("./config.js");
  const { builtinProviders } = await import("../providers/index.js");
  const { reportingLedger } = await import("../report/reporter.js");
  const env = opts.env ?? process.env;
  const home = defaultHome(env);
  const loaded = opts.config === undefined ? await loadConfigFile(env) : undefined;
  const config = parseConfig(opts.config ?? loaded!.config);
  // With `report` configured, every ledger write is also reported to a back end (src/report/).
  // The reporter asks for the router's providers only after this function has returned.
  const ledger = reportingLedger(opts.ledger ?? new FileLedger(join(home, "ledger.json")), {
    config,
    env,
    home,
    providers: () => router.providers(),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const router = new SandboxRouter({
    config,
    ledger,
    env,
    providers: opts.providers ?? builtinProviders(),
    now: opts.now,
    strategies: opts.strategies,
    checkpoints: opts.checkpoints ?? new FileCheckpointStore(join(home, "checkpoints"), opts.now),
    environments: opts.environments ?? environmentStoreFor(config, loaded?.path, home),
    ...(opts.bringUp ? { bringUp: opts.bringUp } : {}),
  });
  return router;
}
