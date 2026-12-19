// The router: picks a provider for each new sandbox (with a switchable strategy, free usage
// first by default), fails over when a provider refuses, records every sandbox's lifecycle and
// every provider's infrastructure outcomes in the ledger, and routes later calls on a sandbox
// back to the provider that owns it. Jobs (router.jobs) build on it to move work between boxes.

import { dirname, join, resolve as resolvePath } from "node:path";
import { ISOLATION_STRENGTH, SANDBOX_OS, SECRET_PROTECTION_STRENGTH, type CreatedSandbox, type NativeSecret, type ProviderAdapter, type ProviderContext, type ProviderUsage, type ResolvedSpec, type SandboxSpec } from "./types.js";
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
import { HttpBrokerClient, type BrokerClient, type GrantSecret } from "../broker/client.js";
import { packageVersion } from "../version.js";
import type { AppliedEnvironment, CompiledNetwork, EnvironmentPlan, EnvironmentPlanContext, EnvironmentRecord, EnvironmentSpec, EnvironmentSummary, EnvironmentVersion, RepoSpec } from "./environments/types.js";
import { contentVersion, FileEnvironmentStore, loadEnvironment, type EnvironmentStore } from "./environments/store.js";
import { mergeEnvironment } from "./environments/merge.js";
import { environmentPlan } from "./environments/plan.js";
import { networkSteps, ROUTER_PROXY_UNAVAILABLE, type NetworkSteps } from "./environments/network.js";
import { expandPresets, presetTable, type NetworkPreset } from "./environments/presets.js";
import { checkEnvironment, type CheckOptions, type EnvironmentCheckReport } from "./environments/check.js";
import { networkPolicySchema, formatIssues } from "./environments/schema.js";
import { bringUp, BringUpError, bringUpTimeoutSec, fetchRepoArchive, needsBringUp, type BringUpNetwork, type BringUpTransport } from "./environments/bringup.js";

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
}

/** Per provider, how it would honour an environment (`router.environments.plan`). */
export interface EnvironmentPlanReport {
  name: string;
  version: string;
  hash: string;
  /** Every provider: its facets (with `problem` when a facet rules it out), and why routing skips it, if it does. */
  providers: { provider: string; plan: EnvironmentPlan; skipped?: string }[];
  /** The ranked plan for a request with this environment (and the request's own fields). */
  route: Plan;
}

/** `router.environments`: the definitions this router can use, and how each provider would take one. */
export interface EnvironmentsApi {
  list(): Promise<EnvironmentSummary[]>;
  /** `name`, `name@version`. Undefined when there is no such environment or version. */
  get(ref: string): Promise<EnvironmentVersion | undefined>;
  plan(environment: string | EnvironmentSpec, spec?: SandboxSpec): Promise<EnvironmentPlanReport>;
  /** Creates a box per provider from the environment and probes it from inside (`sbr environment check`). */
  check(environment: string | EnvironmentSpec, opts?: CheckOptions): Promise<EnvironmentCheckReport>;
}

const DAY = 86_400_000;
const until = (t: number | undefined) => (t === undefined ? {} : { until: t });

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

  constructor(opts: RouterOptions = {}) {
    this.config = parseConfig(opts.config ?? {});
    this.ledger = opts.ledger ?? new MemoryLedger();
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.checkpoints = opts.checkpoints ?? new MemoryCheckpointStore(this.now);
    if (opts.maxLive !== undefined) this.maxLive = opts.maxLive;
    if (opts.owner) this.owner = opts.owner;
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
        });
      } else this.brokerProblem = "secrets.broker.url is set, but SBR_BROKER_TOKEN (its admin token) isn't";
    }
    this.environmentStore = opts.environments ?? new FileEnvironmentStore({ definitions: this.config.environments.definitions });
    this.bringUpTransport = { ...opts.bringUp };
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
      check: (environment, opts = {}) => checkEnvironment(this, environment, opts),
    };
  }

  private async planEnvironment(environment: string | EnvironmentSpec, spec: SandboxSpec): Promise<EnvironmentPlanReport> {
    const resolved = await this.resolveRequest({ ...spec, environment });
    const applied = resolved.environment!;
    const route = this.planWith(await this.ledger.read(), resolved);
    const skipped = new Map(route.skipped.map((s) => [s.provider, s.reason]));
    const ctx = this.environmentCaps();
    return {
      name: applied.name,
      version: applied.version,
      hash: applied.hash,
      providers: this.providers().map((a) => {
        const reason = skipped.get(a.info.id);
        return { provider: a.info.id, plan: environmentPlan(resolved, a, ctx), ...(reason === undefined ? {} : { skipped: reason }) };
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
    return mergeEnvironment(await this.lookupEnvironment(ref), spec, { presets: this.networkPresets });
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
   * Whether the router's forward proxy can enforce a network policy (plan 6.4, `router`). It isn't
   * built yet: phase 3 makes this answer `{ available: true }` once the proxy is configured, and
   * nothing else in the network facet changes.
   */
  private routerProxy(): NonNullable<EnvironmentPlanContext["routerProxy"]> {
    return { available: false, reason: ROUTER_PROXY_UNAVAILABLE };
  }

  /** What the environment facets know about this router. */
  environmentCaps(): EnvironmentPlanContext {
    const declared: Record<string, "none" | "egress-to-proxy"> = {};
    for (const [id, p] of Object.entries(this.config.providers)) if (p.network?.declared) declared[id] = p.network.declared;
    return { secretCaps: this.secretCaps(), routerProxy: this.routerProxy(), ...(Object.keys(declared).length ? { declared } : {}) };
  }

  /** The network policies the router hands this adapter, and when (create, after create, after setup). */
  private networkStepsFor(spec: ResolvedSpec, adapter: ProviderAdapter): NetworkSteps {
    return networkSteps(spec.network, adapter, this.environmentCaps(), spec.environment?.setup?.network);
  }

  /** How `adapter` would carry `spec`'s brokered secrets (routing already checked it can). */
  private secretPlan(spec: ResolvedSpec, adapter: ProviderAdapter): SecretPlan | undefined {
    const bindings = spec.secretBindings;
    if (!bindings?.length) return undefined;
    const min = spec.minSecretProtection ?? this.config.secrets.broker.minProtection;
    const override = this.config.providers[adapter.info.id]?.secretProtection;
    const sp = planSecrets(adapter, bindings, {
      ...this.secretCaps(),
      seal: SECRET_PROTECTION_STRENGTH[min] >= SECRET_PROTECTION_STRENGTH.sealed,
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
    const create = this.networkStepsFor(spec, adapter).create;
    if (create) out.compiledNetwork = create;
    return out;
  }

  /**
   * Puts brokered secrets in a provider's spec: each variable holds its placeholder; native ones
   * go to the adapter resolved, gateway ones get a grant on the broker and their base-URL
   * variable pointing at it. Returns whether a grant was made (so a failed create revokes it).
   */
  private async applySecrets(spec: ResolvedSpec, bindings: Binding[], sp: SecretPlan, id: string, values: () => Promise<Map<string, string>>): Promise<boolean> {
    const env = { ...spec.env };
    const native: NativeSecret[] = [];
    const gateway: Binding[] = [];
    for (const b of bindings) {
      env[b.name] = b.placeholder;
      if (sp.delivery[b.name] === "native") {
        const value = (await values()).get(b.name)!;
        native.push({ name: b.name, value, hosts: b.hosts, header: b.header, headerValue: b.format.split("{value}").join(value), placeholder: b.placeholder });
      } else gateway.push(b);
    }
    if (native.length) spec.nativeSecrets = native;
    let granted = false;
    if (gateway.length) {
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
      const { token } = await broker.grant({ id, expiresAt: this.now() + spec.timeoutSec * 1000 + GRANT_SLACK_MS, secrets });
      granted = true;
      for (const b of gateway) env[b.baseUrlEnv!] = `${broker.url}/g/${token}/${b.name}${b.baseUrlPath}`;
      if (sp.level === "sealed") spec.egressAllow = [new URL(broker.url).origin];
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

  private policyInput(data: LedgerData, spec: ResolvedSpec): PolicyInput {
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
      reported: Object.fromEntries([...this.usageCache].map(([k, v]) => [k, v.usage])),
      secretCaps: this.secretCaps(),
      environmentCaps: this.environmentCaps(),
    };
  }

  private planWith(data: LedgerData, spec: ResolvedSpec): Plan {
    return plan({ ...this.policyInput(data, spec), strategy: this.strategyFor(spec) });
  }

  async create(spec: SandboxSpec = {}, opts: CreateOptions = {}): Promise<Sandbox> {
    const key = opts.idempotencyKey;
    if (key !== undefined && !IDEMPOTENCY_KEY_SHAPE.test(key)) {
      throw new SandboxRouterError("invalid", "an idempotency key is 1 to 200 letters, digits, '.', '_', ':' or '-'");
    }
    await this.sweepLocal();
    const resolved = await this.resolveRequest(key === undefined ? spec : { ...spec, metadata: { ...spec.metadata, [IDEMPOTENCY_KEY]: key } });
    const snapshot = await this.ledger.read();
    // Before planning: the sandbox this key made may be what now fills a free tier or `maxLive`.
    if (key !== undefined) {
      const reused = this.reuse(snapshot, key);
      if (reused) return reused;
    }
    const first = this.planWith(snapshot, resolved);
    const attempts: RouteAttempt[] = first.skipped.map((s) => ({ provider: s.provider, outcome: "skipped", detail: s.reason, ...until(s.until) }));
    const keep = this.config.routing.healthSamples;
    // The caller's references and envFrom, resolved once for every candidate. Only the adapter
    // sees the values: the record keeps neither env.
    if (first.ordered.length && (hasSecretRefs(resolved.env) || resolved.envFrom?.length)) {
      resolved.env = await this.secrets.callerEnv(resolved.env, resolved.envFrom);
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

    for (const entry of first.ordered) {
      const adapter = this.adapter(entry.provider);
      const id = newSandboxId();
      const sp = this.secretPlan(resolved, adapter);
      const forProvider = this.resolveFor(resolved, adapter, id, sp);
      const envRecord = resolved.environment ? this.environmentRecord(resolved.environment, environmentPlan(resolved, adapter, this.environmentCaps())) : undefined;
      const net = this.networkStepsFor(resolved, adapter);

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
        const again = eligibility(this.policyInput(data, resolved), entry.provider);
        if (!again.ok) return again;
        const problem = billingProblem(again.candidate, entry.billing);
        // Lost to a parallel request: capacity that may come back at any time.
        if (problem) return { reason: `planned as ${entry.billing}, but ${problem}`, until: this.now() };
        data.sandboxes[id] = {
          id,
          provider: entry.provider,
          state: "creating",
          cpu: forProvider.cpu,
          memoryMiB: forProvider.memoryMiB,
          createdAt: new Date(this.now()).toISOString(),
          metadata: forProvider.metadata,
          billing: entry.billing,
          timeoutSec: forProvider.timeoutSec,
          ...(envRecord ? { environment: envRecord } : {}),
        };
        return true;
      });
      if (reserved instanceof Sandbox) return reserved;
      if (reserved !== true) {
        attempts.push({ provider: entry.provider, outcome: "skipped", detail: reserved.reason, ...until(reserved.until) });
        continue;
      }

      let granted = false;
      if (sp) {
        try {
          granted = await this.applySecrets(forProvider, bindings, sp, id, values);
        } catch (err) {
          // Not this provider's failure: a reference that can't be read, or the broker refusing.
          await this.ledger.update((data) => {
            const rec = data.sandboxes[id];
            if (rec?.state === "creating") data.sandboxes[id] = transition(rec, { type: "createFailed", error: `brokered secrets: ${err instanceof Error ? err.message : String(err)}` }, this.now());
          });
          throw err;
        }
      }

      const started = this.now();
      let made: CreatedSandbox;
      try {
        made = await adapter.create(forProvider, await this.contextFor(adapter));
      } catch (raw) {
        if (granted) await this.broker!.revoke(id).catch(() => undefined);
        const err = classify(raw, entry.provider);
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

      // The box exists, and until this write lands nothing else knows its id. Its failure is the
      // ledger's, not the provider's, so it gets its own handling instead of the catch above.
      let problem: string | undefined;
      try {
        problem = await this.ledger.update((data) => {
          const rec = data.sandboxes[id];
          // The sweep records a create as lost after 10 minutes; this one took longer.
          if (rec?.state !== "creating") return `its record was already ${rec?.state ?? "gone"}`;
          const now = this.now();
          data.sandboxes[id] = transition(
            rec,
            { type: "created", providerSandboxId: made.providerSandboxId, timeoutSec: forProvider.timeoutSec, cpu: made.cpu, memoryMiB: made.memoryMiB },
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
      if (problem === undefined) {
        let environment = envRecord;
        // A lock set after create, or a setup network narrowed after setup: through setNetwork.
        const lock = this.networkLock(adapter, made.providerSandboxId, net);
        if (needsBringUp(resolved.environment)) {
          // Never hand over a half-set-up box: it is brought up here, or killed.
          const handle = new Sandbox(this, id, entry.provider, made.providerSandboxId, attempts);
          const up = await this.bringUpBox(handle, adapter, resolved.environment, archive, granted, lock);
          if ("failed" in up) {
            attempts.push({ provider: entry.provider, outcome: "failed", kind: "transient", detail: up.failed.slice(0, 300), until: this.now() });
            continue;
          }
          environment = up.environment;
        } else if (lock) {
          // Nothing else to bring up: the lock alone, before the box is handed over.
          const failed = await this.lockOnly(adapter, id, made.providerSandboxId, lock, granted);
          if (failed) {
            attempts.push({ provider: entry.provider, outcome: "failed", kind: "transient", detail: failed.slice(0, 300), until: this.now() });
            continue;
          }
        }
        attempts.push({ provider: entry.provider, outcome: "created", detail: entry.lane, lane: entry.lane, billing: entry.billing });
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

  /** The setNetwork calls bring-up makes for these steps, or undefined when there are none. */
  private networkLock(adapter: ProviderAdapter, providerSandboxId: string, steps: NetworkSteps): BringUpNetwork | undefined {
    if (!steps.afterCreate && !steps.afterSetup) return undefined;
    const apply = (n: CompiledNetwork, when: string) => async () => {
      if (!adapter.setNetwork) throw new BringUpError("infrastructure", `${adapter.info.id} can't set egress ${when}`);
      try {
        await adapter.setNetwork(providerSandboxId, n, await this.contextFor(adapter));
      } catch (err) {
        throw new BringUpError("infrastructure", `setting the network policy ${when} failed: ${err instanceof Error ? err.message : String(err)}`, undefined, {}, { cause: err });
      }
    };
    return {
      ...(steps.afterCreate ? { afterCreate: apply(steps.afterCreate, "after create") } : {}),
      ...(steps.afterSetup ? { afterSetup: apply(steps.afterSetup, "after setup") } : {}),
    };
  }

  /** Applies a network lock to a box with nothing else to bring up. Answers why it failed (the box is then killed), or undefined. */
  private async lockOnly(adapter: ProviderAdapter, id: string, providerSandboxId: string, lock: BringUpNetwork, granted: boolean): Promise<string | undefined> {
    try {
      await lock.afterCreate?.();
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
  private environmentRecord(applied: AppliedEnvironment, plan: EnvironmentPlan): EnvironmentRecord {
    return {
      name: applied.name,
      version: applied.version,
      hash: applied.hash,
      start: plan.start.via,
      network: { mode: plan.network.mode, enforcement: plan.network.enforcement },
      ...(needsBringUp(applied) ? { bringUp: { state: "pending" as const, timeoutSec: bringUpTimeoutSec(applied) } } : {}),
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
    network?: BringUpNetwork,
  ): Promise<{ environment: EnvironmentRecord } | { failed: string }> {
    const id = sbx.id;
    const provider = adapter.info.id;
    let err: BringUpError;
    try {
      const out = await bringUp({ sbx, id, info: adapter.info, applied, archive, mask: (t) => this.secrets.mask(t), transport: this.bringUpTransport, ...(network ? { network } : {}) });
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
      return new Sandbox(this, id, rec.provider, rec.providerSandboxId, [], false, rec.environment);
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
  async reserveResume(id: string, timeoutSec: number): Promise<void> {
    await this.ledger.update((data) => {
      const rec = data.sandboxes[id];
      if (rec?.state !== "paused") throw new SandboxRouterError("invalid", `${id} isn't paused`);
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
   * the alive ones the ledger has already closed.
   */
  async sweep(opts: { remote?: boolean } = {}): Promise<{ stopped: number; failed: number; reaped: number }> {
    const result = await this.sweepLocal();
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
