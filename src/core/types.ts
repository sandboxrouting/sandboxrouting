// The common contract every provider adapter implements, and the shapes the router,
// SDK, REST API, CLI and MCP server all share. One definition; nothing else redefines these.

import type { Binding } from "./secrets/bindings.js";
import type { AppliedEnvironment, CompiledNetwork, EnvironmentSpec, NetworkPolicy } from "./environments/types.js";

/** What the caller asks for. Everything is optional; adapters map it to their own API. */
export interface SandboxSpec {
  /**
   * An OCI image reference such as `python:3.12-slim`. Only providers with the
   * `customImage` capability are eligible when this is set.
   */
  image?: string;
  /** Provider-native template/snapshot/blueprint per provider id, e.g. `{ e2b: "my-tpl" }`. */
  template?: Record<string, string>;
  /** Requested vCPUs. Providers that cannot size round to their nearest size. */
  cpu?: number;
  /** Requested memory in MiB. */
  memoryMiB?: number;
  /** Lifetime in seconds before the provider stops it. Default 300. */
  timeoutSec?: number;
  /**
   * The sandbox's environment. A value may be a secret reference (`op://vault/item/field`): the
   * router resolves it just before the provider call, and only the provider sees the value.
   */
  env?: Record<string, string>;
  /** Whole sets of variables to start from, e.g. a 1Password Environment. `env` overrides them. */
  envFrom?: EnvSource[];
  /**
   * Brokered secrets, by variable name: the sandbox gets a placeholder, and the provider (or the
   * router's broker) puts the real value into requests to the bound hosts only. Opt-in, per key:
   * a key here is brokered, a key in `env` is injected as before. See docs/brokered-secrets.md.
   */
  secrets?: Record<string, SecretBindingSpec>;
  /**
   * Weakest protection acceptable for `secrets` (default config `secrets.broker.minProtection`,
   * else `brokered`). Providers that can't give it are skipped.
   */
  minSecretProtection?: SecretProtection;
  /** Free-form labels. The router adds `sandboxrouting.id`. */
  metadata?: Record<string, string>;
  /** Capabilities the sandbox must have; providers lacking one are skipped. */
  needs?: Capability[];
  /** Restrict routing to these provider ids (in this order of preference). */
  providers?: string[];
  /** Never route to these provider ids. */
  exclude?: string[];
  /** Region hint, passed through when the provider supports it. */
  region?: string;
  /** Routing strategy for this request (default: config `routing.strategy`). See docs/routing.md. */
  strategy?: string;
  /** Soft: rank these providers last within their lane (e.g. ones that just failed this job). */
  avoid?: string[];
  /** Soft: rank these first within their lane (e.g. the provider whose template is warm). */
  prefer?: string[];
  /** Weakest isolation acceptable. Providers with weaker or unknown isolation are skipped. */
  minIsolation?: Isolation;
  /**
   * Longest single command you will run, in seconds. Providers that cut commands off sooner
   * (`info.maxExecSec`, e.g. exe.dev's 30 s) are skipped.
   */
  execTimeoutSec?: number;
  /**
   * Operating system the sandbox must run. Default `linux`: only providers whose `info.os`
   * matches are eligible, so a request that doesn't ask for macOS never lands on a Mac.
   */
  os?: SandboxOS;
  /**
   * A named environment (`name`, `name@version`): its fields are the defaults, and this request's
   * own fields merge over them by the rules in docs/environments.md. `""` opts out of the config's
   * default environment. An inline definition (an object) is accepted from the SDK only, never from
   * REST or MCP (`checkCallerSpec`).
   */
  environment?: string | EnvironmentSpec;
  /**
   * What the sandbox may reach. With an environment, a request may only narrow the environment's
   * policy. `limited` and `none` route only to providers that can enforce exactly that policy
   * (`ProviderInfo.egress`), and skip the rest with the reason (docs/environments.md, "Network").
   */
  network?: NetworkPolicy;
}

/** A set of variables kept elsewhere: a 1Password Environment, by its id. */
export type EnvSource = { onepassword: { environment: string } };

/**
 * One brokered secret. Give a `preset` (openai, anthropic, …) and a `ref`, or spell out `hosts`
 * and, for the router's gateway, `baseUrlEnv`.
 */
export interface SecretBindingSpec {
  /** A secret reference (`op://vault/item/field`). */
  ref?: string;
  /** A literal value instead of `ref`. Accepted from the SDK only, never from REST or MCP. */
  value?: string;
  /** A known service: fills in hosts, header and base-URL variable. */
  preset?: string;
  /** Hosts the value may be sent to (exact names, or `*.example.com`). Required without a preset. */
  hosts?: string[];
  /** Header a provider that injects natively sets, e.g. `Authorization`. */
  header?: string;
  /** That header's value, with `{value}` where the secret goes. Default `{value}`. */
  format?: string;
  /** What the sandbox's variable holds. Default a random `sbr_ph_…`. */
  placeholder?: string;
  /** For the router's gateway: the variable that points the SDK at it, e.g. OPENAI_BASE_URL. */
  baseUrlEnv?: string;
  /** Path appended to the gateway URL in `baseUrlEnv`, e.g. `/v1`. */
  baseUrlPath?: string;
}

/**
 * How well a brokered secret is kept from the code in the sandbox, weakest first.
 * `injected`: the value is in the box (plain `env`). `brokered`: only a placeholder is in the box,
 * but the box's grant on the broker could be used from outside while it lives. `sealed`: the box
 * can reach nothing but the broker. `native`: the provider's own egress adds the value.
 */
export type SecretProtection = "injected" | "brokered" | "sealed" | "native";
export const SECRET_PROTECTION_STRENGTH: Record<SecretProtection, number> = { injected: 0, brokered: 1, sealed: 2, native: 3 };

/** A brokered secret a provider injects itself, as the adapter gets it: the value is resolved. */
export interface NativeSecret {
  /** The sandbox's variable, which holds `placeholder`. */
  name: string;
  value: string;
  hosts: string[];
  /** The header to set on requests to `hosts`, and its full value (e.g. `Bearer sk-…`). */
  header: string;
  headerValue: string;
  placeholder: string;
}

/** Operating systems a provider can run. Providers are `linux` unless their info says otherwise. */
export type SandboxOS = "linux" | "macos";
export const SANDBOX_OS: readonly SandboxOS[] = ["linux", "macos"];

/**
 * How sandboxes are isolated from each other and from the host, weakest first:
 * a container shares the host kernel; gVisor intercepts syscalls in a user-space kernel;
 * a microVM (Firecracker, Cloud Hypervisor) or VM has its own kernel on a hypervisor.
 */
export type Isolation = "container" | "gvisor" | "microvm" | "vm";

/** Strength order for `minIsolation`: microVMs and VMs count as equally strong. */
export const ISOLATION_STRENGTH: Record<Isolation, number> = { container: 0, gvisor: 1, microvm: 2, vm: 2 };

export type Capability =
  | "ports" // public URL for a port inside the sandbox
  | "pause" // pause/resume keeping memory or disk
  | "customImage" // arbitrary OCI image
  | "gpu"
  | "snapshot"
  | "fileList" // native directory listing (exec fallback exists otherwise)
  | "extendTimeout"; // change the deadline of a live sandbox

export interface ExecOptions {
  cwd?: string;
  /** Variables for this command; a value may be a secret reference (`op://…`). */
  env?: Record<string, string>;
  timeoutSec?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface FileInfo {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
}

/** How a provider gives away usage for free. Terms change: config can override these. */
export type FreeTier =
  | { kind: "none" }
  /** Credit granted once per account; spent until gone. */
  | { kind: "one-time-credit"; usd: number }
  /** Credit that resets every calendar month (UTC). Unused credit is lost: burn it first. */
  | { kind: "monthly-credit"; usd: number }
  /** Compute hours that reset every calendar month (UTC), measured in sandbox-hours. */
  | { kind: "monthly-hours"; hours: number }
  /** Runs on hardware you already have (local Docker, self-hosted openci). */
  | { kind: "unlimited" };

export interface FreeTierTerms {
  tier: FreeTier;
  /** Live sandboxes allowed at once on the free plan. */
  concurrency?: number;
  /** Longest lifetime a free sandbox may have, in seconds. */
  maxLifetimeSec?: number;
  requiresCard?: boolean;
  notes?: string;
  /** Official page the terms come from, and when they were last checked. */
  source?: string;
  checked?: string;
}

/** Price after free usage, used to rank paid fallbacks and to meter free credit. */
export interface Pricing {
  vcpuSecondUsd: number;
  gibSecondUsd: number;
  /** Flat per-sandbox-second price when the provider bills per size instead. */
  sandboxSecondUsd?: number;
  /** Size used when the spec leaves cpu/memory unset. */
  defaultCpu: number;
  defaultMemoryMiB: number;
  /**
   * How the vCPU price is billed. `wall` (the default): every second the sandbox runs.
   * `active-cpu`: only the CPU time the sandbox actually uses (Vercel, Cloudflare, Render, ...),
   * while memory is still billed for every second it runs. Strategies rank an `active-cpu`
   * provider by its expected cost at `activeCpuShare`; free-tier reservations, the paid budget
   * and the ledger's metering still count wall clock, since the router can't see CPU time.
   * Ignored with `sandboxSecondUsd`. See docs/routing.md "Active-CPU billing".
   */
  billing?: "wall" | "active-cpu";
  /**
   * Expected share of the vCPUs' time a sandbox keeps busy, 0..1, for `active-cpu` billing.
   * Default `routing.activeCpuShare`, else DEFAULT_ACTIVE_CPU_SHARE (0.3).
   */
  activeCpuShare?: number;
  /** Share of the vCPUs an `active-cpu` provider bills however idle the box is (Tensorlake: 0.2). */
  activeCpuFloor?: number;
  source?: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  homepage: string;
  /** Environment variables that must be set for the provider to be usable. */
  env: string[];
  /** npm package the adapter loads lazily, if any. */
  sdkPackage?: string;
  capabilities: Capability[];
  maxTimeoutSec?: number;
  freeTier: FreeTierTerms;
  pricing: Pricing;
  /** Other ways the provider is exposed, for docs and `sbr providers --explain`. */
  surfaces?: { rest?: string; sdk?: string[]; cli?: string; mcp?: string };
  /** True for providers that run on your own hardware (local Docker, openci). */
  selfHosted?: boolean;
  /**
   * Set, to the reason, for a provider that is built in but off unless config says
   * `"<id>": { "enabled": true }` (Runloop, whose API host stopped resolving). A key alone
   * doesn't route there.
   */
  offByDefault?: string;
  /**
   * False when the provider keeps a sandbox alive past the requested timeout (no TTL, or a
   * service that restarts). The router then deletes it at the deadline and the sweep reaps
   * any it missed. Default true.
   */
  enforcesTimeout?: boolean;
  /** How its sandboxes are isolated. Unknown (undefined) fails any `minIsolation` request. */
  isolation?: Isolation;
  /** Longest a single exec call may run before the provider cuts it off, in seconds. */
  maxExecSec?: number;
  /** The operating system its sandboxes run. Default `linux`. */
  os?: SandboxOS;
  /**
   * The provider adds a secret to outbound HTTPS requests itself (header rules by host), so a
   * brokered secret never enters the box: the adapter maps `ResolvedSpec.nativeSecrets`.
   */
  secretInjection?: { source?: string; checked?: string };
  /**
   * Legacy override of whether the adapter confines a sandbox's outbound traffic to the hosts in
   * `ResolvedSpec.egressAllow` (the router's broker, which makes it `sealed` there). Built-in
   * adapters leave it unset: it is derived from `egress` (`locksEgress()` in
   * src/core/environments/egress.ts), the one description of a provider's egress control.
   */
  egressLock?: boolean;
  /**
   * What the provider's own egress control can express, which the network facet compares an
   * environment's compiled policy against (exact or skip). Set only on adapters that implement
   * it: they map `ResolvedSpec.compiledNetwork` (and `setNetwork` where `setAt` is
   * `after-create` or `liveUpdate` is true). Absent: the provider can't limit egress.
   */
  egress?: ProviderEgress;
  /**
   * Whether a process started detached (`setsid … &`) survives the exec that started it. Default:
   * assumed yes. False makes an environment's setup run in the foreground, so a provider with a
   * short `maxExecSec` can't run a long one (docs/runner-hosts.md has the audit).
   */
  detached?: boolean;
  /**
   * False when the provider takes no variables at create (its API has nowhere to put `spec.env`):
   * the router then adds the create's variables to every command it runs in the box, so a command
   * sees them as it would on any other provider. Default: the adapter passes `spec.env` at create.
   */
  envAtCreate?: false;
  /**
   * The version of the adapter's preparation code (`snapshotForReuse`/`buildPrepared` and how
   * `create` starts from `prepared`). Part of a prepared build's cache key: bumping it makes every
   * build on this provider stale, so they are rebuilt (docs/environments.md, "Preparation").
   */
  prepareVersion?: string;
}

/** A prepared artifact the provider holds: what `create` takes as `prepared.ref`, and its name. */
export interface PreparedArtifact {
  ref: string;
  /** The name the router gave it (`sbr-<env>-<hash12>`, in the provider's alphabet). */
  name: string;
}

/** What making a prepared artifact gives back. */
export interface PreparedResult {
  /** What `create` takes as `ResolvedSpec.prepared.ref`. */
  ref: string;
  /** When the provider deletes it by itself (ISO), if it does. */
  expiresAt?: string;
  /** Its size, when the provider says. */
  bytes?: number;
}

/** A declarative build: a base and a recipe, no live box (Dockerfile-style template builders). */
export interface PrepareRequest {
  /** The artifact's name, `sbr-<env>-<hash12>` (adapt it to the provider's alphabet). */
  name: string;
  /** What to start from: an OCI image, the provider's template, or its default. */
  base: { image?: string; template?: string };
  /** The recipe as a Dockerfile (`FROM` the base; files and the script as `RUN` steps). */
  dockerfile: string;
  /** Box path → contents, also inlined in `dockerfile`, for builders that take files separately. */
  files: Record<string, { content: Uint8Array; mode?: number }>;
  /** The setup script. */
  script?: string;
  cpu: number;
  memoryMiB: number;
  timeoutSec: number;
  metadata: Record<string, string>;
  /**
   * The network setup runs with: the environment's setup network, else its runtime one. A builder
   * that can enforce it applies it; one that can't enforce what it asks for refuses the build.
   * The policy as declared (plain JSON); `compileNetwork` gives its entries.
   */
  setupNetwork?: NetworkPolicy;
}

/** One kind of destination a provider's egress control can match. */
export type EgressMatch =
  /** An exact host name. */
  | "host"
  /** `*.x`: any subdomain at any depth, not the apex (the environment's meaning). */
  | "wildcard"
  /** The provider's `*.x` also matches the apex `x`. */
  | "wildcard-apex"
  /** The provider's `*.x` matches one label only. */
  | "wildcard-one-label"
  /** An exact IPv4 address. */
  | "ip"
  /** An exact IPv6 address. */
  | "ipv6"
  | "cidr4"
  | "cidr6"
  /** A port per entry (`example.com:8443`, `203.0.113.7:5432`). */
  | "port";

/**
 * A provider's egress control, from the research in docs/environments-providers.json (plan 6.7).
 * One source of truth for both network policies and sealed brokered secrets.
 */
export interface ProviderEgress {
  /**
   * `allowlist`: the provider's own list. `toggle`: on or off only. `force-proxy`: the adapter puts
   * the box behind an egress proxy the router runs for it (Docker), which counts as `router`
   * enforcement. `none`: nothing.
   */
  control: "none" | "toggle" | "allowlist" | "force-proxy";
  /** What `allow` entries it can express exactly. An IPv4 or IPv6 address also fits a `cidr4`/`cidr6` (as /32, /128). */
  match: EgressMatch[];
  /**
   * The ports host names are matched on (SNI and Host only: `[443]` or `[80, 443]`). Unset: every
   * port. A destination without a port is honoured either way; one with a port needs `match:
   * "port"` or `hostPorts` equal to just that port, and with both, a port among `hostPorts`.
   */
  hostPorts?: number[];
  /** Most entries one policy may hold. */
  maxEntries?: number;
  /** Kinds a deny list can hold. Unset: no deny list. */
  denylist?: EgressMatch[];
  /** A deny entry beats an allow entry that covers it (else allow wins, and a deny inside an allowed range can't be expressed). */
  denyWins?: boolean;
  /** false: the deny list works only beside an allowlist, so an `open` policy with a deny list can't be expressed. Default true. */
  openDeny?: boolean;
  /** Where the policy is set: on the create call, by a call right after it (bring-up applies and confirms it), or only by an operator. */
  setAt: "create" | "after-create" | "template" | "account";
  /**
   * A running box's policy can be replaced (`ProviderAdapter.setNetwork`): `true` when setNetwork
   * reads the policy back and compares it, `"unconfirmed"` when the API answers only that it took
   * the request. An unconfirmed update is never what the router counts on: a wider setup network
   * isn't narrowed through it (the facet asks for one no wider than the runtime network instead),
   * and a live switch (`router.switchNetwork`) refuses it.
   */
  liveUpdate?: boolean | "unconfirmed";
  /**
   * DNS under an allowlist: `allowed` (any name resolves), `blocked`, `filtered` (only allowed names
   * resolve), `configurable` (the adapter sets it from `dns`), `proxy` (names resolve at the egress proxy).
   * Unset: unknown.
   */
  dnsWithAllowlist?: "allowed" | "blocked" | "filtered" | "configurable" | "proxy";
  /** `inside`: root in the box could undo it, which counts as no enforcement. */
  enforced: "outside" | "inside";
  /** Addresses it always refuses (private ranges), which an allow list can't open. */
  blocksPrivate?: boolean;
  /**
   * Why a mode isn't exact on this provider yet although the adapter can send it (a widening the
   * research found, or a rule nobody confirmed live). The facet skips with this reason.
   */
  inexact?: { limited?: string; none?: string };
  /** Why a kind the provider has is still refused (semantics unconfirmed, a widening). */
  refused?: Partial<Record<EgressMatch, string>>;
  source?: string;
  checked?: string;
}

/** Usage the provider itself reports, when it has an API for it. */
export interface ProviderUsage {
  /** Remaining free credit in USD, if known. */
  remainingFreeUsd?: number;
  /** Spent this period in USD, if known. */
  spentUsd?: number;
}

export interface CreatedSandbox {
  /** The provider's own id for the sandbox. */
  providerSandboxId: string;
  /** What the provider actually gave, if it differs from the request. */
  cpu?: number;
  memoryMiB?: number;
}

export interface ProviderContext {
  env: Record<string, string | undefined>;
  /** Provider-specific options from config (`providers.<id>.options`). */
  options: Record<string, unknown>;
}

/**
 * A provider adapter. Only `create`, `exec` and `kill` are required: the router supplies
 * exec-based fallbacks for files, listing and URLs, so a new provider can start small.
 */
export interface ProviderAdapter {
  info: ProviderInfo;
  /** Whether credentials are present. Default: every `info.env` variable is set. */
  isConfigured?(ctx: ProviderContext): boolean;

  create(spec: ResolvedSpec, ctx: ProviderContext): Promise<CreatedSandbox>;
  exec(id: string, command: string, opts: ExecOptions, ctx: ProviderContext): Promise<ExecResult>;
  kill(id: string, ctx: ProviderContext): Promise<void>;

  readFile?(id: string, path: string, ctx: ProviderContext): Promise<Uint8Array>;
  writeFile?(id: string, path: string, data: Uint8Array, ctx: ProviderContext): Promise<void>;
  listFiles?(id: string, path: string, ctx: ProviderContext): Promise<FileInfo[]>;
  getUrl?(id: string, port: number, ctx: ProviderContext): Promise<string>;
  setTimeout?(id: string, timeoutSec: number, ctx: ProviderContext): Promise<void>;
  pause?(id: string, ctx: ProviderContext): Promise<void>;
  resume?(id: string, ctx: ProviderContext): Promise<void>;
  /** Provider ids of sandboxes that are alive now. Used by the sweep to reconcile. */
  listAlive?(ctx: ProviderContext): Promise<string[]>;
  usage?(ctx: ProviderContext): Promise<ProviderUsage>;

  // Preparation (docs/environments.md, "Preparation"): an environment set up once per provider,
  // and later boxes started from the result. Optional; `info.prepareVersion` goes with them.
  /** Makes an artifact from a live box this router made and set up. Its `ref` is what `create` takes as `prepared.ref`. */
  snapshotForReuse?(id: string, name: string, ctx: ProviderContext): Promise<PreparedResult>;
  /** Or: builds one from a base and a recipe without a live box. */
  buildPrepared?(req: PrepareRequest, ctx: ProviderContext): Promise<PreparedResult>;
  /** Deletes an artifact. One that is already gone is not an error. */
  deletePrepared?(ref: string, ctx: ProviderContext): Promise<void>;
  /** The artifacts whose name starts with `prefix` (the sweep's orphan check). */
  listPrepared?(prefix: string, ctx: ProviderContext): Promise<PreparedArtifact[]>;
  /**
   * Replaces a running box's egress policy, for `info.egress.setAt: "after-create"` (bring-up
   * locks it before anything runs) and `info.egress.liveUpdate` (a wider setup network narrowed
   * to the runtime one after setup). Resolves once the provider confirms the policy is in force,
   * reading it back where the API can; throws otherwise.
   */
  setNetwork?(id: string, network: CompiledNetwork, ctx: ProviderContext): Promise<void>;
}

/** A spec after defaults are applied, as handed to an adapter. */
export interface ResolvedSpec extends Omit<SandboxSpec, "environment"> {
  cpu: number;
  memoryMiB: number;
  timeoutSec: number;
  env: Record<string, string>;
  metadata: Record<string, string>;
  /** The provider-native template for this adapter, if the caller gave one. */
  nativeTemplate?: string;
  /** Brokered secrets this provider injects itself (`info.secretInjection`). Never logged or stored. */
  nativeSecrets?: NativeSecret[];
  /**
   * Set when the sandbox may reach only these origins (`scheme://host:port`, the router's broker),
   * for adapters that lock egress (`locksEgress`: `info.egressLock`, or an egress proxy forced at
   * create, as Docker's). Others never get this. Variables that point at one of these origins start
   * with it, so an adapter that reaches the broker another way (Docker's relay) can rewrite them.
   */
  egressAllow?: string[];
  /**
   * The network policy to enforce, compiled (sorted, typed entries). Set only for adapters whose
   * `info.egress` can express it exactly and whose `setAt` is `create`; deleted for every other
   * adapter. For a `limited` policy whose setup network is wider, this is the setup network:
   * the router narrows it with `setNetwork` after setup.
   */
  compiledNetwork?: CompiledNetwork;
  /** The request's brokered secrets, normalized. Router-internal: adapters never get it. */
  secretBindings?: Binding[];
  /**
   * The environment the request named, already merged into the fields above: what bring-up still
   * has to do after the box exists. Router-internal: adapters never get it.
   */
  environment?: AppliedEnvironment;
  /**
   * The prepared artifact to start from (an environment set up once on this provider), instead of
   * `nativeTemplate`/`image`. Only for adapters with `snapshotForReuse` or `buildPrepared`. A box
   * started from it must still get this spec's network and env explicitly: some providers' snapshots
   * carry the source box's network policy (Render), others carry none (Upstash).
   */
  prepared?: { ref: string };
}
