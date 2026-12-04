// The router's secrets: references (`op://…`) resolved at the last moment, behind one cache.
//
//   - Provider variables (E2B_API_KEY=op://Sandbox/E2B/credential) are resolved when a provider is
//     about to be called. They come from whoever runs the router, so `allow` doesn't apply.
//   - A sandbox's or a command's env, and a sandbox's `envFrom`, come from the caller (perhaps an
//     agent), so they are checked against `allow` first. With `allow` unset, an MCP call is warned
//     once and still resolved; `requireAllow` refuses it instead.
//   - Every value resolved is remembered (in memory only) so it can be masked in command output.
//
// Values live in memory only. The ledger, the reporter, job specs and error messages carry the
// references.

import { AsyncLocalStorage } from "node:async_hooks";
import { SandboxRouterError, type ErrorKind } from "../errors.js";
import type { EnvSource, ExecResult, ProviderAdapter } from "../types.js";
import { OpCliResolver } from "./onepassword-cli.js";
import { OpSdkResolver, onePasswordSdkAvailable } from "./onepassword-sdk.js";
import { isSecretRef, SecretError, type Resolved, type SecretErrorKind, type SecretListing, type SecretResolver } from "./types.js";

export * from "./types.js";
export { OpCliResolver, classifyOpError, type OpCliOptions } from "./onepassword-cli.js";
export { OpSdkResolver, classifySdkError, loadOnePasswordSdk, onePasswordSdkAvailable, type OpSdkOptions } from "./onepassword-sdk.js";

export type { EnvSource };

/** Set for the async work of an MCP tool call, so an unset `allow` is warned about or refused. */
const agentCall = new AsyncLocalStorage<true>();

/** Runs `fn` as an MCP tool call. Secret resolution treats that caller as an agent. */
export function asAgentCall<T>(fn: () => T): T {
  return agentCall.run(true, fn);
}

const inAgentCall = () => agentCall.getStore() === true;

const UNSET_ALLOW_WARNING =
  'secrets.onepassword.allow is unset, so this agent can ask for any 1Password reference the sign-in can read, and the plaintext is placed in the sandbox environment. Set allow (for example ["op://Sandbox/*"]), or secrets.onepassword.requireAllow: true to refuse these requests. Masking output as *** does not stop the value leaving the box.';

const defaultWarn = (message: string) => console.error(`[sbr] ${message}`);

export interface SecretsOptions {
  /** The resolver, or how to make one the first time a reference shows up. */
  resolver?: SecretResolver | (() => Promise<SecretResolver>);
  /**
   * Patterns a caller's references must match (`*` matches anything, case-insensitive), e.g.
   * `op://Sandbox/*`. A 1Password Environment is `env:<id>`. Unset: callers may ask for any;
   * an MCP call is warned once, and `requireAllow` refuses them.
   */
  allow?: string[];
  /**
   * Refuse caller-supplied references when `allow` is unset. Default false: they are resolved.
   * Provider variables from the router's own environment are not affected.
   */
  requireAllow?: boolean;
  /** Where the unset-`allow` warning goes. Default: stderr, prefixed with `[sbr]`. At most once. */
  warn?: (message: string) => void;
  /** Replace resolved values with *** in command output. Default true. */
  mask?: boolean;
  /** How long a resolved value is kept. Default 10 minutes. */
  cacheTtlMs?: number;
  /** How long a failure is kept before asking again. Default 30 s. */
  errorTtlMs?: number;
  /** Whether `list` works without `allow` (the hosted router: the token's vault scope is the limit). */
  listWithoutAllow?: boolean;
  /** Without a resolver: what to tell someone who used a reference anyway. */
  unavailableReason?: string;
  now?: () => number;
}

/** Values shorter than this aren't masked: they'd blank out ordinary words ("us", "true"). */
const MIN_MASK = 8;
const MAX_CACHE = 1000;
const MAX_SEEN = 2000;

const globRe = (pattern: string) => new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");

/** Whether a listing at `prefix` could hold something `pattern` allows. */
function prefixCompatible(pattern: string, prefix: string): boolean {
  const literal = pattern.split("*")[0]!.toLowerCase();
  const p = prefix.toLowerCase();
  return p.startsWith(literal) || literal.startsWith(p);
}

function asSecretError(err: unknown): SecretError {
  return err instanceof SecretError ? err : new SecretError("unavailable", err instanceof Error ? err.message : String(err), { cause: err });
}

/** For a provider's own variables: it can't be used until this changes, except a rate limit. */
const providerKind = (k: SecretErrorKind): ErrorKind => (k === "rate_limit" ? "rate_limit" : "auth");
/** For a caller's references: the request is wrong, so it doesn't fail over. */
const callerKind = (k: SecretErrorKind): ErrorKind => (k === "rate_limit" ? "rate_limit" : "invalid");

export class Secrets {
  private readonly cache = new Map<string, { at: number; r: Resolved }>();
  private readonly inflight = new Map<string, Promise<Resolved>>();
  private readonly envCache = new Map<string, { at: number; vars: Record<string, string> }>();
  private readonly seen = new Set<string>();
  private resolverP?: Promise<SecretResolver>;
  private readonly allow?: RegExp[];
  private warnedUnsetAllow = false;
  readonly masking: boolean;
  private readonly ttl: number;
  private readonly errorTtl: number;
  private readonly now: () => number;

  constructor(private readonly opts: SecretsOptions = {}) {
    if (opts.allow) this.allow = opts.allow.map(globRe);
    this.masking = opts.mask ?? true;
    this.ttl = opts.cacheTtlMs ?? 600_000;
    this.errorTtl = opts.errorTtlMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  /** Whether references can be resolved at all (a resolver was given or can be made). */
  get configured(): boolean {
    return this.opts.resolver !== undefined;
  }

  private resolver(): Promise<SecretResolver> {
    const r = this.opts.resolver;
    if (!r) return Promise.reject(new SecretError("unavailable", this.opts.unavailableReason ?? "secret references aren't turned on here"));
    if (typeof r !== "function") return Promise.resolve(r);
    this.resolverP ??= r().catch((err) => {
      this.resolverP = undefined;
      throw err;
    });
    return this.resolverP;
  }

  private remember(value: string) {
    if (value.length < MIN_MASK || this.seen.has(value)) return;
    this.seen.add(value);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
  }

  /** Whether a caller may ask for this reference (or `env:<id>`). */
  allowed(subject: string): boolean {
    return !this.allow || this.allow.some((re) => re.test(subject));
  }

  /**
   * `allow` unset means any reference this sign-in can read. `requireAllow` refuses that for every
   * caller. An MCP call is warned once, then resolved, so a setup that already omits `allow` keeps working.
   */
  private guardUnsetAllow(subject: string): void {
    if (this.allow) return;
    if (this.opts.requireAllow) {
      throw new SandboxRouterError(
        "invalid",
        `${subject} isn't allowed until secrets.onepassword.allow is set (for example ["op://Sandbox/*"]). Without that list, a caller can ask for any reference this sign-in can read`,
      );
    }
    if (!inAgentCall() || this.warnedUnsetAllow) return;
    this.warnedUnsetAllow = true;
    (this.opts.warn ?? defaultWarn)(UNSET_ALLOW_WARNING);
  }

  /** Resolves references through the cache; never throws (each reference has its own outcome). */
  async resolve(refs: string[]): Promise<Map<string, Resolved>> {
    const now = this.now();
    const out = new Map<string, Resolved>();
    const missing: string[] = [];
    const waits: [string, Promise<Resolved>][] = [];
    for (const ref of new Set(refs)) {
      const hit = this.cache.get(ref);
      if (hit && now - hit.at < ("value" in hit.r ? this.ttl : this.errorTtl)) out.set(ref, hit.r);
      else if (this.inflight.has(ref)) waits.push([ref, this.inflight.get(ref)!]);
      else missing.push(ref);
    }
    if (missing.length) {
      const batch = this.resolver()
        .then((r) => r.resolveAll(missing))
        .catch((err) => {
          const e = asSecretError(err);
          return new Map<string, Resolved>(missing.map((m) => [m, { error: e }]));
        });
      for (const ref of missing) {
        const p = batch.then((m) => m.get(ref) ?? { error: new SecretError("unavailable", `${ref}: no answer`) });
        this.inflight.set(ref, p);
        waits.push([ref, p]);
      }
      void batch.then((m) => {
        const at = this.now();
        for (const ref of missing) {
          this.inflight.delete(ref);
          const r = m.get(ref);
          if (!r) continue;
          this.cache.delete(ref);
          this.cache.set(ref, { at, r });
          if ("value" in r) this.remember(r.value);
        }
        while (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
      });
    }
    for (const [ref, p] of waits) {
      const r = await p;
      if ("value" in r) this.remember(r.value);
      out.set(ref, r);
    }
    return out;
  }

  /**
   * A provider's context env with its references resolved. A reference that fails for one of the
   * provider's required variables throws (an auth or rate-limit error naming the provider, so it
   * is marked and routing fails over); one that fails for any other variable is left unset.
   */
  async providerEnv(env: Record<string, string | undefined>, adapter: ProviderAdapter): Promise<Record<string, string | undefined>> {
    const refs = Object.entries(env).filter((e): e is [string, string] => isSecretRef(e[1]));
    if (!refs.length) return env;
    const got = await this.resolve(refs.map(([, ref]) => ref));
    const out = { ...env };
    for (const [name, ref] of refs) {
      const r = got.get(ref)!;
      if ("value" in r) {
        out[name] = r.value;
        continue;
      }
      delete out[name];
      if (adapter.info.env.includes(name)) {
        throw new SandboxRouterError(providerKind(r.error.kind), `${name} from 1Password (${ref}): ${r.error.message}`, adapter.info.id, { cause: r.error });
      }
    }
    return out;
  }

  /**
   * A caller's env with its references resolved, after `envFrom` (whose variables `env` overrides).
   * Throws an invalid-request error (or a rate limit) naming the variable on the first failure.
   */
  async callerEnv(env: Record<string, string> | undefined, envFrom?: EnvSource[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const src of envFrom ?? []) Object.assign(out, await this.environment(src));
    const given = env ?? {};
    const refs = Object.entries(given).filter(([, v]) => isSecretRef(v));
    for (const [name, ref] of refs) {
      if (!this.allowed(ref)) throw new SandboxRouterError("invalid", `${name}: ${ref} isn't allowed here (secrets.onepassword.allow)`);
      this.guardUnsetAllow(`${name}: ${ref}`);
    }
    const got = refs.length ? await this.resolve(refs.map(([, ref]) => ref)) : new Map<string, Resolved>();
    for (const [name, value] of Object.entries(given)) {
      if (!isSecretRef(value)) {
        out[name] = value;
        continue;
      }
      const r = got.get(value)!;
      if ("error" in r) throw new SandboxRouterError(callerKind(r.error.kind), `${name} from 1Password (${value}): ${r.error.message}`, undefined, { cause: r.error });
      out[name] = r.value;
    }
    return out;
  }

  /**
   * Checks that a caller may use a reference (allow list, `requireAllow`) without reading it: for
   * brokered secrets the broker may be the one that resolves.
   */
  checkRef(name: string, ref: string): void {
    if (!this.allowed(ref)) throw new SandboxRouterError("invalid", `${name}: ${ref} isn't allowed here (secrets.onepassword.allow)`);
    this.guardUnsetAllow(`${name}: ${ref}`);
  }

  /** Adds values the router learned another way (a brokered `value`), so output masks them too. */
  learn(value: string): void {
    this.remember(value);
  }

  private async environment(src: EnvSource): Promise<Record<string, string>> {
    const id = src?.onepassword?.environment;
    if (typeof id !== "string" || !id) throw new SandboxRouterError("invalid", "envFrom takes { onepassword: { environment: \"<id>\" } }");
    if (!this.allowed(`env:${id}`)) throw new SandboxRouterError("invalid", `1Password Environment ${id} isn't allowed here (add env:${id} to secrets.onepassword.allow)`);
    this.guardUnsetAllow(`1Password Environment ${id}`);
    const hit = this.envCache.get(id);
    if (hit && this.now() - hit.at < this.ttl) return hit.vars;
    let vars: Record<string, string>;
    try {
      const r = await this.resolver();
      if (!r.environment) throw new SecretError("unavailable", `${r.name} can't read 1Password Environments: npm install @1password/sdk and set OP_SERVICE_ACCOUNT_TOKEN`);
      vars = await r.environment(id);
    } catch (raw) {
      const err = asSecretError(raw);
      throw new SandboxRouterError(callerKind(err.kind), `1Password Environment ${id}: ${err.message}`, undefined, { cause: err });
    }
    for (const v of Object.values(vars)) this.remember(v);
    this.envCache.set(id, { at: this.now(), vars });
    return vars;
  }

  /** Text with every value resolved so far replaced by ***. A seatbelt: encoded or split values get through. */
  mask(text: string): string {
    if (!this.masking || !this.seen.size || !text) return text;
    let out = text;
    // Longest first, so a value containing another is masked whole.
    for (const v of [...this.seen].sort((a, b) => b.length - a.length)) if (out.includes(v)) out = out.split(v).join("***");
    return out;
  }

  maskResult(r: ExecResult): ExecResult {
    if (!this.masking || !this.seen.size) return r;
    return { ...r, stdout: this.mask(r.stdout), stderr: this.mask(r.stderr) };
  }

  /** A stream callback that masks each chunk (a value split across chunks gets through). */
  maskStream(fn: ((chunk: string) => void) | undefined): ((chunk: string) => void) | undefined {
    return fn && this.masking ? (chunk) => fn(this.mask(chunk)) : fn;
  }

  /**
   * Vaults, items or fields a caller may ask for: names and references only. Filtered by `allow`;
   * without it, only where `listWithoutAllow` says the resolver's own scope is the limit.
   */
  async list(where: { vault?: string; item?: string } = {}): Promise<SecretListing> {
    if (!this.opts.allow && !this.opts.listWithoutAllow) {
      throw new SandboxRouterError("invalid", 'listing secrets needs secrets.onepassword.allow (e.g. ["op://Sandbox/*"]): it decides what callers may see and use');
    }
    let r: SecretResolver;
    let listing: SecretListing;
    try {
      r = await this.resolver();
      if (!r.list) throw new SecretError("unavailable", `${r.name} can't list secrets`);
      listing = await r.list(where);
    } catch (raw) {
      const err = asSecretError(raw);
      throw new SandboxRouterError(callerKind(err.kind), err.message, undefined, { cause: err });
    }
    const patterns = this.opts.allow;
    if (!patterns) return listing;
    const ok = (prefix: string) => patterns.some((p) => p.startsWith("op://") && prefixCompatible(p, prefix));
    return {
      ...(listing.vaults ? { vaults: listing.vaults.filter((v) => ok(`op://${v.title}/`)) } : {}),
      ...(listing.items ? { items: listing.items.filter((i) => ok(`${i.ref}/`)) } : {}),
      ...(listing.fields ? { fields: listing.fields.filter((f) => this.allowed(f.ref)) } : {}),
    };
  }
}

export interface OnePasswordConfig {
  via: "auto" | "cli" | "sdk";
  account?: string;
  cliPath?: string;
  cacheTtlSec: number;
  allow?: string[];
}

/**
 * How a router on someone's machine reads 1Password. `auto`: the SDK when OP_SERVICE_ACCOUNT_TOKEN
 * is set and @1password/sdk is installed, else the CLI (which also honours the token, and
 * otherwise asks the desktop app).
 */
export function onePasswordResolver(cfg: OnePasswordConfig, env: Record<string, string | undefined>, integrationVersion: () => string): () => Promise<SecretResolver> {
  return async () => {
    const token = env["OP_SERVICE_ACCOUNT_TOKEN"];
    if (cfg.via === "sdk" || (cfg.via === "auto" && token && (await onePasswordSdkAvailable()))) {
      if (token) return new OpSdkResolver({ auth: { token }, integrationVersion: integrationVersion() });
      if (cfg.account) return new OpSdkResolver({ auth: { desktopAccount: cfg.account }, integrationVersion: integrationVersion() });
      throw new SecretError("denied", "the 1Password SDK needs OP_SERVICE_ACCOUNT_TOKEN, or secrets.onepassword.account to use the desktop app");
    }
    return new OpCliResolver({ ...(cfg.cliPath ? { path: cfg.cliPath } : {}), ...(cfg.account ? { account: cfg.account } : {}), env });
  };
}
