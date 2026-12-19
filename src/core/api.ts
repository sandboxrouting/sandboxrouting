// What a caller can do with a router, wherever it runs: in this process (`createRouter`, the
// SandboxRouter class) or behind REST (`connectRouter`, src/client/). One definition; the CLI and
// anyone who wants code that works with both write against these.

import type { RouteAttempt } from "./errors.js";
import type { ExecOptions, ExecResult, FileInfo, SandboxSpec } from "./types.js";
import type { Plan } from "./policy.js";
import type { CreateOptions, EnvironmentPlanReport, ProviderStatus, SandboxView, StrategyInfo } from "./router.js";
import type { BoxNetwork, EnvironmentSummary, EnvironmentVersion, NetworkPolicy } from "./environments/types.js";
import type { CheckView, EnvironmentCheckReport } from "./environments/checks.js";

/** A sandbox you hold: the same shape whatever provider, and whether the router is local or remote. */
export interface SandboxHandle {
  /** Router id (`sbr_…`). */
  readonly id: string;
  readonly provider: string;
  readonly providerSandboxId: string;
  /** How the router picked the provider. Empty for a sandbox you connected to, or a create that returned an existing one. */
  readonly route: RouteAttempt[];
  /** True when a create returned the sandbox its idempotency key had already made. */
  readonly reused: boolean;
  /**
   * What `connect` found wrong with the box that doesn't stop it working (variables that carry its
   * broker grant which couldn't be rebuilt); a remote router's are the server's. Empty otherwise.
   */
  readonly warnings: string[];
  readonly commands: { run(command: string, opts?: ExecOptions): Promise<ExecResult> };
  readonly files: {
    read(path: string): Promise<string>;
    readBytes(path: string): Promise<Uint8Array>;
    write(path: string, content: string | Uint8Array): Promise<void>;
    list(path?: string): Promise<FileInfo[]>;
  };
  info(): Promise<SandboxView | undefined>;
  getUrl(port: number): Promise<string>;
  setTimeout(timeoutSec: number): Promise<void>;
  pause(): Promise<void>;
  resume(timeoutSec?: number): Promise<void>;
  kill(): Promise<void>;
}

/** Named environments (docs/environments.md), local or remote. Remote: names only, never an inline definition. */
export interface RouterEnvironmentsApi {
  list(): Promise<EnvironmentSummary[]>;
  /** `name` or `name@version`. Undefined when there is no such environment or version. */
  get(ref: string): Promise<EnvironmentVersion | undefined>;
  /** Per provider, how it would honour the environment (merged with `spec`), and the ranked plan. */
  plan(name: string, spec?: SandboxSpec): Promise<EnvironmentPlanReport>;
  /** Compare-and-set save of a stored definition: `baseVersion` is the version it was made from, `null` for a new one. */
  save(name: string, spec: unknown, opts: { baseVersion: string | null }): Promise<EnvironmentVersion>;
  /** False when there was none. */
  delete(name: string, opts?: { baseVersion?: string }): Promise<boolean>;
  /** The draft of `name` a client proposed, waiting for a person; undefined when there is none. */
  draft(name: string): Promise<EnvironmentVersion | undefined>;
  /**
   * Makes the draft `name`'s current version (a person reviewed it). With `draft` (the draft's
   * hash), only while it is still that draft: a conflict error when it was replaced meanwhile.
   */
  promote(name: string, opts?: { draft?: string }): Promise<EnvironmentVersion>;
  /**
   * Makes a box from the environment on each provider (default: every provider it routes to) and
   * probes it from inside (docs/environments.md, "Checking it"); records each provider's result
   * unless `record: false`. Remote: only where the server allows it (`environments.restWrites` on
   * `sbr serve`; the hosted router's own rule), and the boxes are made there.
   */
  check(ref: string, opts?: { providers?: string[]; record?: boolean }): Promise<EnvironmentCheckReport>;
  /** The latest recorded check per provider and facet, newest first. */
  checks(opts?: { provider?: string; environment?: string }): Promise<CheckView[]>;
}

/** The router's operations on sandboxes and routing, local or remote. Jobs are local only for now. */
export interface RouterApi {
  readonly environments: RouterEnvironmentsApi;
  status(opts?: { refreshUsage?: boolean }): Promise<ProviderStatus[]>;
  listStrategies(): Promise<StrategyInfo[]>;
  plan(spec?: SandboxSpec): Promise<Plan>;
  planAll(spec?: SandboxSpec): Promise<Record<string, Plan>>;
  create(spec?: SandboxSpec, opts?: CreateOptions): Promise<SandboxHandle>;
  connect(id: string): Promise<SandboxHandle>;
  get(id: string): Promise<SandboxView | undefined>;
  /** `metadata`: only sandboxes whose metadata has every one of these keys with exactly this value. */
  list(opts?: { all?: boolean; metadata?: Record<string, string> }): Promise<SandboxView[]>;
  kill(id: string): Promise<void>;
  move(id: string, opts?: { workdir?: string; spec?: SandboxSpec }): Promise<SandboxHandle>;
  /**
   * Switches a running box's network to another environment's (`name`, `name@version`) or to a
   * policy of its own, live, where the provider can. Widening needs a person: the local SDK may;
   * a remote router allows it only with environments.restWrites.
   */
  switchNetwork(id: string, target: string | { environment: string } | { network: NetworkPolicy }, opts?: { mayWiden?: boolean }): Promise<{ id: string; provider: string; network: BoxNetwork }>;
}
