// What back's read API answers: the dashboard imports these types (`@sandboxrouting/back/api`)
// and renders them as they are. Every derived value (effective state, spend, free usage left,
// health, the circuit breaker) is computed by back with the database's clock; the dashboard
// computes none of them.

import type { CatalogEntry, CatalogField } from "../../src/hosted/catalog-types.js";
import type { Availability, EffectiveJobState, EffectiveState, FreeStatus, ProviderHealth, QuotaState } from "./router.js";

/** ingest: a router sends events. admin: the dashboard and key management. router: calls the hosted router. */
export type KeyScope = "ingest" | "admin" | "router";

export type { CatalogEntry, CatalogField };
export type { Availability, EffectiveJobState, EffectiveState, FreeStatus, ProviderHealth, QuotaState };

/** Every answer carries the database time it was computed at (ISO). */
export interface Timed {
  now: string;
}

export interface Me extends Timed {
  account: { id: string; name: string };
  /** The key or session used (a session is always admin). */
  key: { id: string; scope: KeyScope };
  via: "key" | "session";
  /** Who is signed in, for a session. */
  user?: { id: string; login: string };
}

/** GET /v1/auth/config: how the dashboard signs people in. */
export interface AuthConfig {
  github: { clientId: string } | null;
}

/** POST /v1/sessions/github: a new session, its token shown once. */
export interface SignedIn {
  token: string;
  account: { id: string; name: string };
  user: { id: string; login: string };
  /** This sign-in made the account (a first sign-in). */
  created: boolean;
}

export interface InstallView {
  id: string;
  firstSeenAt: string;
  lastSeenAt: string;
  routerVersion: string | null;
}

/** Usage on one UTC day for one provider of one install. */
export interface UsagePoint {
  day: string; // YYYY-MM-DD
  install: string;
  provider: string;
  /** Sandboxes that ran at some point that day. */
  sandboxes: number;
  sandboxHours: number;
  /** Memory held while running: memoryMiB / 1024 × hours. */
  gibHours: number;
  /** USD at the install's prices for the provider; null when back has no prices for it yet. */
  usd: number | null;
}

export interface UsageView extends Timed {
  days: number;
  from: string; // YYYY-MM-DD, first day
  installs: InstallView[];
  points: UsagePoint[];
  totals: { sandboxes: number; live: number; sandboxHours: number; gibHours: number; usd: number; usdUnknown: boolean };
  /** Days served from the sweep's rollups (the rest were computed live). For diagnostics. */
  rolledUpDays: number;
}

export interface MarkView {
  install: string;
  provider: string;
  kind: "quota" | "rate_limit" | "auth";
  at: string;
  until: string;
  refusals: number | null;
  /** Derived now: in force until `until`; a quota mark past it is half-open until a free create works. */
  standing: "in-force" | "half-open" | "lapsed";
}

export interface ProviderView {
  install: string;
  provider: string;
  name: string;
  selfHosted: boolean;
  enabled: boolean;
  configured: boolean;
  free: FreeStatus;
  monthUsd: number;
  paidMonthUsd: number;
  live: number;
  concurrency: number | null;
  availability: Availability;
  quota: QuotaState;
  health: ProviderHealth;
  marks: MarkView[];
  observedAt: string;
}

export interface ProvidersView extends Timed {
  installs: InstallView[];
  providers: ProviderView[];
}

export interface SandboxView {
  id: string;
  install: string;
  provider: string;
  state: EffectiveState;
  cpu: number;
  memoryMiB: number;
  billing: "free" | "self-hosted" | "paid" | null;
  createdAt: string;
  expiresAt: string | null;
  endedAt: string | null;
  reason: "killed" | "expired" | "gone" | null;
  sandboxHours: number;
  gibHours: number;
  costUsd: number | null;
  metadata: Record<string, string>;
  /** The environment it was made from (`name@version`, its `sandboxrouting.environment` metadata), if any. */
  environment: string | null;
  observedAt: string;
}

export interface SandboxesView extends Timed {
  view: "live" | "recent";
  sandboxes: SandboxView[];
}

export interface JobMove {
  at: string;
  fromProvider: string;
  fromSandbox: string;
  toProvider: string | null;
  toSandbox: string | null;
  reason: string;
}

export interface JobView {
  id: string;
  install: string;
  state: EffectiveJobState;
  cursor: number;
  steps: number;
  migrations: number;
  provider: string | null;
  sandboxId: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  leaseUntil: string | null;
  reason: string | null;
  placements: { sandboxId: string; provider: string; lane: string | null; billing: string | null; placedAt: string; endedAt: string | null; endReason: string | null }[];
  moves: JobMove[];
  /** The environment its current (or last) box was made from (`name@version`), if any and reported. */
  environment: string | null;
}

export interface JobsView extends Timed {
  jobs: JobView[];
}

export interface RefusalView {
  install: string;
  provider: string;
  kind: "quota" | "rate_limit" | "auth";
  at: string;
  until: string;
  refusals: number | null;
}

export interface FailedCreateDay {
  day: string;
  provider: string;
  /** Creates that failed on this provider; the router then tried the next one. */
  count: number;
}

export interface RefusalsView extends Timed {
  days: number;
  inForce: MarkView[];
  refusals: RefusalView[];
  failedCreates: FailedCreateDay[];
  /** Health failures (transient errors, boxes lost early) per day and provider. */
  infraFailures: FailedCreateDay[];
}

/**
 * `environments`: the environment names (globs such as `python-*`; `*` is every one) a router key
 * may read and create sandboxes from. Other scopes don't use it.
 */
export type KeyView =
  | { id: string; name: string; scope: KeyScope; prefix: string; environments: string[]; state: "active"; createdAt: string; lastUsedAt: string | null }
  | { id: string; name: string; scope: KeyScope; prefix: string; environments: string[]; state: "revoked"; createdAt: string; revokedAt: string; lastUsedAt: string | null };

export interface KeysView extends Timed {
  keys: KeyView[];
}

export interface CreatedKey {
  key: KeyView;
  /** Shown once; back keeps only its hash. */
  token: string;
}

/** Errors are `{ error: { code, message } }`, with the HTTP status saying the class. */
export interface ApiError {
  error: { code: string; message: string; key?: KeyView; connection?: ConnectionView; config?: RouterConfigView; environment?: EnvironmentView };
}

/** A provider's saved credentials as a list may show them: never a secret, only its hints. */
export type ConnectionView =
  | { state: "none"; version: 0 }
  | { state: "active"; version: number; hints: Record<string, string>; updatedAt: string }
  | { state: "removed"; version: number; updatedAt: string };

/** GET /v1/credentials: every provider the hosted router runs, and what this account saved for each. */
export interface CredentialsView extends Timed {
  /** Saving keys is set up on this server (SBR_KMS_KEY or SBR_SECRETS_KEY). */
  enabled: boolean;
  providers: (CatalogEntry & { connection: ConnectionView })[];
  /**
   * The account's 1Password connection: a service-account token the hosted router reads secret
   * references (op://…) with, in provider keys and sandbox env. PUT/DELETE /v1/onepassword.
   */
  onepassword: CatalogEntry & { connection: ConnectionView };
}

/** PUT/DELETE /v1/credentials/:provider: the row as it is now (on 409 too, so the caller can show it). */
export interface ConnectionResult {
  provider: string;
  connection: ConnectionView;
}

/** GET /v1/config: the account's routing config for the hosted router, as saved (version 0: never). */
export interface RouterConfigView extends Timed {
  config: Record<string, unknown>;
  version: number;
  updatedAt?: string;
  /** The routing strategies a config may name (routing.strategy). */
  strategies: { name: string; description: string }[];
}

// ------------------------------------------------------------------ environments (/v1/environments)
// Named, versioned definitions of the box a piece of work needs (docs/environments.md). Versions
// are counted per name (1, 2, 3…) and carry the router's content hash; a reference is `name`,
// `name@7` or `name@<hash12>`. 'member' scope: one signed-in person's own.

export type EnvironmentScope = "account" | "member";

/** One environment's current version, as a list shows it. */
export interface EnvironmentListItem {
  name: string;
  scope: EnvironmentScope;
  version: number;
  hash: string;
  description?: string;
  updatedAt: string;
  /** Who last changed it: a person's login or "key <name>", else the raw "session:<id>"/"key:<id>". */
  updatedBy: string;
  /** Drafts waiting for a person to promote them (0 for callers who may not see drafts). */
  drafts: number;
}

/** GET /v1/environments. `mayEdit`: this caller may save, delete and promote (admin keys and sign-ins). */
export interface EnvironmentsView extends Timed {
  environments: EnvironmentListItem[];
  mayEdit: boolean;
}

/** GET /v1/environments/:name[?version=]: one version, its definition as stored (references only, never a value). */
export interface EnvironmentView extends Timed {
  name: string;
  scope: EnvironmentScope;
  version: number;
  hash: string;
  status: "draft" | "published";
  /** The version a create with just the name uses. Saves are compare-and-set on it (`baseVersion`). */
  currentVersion: number;
  spec: Record<string, unknown>;
  note: string | null;
  createdAt: string;
  createdBy: string;
}

export interface EnvironmentVersionItem {
  version: number;
  hash: string;
  status: "draft" | "published";
  current: boolean;
  note: string | null;
  createdAt: string;
  createdBy: string;
}

/** GET /v1/environments/:name/versions, newest first. */
export interface EnvironmentVersionsView extends Timed {
  name: string;
  currentVersion: number;
  versions: EnvironmentVersionItem[];
}

export interface EnvironmentChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface EnvironmentEventView {
  id: number;
  at: string;
  actor: string;
  action: "create" | "update" | "draft" | "promote" | "delete";
  version: number | null;
  changes: EnvironmentChange[];
  /** What this change allowed that wasn't allowed before. */
  widens: string[];
}

/** GET /v1/environments/:name/events, newest first. */
export interface EnvironmentEventsView extends Timed {
  name: string;
  events: EnvironmentEventView[];
}

/**
 * PUT /v1/environments/:name (201, or 200 when nothing changed) and POST …/promote: the version as
 * it now stands, and what it allows that the previous current version didn't.
 */
export interface EnvironmentSaved {
  environment: EnvironmentView;
  outcome: "saved" | "unchanged" | "promoted";
  widens: string[];
}

/**
 * POST /v1/environments/:name/plan: per provider, how each facet of the environment would be
 * honoured, the first that rules it out (`plan.problem`), and why routing skips it (`skipped`), as
 * `router.environments.plan` answers on the account's own router. `route` is the ranked plan.
 */
export interface EnvironmentPlanView {
  name: string;
  version: string;
  hash: string;
  providers: {
    provider: string;
    plan: {
      start: { via: "prepared" | "template" | "image" | "default"; ref?: string };
      network: { mode: "none" | "limited" | "open"; enforcement: "provider" | "router" | "advisory" | "none"; via?: string };
      setup: { via: "prepared" | "on-create" | "none"; detached: boolean };
      repos: { via: "archive" | "git" | "none" };
      env: { via: "create" | "per-exec" };
      problem?: string;
    };
    skipped?: string;
    /**
     * The provider's latest recorded `sbr environment check` (any environment): when, its network
     * result, and, while a failed network check downgrades it in routing, why.
     */
    lastCheck?: { checkedAt: string; environment: string; network?: "pass" | "fail" | "skip"; downgraded?: string };
  }[];
  route: unknown;
}

/**
 * One prepared build of an environment on one provider (the router's build record, its status
 * worked out now). `status` is what to show: `stale` (a ready build the provider expired or the
 * adapter's prepare version moved past) and `retrying` (failed, attempts left) are derived.
 */
export interface EnvironmentBuildView {
  provider: string;
  /** The build's cache key (12 hex). */
  hash: string;
  /** The environment version it was queued for. */
  version: string;
  state: "queued" | "building" | "ready" | "failed" | "retired";
  status: "queued" | "building" | "ready" | "stale" | "retrying" | "failed" | "retired";
  /** A create on its provider would start from it now. */
  usable: boolean;
  /** It is the build the current version uses on its provider. */
  current: boolean;
  /** Why it is stale, failed for good or retrying. */
  why: string | null;
  bytes: number | null;
  attempts: number;
  lastError: string | null;
  buildMs: number | null;
  createdAt: string;
  updatedAt: string;
  readyAt: string | null;
  usedAt: string | null;
  expiresAt: string | null;
}

/** GET /v1/environments/:name/builds: its prepared builds, by provider, newest first. */
export interface EnvironmentBuildsView extends Timed {
  name: string;
  builds: EnvironmentBuildView[];
}

/**
 * POST /v1/environments/:name/prepare (admin): the builds it queued (or found ready), and the
 * providers it couldn't use, with why. The hosted sweep runs queued builds.
 */
export interface EnvironmentPrepareView extends Timed {
  name: string;
  version: string;
  builds: EnvironmentBuildView[];
  skipped: { provider: string; reason: string }[];
}

/** DELETE /v1/environments/:name: its versions stay, for boxes and jobs made from them. */
export interface EnvironmentDeleted {
  name: string;
  deleted: true;
  /** The version that was current. */
  version: number;
}

// ------------------------------------------------------------------ operator (GET /v1/operator/stats)
// Every account at once, for whoever runs this back (SBR_OPERATOR_TOKEN). Usage comes from the
// same function as each account's own /v1/usage, so the two always agree.

/** Who an account belongs to and what it has done. */
export interface OperatorAccount {
  id: string;
  name: string;
  status: "active" | "disabled";
  createdAt: string;
  /** The GitHub user who owns it; null for an account made with an admin key (self-hosting). */
  github: { id: number; login: string } | null;
  /** The newest of: a dashboard sign-in or request, an API key used, a router reporting, a sandbox made. */
  lastSeenAt: string | null;
  lastSandboxAt: string | null;
  /** Providers it has keys saved for now. */
  providers: string[];
  /** It saved provider keys at some point, even if it removed them since. */
  everConnected: boolean;
  /** All time. */
  sandboxes: number;
  /** In the window. */
  sandboxHours: number;
  usd: number;
  usdUnknown: boolean;
  /** Whether it sends from the hosted router, from its own routers, or both. */
  via: { hosted: boolean; reported: boolean };
}

export interface OperatorDay {
  day: string;
  signups: number;
  /** Accounts that made a sandbox that day. */
  active: number;
  sandboxes: number;
  sandboxHours: number;
  usd: number;
}

export interface OperatorProviderUsage {
  provider: string;
  sandboxes: number;
  sandboxHours: number;
  usd: number;
  accounts: number;
}

export interface OperatorProviderReliability {
  provider: string;
  creates: number;
  failedCreates: number;
  /** Median and 95th percentile time to a running sandbox, ms; null with no successful creates. */
  p50Ms: number | null;
  p95Ms: number | null;
  lost: number;
  refusals: { quota: number; rate_limit: number; auth: number };
}

export interface OperatorStats extends Timed {
  days: number;
  from: string;
  totals: {
    accounts: number;
    githubUsers: number;
    /** Accounts that made a sandbox in the last 7 and 30 days. */
    active7: number;
    active30: number;
    signupsInWindow: number;
    sandboxesInWindow: number;
    liveSandboxes: number;
    sandboxHours: number;
    usd: number;
  };
  /**
   * Nested steps: signed up; connected providers (saved keys for the hosted router, or a router of
   * its own reporting); made a sandbox; made one a week or more after signing up.
   */
  funnel: { signedUp: number; connected: number; firstSandbox: number; retained: number };
  daily: OperatorDay[];
  providers: OperatorProviderUsage[];
  /** Sandboxes made in the window by how they were billed. */
  billing: { free: number; paid: number; selfHosted: number; unknown: number };
  /** Sandbox-hours in the window from the hosted router and from people's own routers. */
  source: { hostedHours: number; reportedHours: number };
  reliability: OperatorProviderReliability[];
  jobs: { created: number; moves: number; byState: Record<string, number> };
  accounts: OperatorAccount[];
}
