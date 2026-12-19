// Environments: a named, versioned description of the box a piece of work needs (what it starts
// from, what it may reach, which variables and secrets it gets, which repositories and files are in
// it, and a setup script run before anyone uses it). See docs/environments.md and
// docs/environments-plan.md. Types only; the schema is in schema.ts, the merge in merge.ts.

import type { Capability, EnvSource, Isolation, SandboxOS, SecretBindingSpec, SecretProtection } from "../types.js";
import type { NetworkEntry } from "./entries.js";
import type { NetworkPreset } from "./presets.js";

/** Fields of an environment a request may not override (merge.ts). Security fields are always locked: a request can only tighten them. */
export type LockableField = "image" | "template" | "cpu" | "memoryMiB" | "env" | "providers" | "strategy" | "region";
export const LOCKABLE_FIELDS: readonly LockableField[] = ["image", "template", "cpu", "memoryMiB", "env", "providers", "strategy", "region"];

export interface EnvironmentSpec {
  /** `[a-z0-9][a-z0-9-]{0,63}`, unique per scope. */
  name: string;
  description?: string;

  // ---- what the box starts from -------------------------------------------------------------
  /** OCI image. Only `customImage` providers can start from it directly (but see `template`). */
  image?: string;
  /** Provider-native template/snapshot/blueprint per provider id, as `SandboxSpec.template`. */
  template?: Record<string, string>;
  os?: SandboxOS;

  // ---- size and life ------------------------------------------------------------------------
  cpu?: number;
  memoryMiB?: number;
  /** Default lifetime for boxes made from it. */
  timeoutSec?: number;
  /** A request may not ask for longer than this. */
  maxTimeoutSec?: number;
  execTimeoutSec?: number;

  // ---- what the box gets --------------------------------------------------------------------
  /** Plain variables and `op://` references (resolved at create, injected as today). */
  env?: Record<string, string>;
  envFrom?: EnvSource[];
  /** Brokered secrets, exactly `SandboxSpec.secrets`. References only in stored definitions: a `value` is refused. */
  secrets?: Record<string, SecretBindingSpec>;
  minSecretProtection?: SecretProtection;

  // ---- what the box may reach ---------------------------------------------------------------
  network?: NetworkPolicy;

  // ---- what is in the box before it is handed over ------------------------------------------
  repos?: RepoSpec[];
  /** Box path (relative: under $HOME) → the file to put there. */
  files?: Record<string, FileSpec>;
  setup?: SetupSpec;

  // ---- where it may run ---------------------------------------------------------------------
  minIsolation?: Isolation;
  needs?: Capability[];
  providers?: string[];
  exclude?: string[];
  prefer?: string[];
  avoid?: string[];
  region?: string;
  strategy?: string;

  /** Labels every box from it gets (the caller's own keys, not `sandboxrouting.*`). */
  metadata?: Record<string, string>;
  /** Fields a request may not override. Security fields are always locked. */
  locked?: LockableField[];
}

export interface SetupSpec {
  /** Shell script, run with `bash -euo pipefail` (else `sh -eu`) as the box's default user, or root. */
  script?: string;
  /** Run as root where the provider allows (root already, or `sudo -n`). Default true. */
  asRoot?: boolean;
  /** Where it runs. Relative paths are under $HOME. Default: the first repository's path, else $HOME. */
  cwd?: string;
  /** Default 900. Longer than a provider's `maxExecSec` is fine: it runs detached. */
  timeoutSec?: number;
  /** A command that exits 0 once the box is ready (a service is up). Polled after the script. */
  ready?: { command: string; timeoutSec?: number; intervalSec?: number };
  /** Network for setup only, when wider than the runtime policy (installs). */
  network?: NetworkPolicy;
  /** May the result be prepared once and reused (docs/environments.md, "Preparation")? Default true. */
  cacheable?: boolean;
}

export interface RepoSpec {
  /** https URL of a git repository (GitHub, GitLab, Bitbucket, any https git). */
  url: string;
  /** Branch, tag or full commit. Default the remote's default branch. */
  ref?: string;
  /** Directory in the box, relative to $HOME. Default the repository's name. */
  path?: string;
  /** Default 1. 0 for full history. Only for `via: "git"`. */
  depth?: number;
  /**
   * For a private repository: the name of a binding in the environment's `secrets`. With `archive`
   * the router reads it and fetches the archive itself, so the token never enters the box.
   */
  auth?: { secret: string };
  /** `archive` (default for GitHub, the router fetches and pushes it), or `git` (cloned in the box; the default elsewhere). */
  via?: "archive" | "git";
  /** Include in prepared artifacts. Default: only when `ref` is a full commit id. */
  bake?: boolean;
}

/**
 * A file put in the box before setup: inline text (or base64), or a path on the router's machine
 * (definitions on disk and the SDK only; read when the definition is loaded, so its content is part
 * of the version).
 */
export type FileSpec = { content: string; encoding?: "utf8" | "base64"; mode?: number } | { path: string; mode?: number };

export type NetworkMode = "none" | "limited" | "open";
/** none < limited < open: a request may only move left. */
export const NETWORK_MODE_WIDTH: Record<NetworkMode, number> = { none: 0, limited: 1, open: 2 };

export type NetworkEnforcement = "provider" | "router" | "advisory";
/** advisory < router < provider. */
export const NETWORK_ENFORCEMENT_STRENGTH: Record<NetworkEnforcement, number> = { advisory: 0, router: 1, provider: 2 };

export interface NetworkPolicy {
  /** none: no outbound at all. limited: only `allow` (plus presets). open: anything. Default open. */
  mode: NetworkMode;
  /**
   * Destinations: `example.com` (exactly that host), `*.example.com` (any subdomain at any depth,
   * not the apex), `example.com:8443` (one port; a bare host means 443 and 80), `203.0.113.7`,
   * `203.0.113.0/24`, `[2001:db8::1]`, `2001:db8::/32`. No `*` alone, no schemes, no paths.
   */
  allow?: string[];
  /** Named lists (network presets, e.g. "package-managers"). */
  presets?: string[];
  /** Destinations to refuse even in open mode (169.254.169.254 is always refused). */
  deny?: string[];
  /** Weakest enforcement acceptable for `limited`. Default `router`: never advisory. */
  minEnforcement?: NetworkEnforcement;
  /** Allow DNS to any resolver (default true for limited: names must resolve). */
  dns?: boolean;
}

/**
 * One destination of a compiled policy: a parsed entry plus its canonical text (`example.com`,
 * `*.example.com`, `example.com:8443`, `203.0.113.7`, `10.0.0.0/8`, `2001:db8::1`, `[2001:db8::1]:443`, `2001:db8::/32`).
 */
export type CompiledEntry = NetworkEntry & { text: string; /** A cloud metadata endpoint the router always refuses, not one the policy named. */ implicit?: true };

/**
 * A network policy as adapters get it (`ResolvedSpec.compiledNetwork`): presets expanded, entries
 * parsed, sorted and de-duplicated (an entry another entry covers is dropped). compile.ts.
 */
export interface CompiledNetwork {
  /** `limited` with nothing allowed compiles to `none`. */
  mode: NetworkMode;
  /** What `limited` allows. Empty otherwise. */
  allow: CompiledEntry[];
  /** What to refuse: the policy's own deny list, then the metadata endpoints (`implicit`). */
  deny: CompiledEntry[];
  /** Whether the box may use DNS (default true for `limited`, false for `none`). */
  dns: boolean;
}

/** One saved, immutable version of an environment. */
export interface EnvironmentVersion {
  name: string;
  /** Locally the content hash; on the hosted router a counter ("7"). */
  version: string;
  /** sha256 of the canonical JSON of `spec`, first 12 hex characters. */
  hash: string;
  /** The definition as stored: files and scripts read in, secrets as references. */
  spec: EnvironmentSpec;
}

export interface EnvironmentSummary {
  name: string;
  version: string;
  hash: string;
  description?: string;
}

export type StartVia = "prepared" | "template" | "image" | "default";

/** How the network facet would be honoured on one provider. */
export interface NetworkPlan {
  mode: NetworkMode;
  /** `none`: nothing enforces it (fine for `open`). */
  enforcement: NetworkEnforcement | "none";
  via?: string;
}

/** Whether and how one provider can honour a merged spec's environment, facet by facet. Computed on read. */
export interface EnvironmentPlan {
  start: { via: StartVia; ref?: string };
  network: NetworkPlan;
  setup: { via: "prepared" | "on-create" | "none"; detached: boolean };
  repos: { via: "archive" | "git" | "none" };
  env: { via: "create" | "per-exec" };
  /** First facet that rules the provider out, as a skip reason. */
  problem?: string;
}

/**
 * The environment a request named, after the merge: what the router still has to do with it after
 * the provider made the box (bring-up). Router-internal: `ResolvedSpec.environment`; adapters never get it.
 */
export interface AppliedEnvironment {
  name: string;
  version: string;
  hash: string;
  /** `name@version`, as the box's metadata and the REST sandbox object show it. */
  ref: string;
  repos?: RepoSpec[];
  files?: Record<string, FileSpec>;
  setup?: SetupSpec;
  /** The environment's own brokered secrets (a repository's `auth` names one). */
  secrets?: Record<string, SecretBindingSpec>;
  /** The environment's `maxTimeoutSec`: no box made from it lives longer per request, `setTimeout` or `resume`. */
  maxTimeoutSec?: number;
}

/** What a box made from an environment records (SandboxRecord.environment), set at reservation. */
export interface EnvironmentRecord {
  name: string;
  version: string;
  hash: string;
  start: StartVia;
  /** The prepared or image build the box started from (its key in the builds ledger), when it started from one. */
  build?: string;
  /** The box's network now: what it was made with, until a switch (`router.switchNetwork`) replaces it. */
  network: BoxNetwork;
  /** Absent when the environment has nothing to bring up (no repos, files or setup). */
  bringUp?: BringUpRecord;
  /** The environment's `maxTimeoutSec`, which `setTimeout` and `resume` are held to (`reserveDeadline`, `reserveResume`). */
  maxTimeoutSec?: number;
}

/** A box's network as its record keeps it (one home: set at reservation, replaced only by the `networkSwitched` event). */
export interface BoxNetwork {
  mode: NetworkMode;
  enforcement: NetworkPlan["enforcement"];
  /** The policy in force, presets expanded. Absent for `open` with nothing denied (and on records from before it was kept). */
  policy?: NetworkPolicy;
  /** After a switch: the environment (`name@version`) whose network it took, absent when the switch gave a policy of its own. */
  from?: string;
  /** After a switch: when, and whether it widened the box (a person's switch; an agent can only narrow). */
  switchedAt?: string;
  widened?: boolean;
}

export interface BringUpRecord {
  state: "pending" | "done" | "failed";
  /** How long bring-up may take after the box is created; the sweep gives up on it after this plus a margin. */
  timeoutSec: number;
  setupMs?: number;
  readyMs?: number;
  /** The setup log's last 4 KiB, masked like command output. */
  logTail?: string;
  /** How setup ran: as root already, through `sudo -n`, or as the default user (neither was possible). */
  asRoot?: "root" | "sudo" | "user";
  error?: string;
}

/** What the routing facets may know about the router. */
export interface EnvironmentPlanContext {
  secretCaps?: { broker: boolean; nativeAllowed: boolean; noBroker?: string };
  /** The ready prepared build on this provider, if there is one (builds.ts `preparedBuild`): its ref. */
  prepared?: string;
  /** Or the image tier's image the box would start from (its setup baked in), for a provider without a prepared build. */
  image?: string;
  /**
   * Whether the router's forward proxy can enforce a policy for a box whose egress is locked to it
   * (plan 6.4, `router`; also what `advisory` needs), and where boxes reach it. Unset: not
   * available, with `ROUTER_PROXY_UNAVAILABLE` as the reason. Without `endpoint`, any provider
   * whose allowlist takes a host or an address counts as able to lock to it.
   */
  routerProxy?: { available: true; endpoint?: ProxyEndpoint } | { available: false; reason: string };
  /** Config `providers.<id>.network.declared`, by provider id: an operator's statement about egress the provider can't set per box. */
  declared?: Record<string, DeclaredNetwork>;
  /** The router's network presets (`SandboxRouter.networkPresets`), for comparing policies that name them. Default the built-in table. */
  presets?: Record<string, NetworkPreset>;
  /**
   * By provider id: enforcements its latest network check failed for, still in force (checks.ts
   * `networkCheckFailures`, from the ledger on read). The facet doesn't use a provider for them.
   */
  networkChecks?: Record<string, { enforcement: "provider" | "router"; at: string; row: string }[]>;
  /**
   * Providers whose latest `secrets` check (brokered placeholders) failed, still within
   * `environments.checks.maxAgeDays`: when, and the first failing row. Their gateway delivery counts
   * as `injected` until a later check passes (`secretCheckFailure`, from the ledger on read).
   */
  secretChecks?: Record<string, { at: string; row: string }>;
}

/** Where boxes reach the router's forward proxy: what a lock to it allows. */
export interface ProxyEndpoint {
  /** A name or an address. */
  host: string;
  port: number;
  /** Its static addresses, for allowlists that take only IPs or CIDRs (`secrets.broker.proxyAddresses`). */
  addresses?: string[];
}

/**
 * What an operator declares about a provider's egress, set outside the router (a template, an
 * account or VPC policy): `none` (no egress at all), or `egress-to-proxy` (locked to the router's
 * proxy, usable once phase 3 builds it). `sbr environment check` verifies it.
 */
export type DeclaredNetwork = "none" | "egress-to-proxy";
