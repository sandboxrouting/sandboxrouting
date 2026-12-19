// The router behind REST: a hosted router (mcp.sandboxrouting.com), or `sbr serve` somewhere else.
// connectRouter() gives the same operations as createRouter() (RouterApi), with the keys and the
// ledger on the server. Errors come back as the router's own classes, so a caller's catch blocks
// stay the same.
//
//   const router = process.env.SBR_ROUTER_URL ? await connectRouter() : await createRouter();
//
// Retries: a request that changes nothing, or changes it the same way twice (kill, setTimeout), is
// retried on network errors and 502/503/504. A create is retried too, with an idempotency key so
// a retry gets the box the first try made. A command (exec) is never retried: running it twice
// may not be safe.

import { randomUUID } from "node:crypto";
import type { RouterApi, RouterEnvironmentsApi, SandboxHandle } from "../core/api.js";
import type { BoxNetwork, EnvironmentSummary, EnvironmentVersion, NetworkPolicy } from "../core/environments/types.js";
import type { CheckView, EnvironmentCheckReport } from "../core/environments/checks.js";
import { NoProviderAvailableError, SandboxRouterError, type ErrorKind, type RouteAttempt } from "../core/errors.js";
import type { Plan } from "../core/policy.js";
import type { CreateOptions, EnvironmentPlanReport, ProviderStatus, SandboxView, StrategyInfo } from "../core/router.js";
import type { ExecOptions, ExecResult, FileInfo, SandboxSpec } from "../core/types.js";
import { packageVersion } from "../version.js";
import { authFromEnv, type Auth } from "./auth.js";
import { withRunMetadata } from "./github.js";

export interface ConnectOptions {
  /** Base URL, without /v1. Default: SBR_ROUTER_URL. */
  url?: string;
  /** How requests authenticate. Default: from the environment (`authFromEnv`). */
  auth?: Auth;
  /** A bearer token: shorthand for `auth: staticToken(token)`. */
  token?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Attempts for a request that may be retried. Default 4. */
  attempts?: number;
  /** Backoff before the n-th retry is `retryDelayMs * 2^(n-1)`. Default 500 ms. */
  retryDelayMs?: number;
}

const ERROR_KINDS: readonly ErrorKind[] = ["quota", "rate_limit", "auth", "not_found", "unsupported", "invalid", "conflict", "transient"];
const KIND_BY_STATUS: Record<number, ErrorKind> = { 400: "invalid", 401: "auth", 402: "quota", 403: "auth", 404: "not_found", 409: "conflict", 413: "invalid", 429: "rate_limit", 501: "unsupported" };
const RETRY_STATUS = new Set([502, 503, 504]);
/** Larger bodies split into parts: Cloud Run takes at most 32 MiB per HTTP/1 request. */
export const MAX_BODY_BYTES = 24 * 1024 * 1024;

type Retry = "never" | "safe" | "create";

interface Call {
  method: string;
  path: string;
  body?: unknown;
  raw?: Uint8Array;
  headers?: Record<string, string>;
  retry: Retry;
  /**
   * A delete: a 404 on a retry is the answer the caller wanted (an earlier try that lost its
   * response may have deleted it), so it is returned rather than thrown.
   */
  goneOnRetry?: boolean;
}

/** The error a REST answer stands for, as the router's own class. */
async function errorFrom(res: Response): Promise<SandboxRouterError> {
  const text = await res.text().catch(() => "");
  let body: { error?: unknown; kind?: unknown; provider?: unknown; attempts?: unknown } = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // A front end's HTML page, a proxy's plain text: the status says enough.
  }
  if (Array.isArray(body.attempts)) return new NoProviderAvailableError(body.attempts as RouteAttempt[]);
  // back's errors are { error: { code, message } }; the router's are { error: "…", kind }.
  const nested = body.error && typeof body.error === "object" ? (body.error as { message?: unknown }) : undefined;
  const message = typeof body.error === "string" ? body.error : typeof nested?.message === "string" ? nested.message : text.slice(0, 300) || `HTTP ${res.status}`;
  const kind = typeof body.kind === "string" && (ERROR_KINDS as string[]).includes(body.kind) ? (body.kind as ErrorKind) : (KIND_BY_STATUS[res.status] ?? "transient");
  return new SandboxRouterError(kind, message, typeof body.provider === "string" ? body.provider : undefined);
}

export class RemoteRouter implements RouterApi {
  readonly url: string;
  private readonly auth: Auth;
  private readonly fetch: typeof fetch;
  private readonly attempts: number;
  private readonly retryDelayMs: number;
  private readonly env: Record<string, string | undefined>;
  /** Sandboxes whose `warnings` this process has already said as a process warning. */
  private readonly warned = new Set<string>();

  constructor(opts: ConnectOptions = {}) {
    const env = opts.env ?? process.env;
    const url = opts.url ?? env["SBR_ROUTER_URL"];
    if (!url) throw new SandboxRouterError("invalid", "no router URL: pass { url } or set SBR_ROUTER_URL (the hosted router is https://mcp.sandboxrouting.com)");
    this.url = url.replace(/\/+$/, "").replace(/\/v1$/, "");
    this.auth = opts.auth ?? authFromEnv(env, { token: opts.token, url: this.url, fetch: opts.fetch });
    this.fetch = opts.fetch ?? fetch;
    this.attempts = opts.attempts ?? 4;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.env = env;
  }

  // ------------------------------------------------------------------ transport

  /** One request, with auth (refreshed once on an expired token) and the retries its kind allows. */
  async request(call: Call): Promise<Response> {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        const token = await this.auth.token();
        res = await this.fetch(`${this.url}/v1${call.path}`, {
          method: call.method,
          headers: {
            "user-agent": `sandboxrouting/${packageVersion()}`,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(call.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(call.raw !== undefined ? { "content-type": "application/octet-stream" } : {}),
            ...call.headers,
          },
          ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
          ...(call.raw !== undefined ? { body: call.raw } : {}),
        } as RequestInit);
      } catch (err) {
        if (call.retry !== "never" && attempt < this.attempts) {
          await this.pause(attempt);
          continue;
        }
        throw new SandboxRouterError("transient", `couldn't reach the router at ${this.url}: ${(err as Error).message}`, undefined, { cause: err });
      }
      if (res.status === 401 && !refreshed && this.auth.refresh) {
        // A short-lived token (GitHub Actions) that lapsed: get a new one and send again.
        await res.body?.cancel();
        refreshed = true;
        await this.auth.refresh();
        attempt--;
        continue;
      }
      // A 503 that lists attempts is the router's answer (no provider could take it), not an outage.
      const answered = res.status === 503 && Array.isArray(((await res.clone().json().catch(() => ({}))) as { attempts?: unknown }).attempts);
      const again =
        attempt < this.attempts &&
        ((call.retry !== "never" && RETRY_STATUS.has(res.status) && !answered) ||
          // The first try of this create is still choosing a provider: its answer is coming.
          (call.retry === "create" && res.status === 409));
      if (again) {
        await res.body?.cancel();
        await this.pause(attempt, res.headers.get("retry-after"));
        continue;
      }
      if (res.status === 404 && call.goneOnRetry && attempt > 1) return res;
      if (!res.ok) throw await errorFrom(res);
      return res;
    }
  }

  private pause(attempt: number, retryAfter?: string | null): Promise<void> {
    const header = Number(retryAfter);
    const ms = Number.isFinite(header) && header > 0 ? Math.min(header, 30) * 1000 : this.retryDelayMs * 2 ** (attempt - 1);
    return new Promise((r) => setTimeout(r, ms));
  }

  async json<T>(call: Call): Promise<T> {
    return (await (await this.request(call)).json()) as T;
  }

  // ------------------------------------------------------------------ RouterApi

  status(opts: { refreshUsage?: boolean } = {}): Promise<ProviderStatus[]> {
    return this.json({ method: "GET", path: `/providers${opts.refreshUsage ? "?refresh=1" : ""}`, retry: "safe" });
  }

  listStrategies(): Promise<StrategyInfo[]> {
    return this.json({ method: "GET", path: "/strategies", retry: "safe" });
  }

  plan(spec: SandboxSpec = {}): Promise<Plan> {
    return this.json({ method: "POST", path: "/route", body: spec, retry: "safe" });
  }

  planAll(spec: SandboxSpec = {}): Promise<Record<string, Plan>> {
    return this.json({ method: "POST", path: "/route?compare=1", body: spec, retry: "safe" });
  }

  async create(spec: SandboxSpec = {}, opts: CreateOptions = {}): Promise<RemoteSandbox> {
    // Always a key: it is what makes retrying a create safe. The caller's, when it gave one, so
    // its own retries (a re-run step) are safe too.
    const key = opts.idempotencyKey ?? randomUUID();
    // Inside GitHub Actions, the run it belongs to, unless the spec says otherwise.
    const body = { ...spec, metadata: withRunMetadata(spec.metadata, this.env) };
    const res = await this.request({ method: "POST", path: "/sandboxes", body, headers: { "idempotency-key": key }, retry: "create" });
    const view = (await res.json()) as SandboxView & { route?: RouteAttempt[] };
    return this.handle(view, view.route ?? [], res.status === 200);
  }

  async connect(id: string): Promise<RemoteSandbox> {
    const view = await this.get(id);
    if (!view) throw new SandboxRouterError("not_found", `no sandbox ${id}`);
    if (!view.providerSandboxId) throw new SandboxRouterError(view.state === "creating" ? "invalid" : "not_found", `${id} ${view.state === "creating" ? "is still being created" : `never started (${view.state})`}`);
    const sbx = this.handle(view, [], false);
    // What the server's connect found, said as a local connect says it: in the handle, and once
    // per sandbox as a process warning.
    if (Array.isArray(view.warnings)) {
      sbx.warnings.push(...view.warnings.filter((w): w is string => typeof w === "string"));
      if (sbx.warnings.length && !this.warned.has(view.id)) {
        this.warned.add(view.id);
        for (const w of sbx.warnings) process.emitWarning(`sandboxrouting: ${view.id}: ${w}`);
      }
    }
    return sbx;
  }

  async get(id: string): Promise<SandboxView | undefined> {
    try {
      return await this.json<SandboxView>({ method: "GET", path: `/sandboxes/${encodeURIComponent(id)}`, retry: "safe" });
    } catch (err) {
      if (err instanceof SandboxRouterError && err.kind === "not_found") return undefined;
      throw err;
    }
  }

  list(opts: { all?: boolean; metadata?: Record<string, string> } = {}): Promise<SandboxView[]> {
    const q = new URLSearchParams();
    if (opts.all) q.set("all", "1");
    for (const [k, v] of Object.entries(opts.metadata ?? {})) q.append(`metadata.${k}`, v);
    const query = q.toString();
    return this.json({ method: "GET", path: `/sandboxes${query ? `?${query}` : ""}`, retry: "safe" });
  }

  async kill(id: string): Promise<void> {
    // Safe twice: a sandbox already stopped stays stopped.
    await this.request({ method: "DELETE", path: `/sandboxes/${encodeURIComponent(id)}`, retry: "safe" });
  }

  async move(id: string, opts: { workdir?: string; spec?: SandboxSpec } = {}): Promise<RemoteSandbox> {
    // Not retried: a second move would copy from a box the first one already killed.
    const view = await this.json<SandboxView & { route?: RouteAttempt[] }>({ method: "POST", path: `/sandboxes/${encodeURIComponent(id)}/move`, body: opts, retry: "never" });
    return this.handle(view, view.route ?? [], false);
  }

  /** The server decides whether a switch may widen (environments.restWrites); `mayWiden: false` asks it not to. */
  switchNetwork(id: string, target: string | { environment: string } | { network: NetworkPolicy }, opts: { mayWiden?: boolean } = {}): Promise<{ id: string; provider: string; network: BoxNetwork }> {
    const body = typeof target === "string" ? { environment: target } : target;
    // Not retried: the server converges a switch that raced another, and a repeat is the caller's choice.
    return this.json({ method: "POST", path: `/sandboxes/${encodeURIComponent(id)}/network`, body: { ...body, ...(opts.mayWiden === false ? { widen: false } : {}) }, retry: "never" });
  }

  /**
   * Named environments on the server: definitions, versions and per-provider plans. Writes need
   * the server to take them (config `environments.restWrites`); a create names one with
   * `create({ environment: "name" })`.
   */
  get environments(): RouterEnvironmentsApi {
    const path = (name: string) => `/environments/${encodeURIComponent(name)}`;
    return {
      list: () => this.json<EnvironmentSummary[]>({ method: "GET", path: "/environments", retry: "safe" }),
      get: async (ref) => {
        const at = ref.indexOf("@");
        const name = at < 0 ? ref : ref.slice(0, at);
        const query = at < 0 ? "" : `?version=${encodeURIComponent(ref.slice(at + 1))}`;
        try {
          return await this.json<EnvironmentVersion>({ method: "GET", path: `${path(name)}${query}`, retry: "safe" });
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return undefined;
          throw err;
        }
      },
      plan: (name, spec) => this.json<EnvironmentPlanReport>({ method: "POST", path: `${path(name)}/plan`, body: spec === undefined ? {} : { spec }, retry: "safe" }),
      // Not retried: a retry of a save that landed would answer 409 against its own version.
      save: (name, spec, opts) => this.json<EnvironmentVersion>({ method: "PUT", path: path(name), body: { spec, baseVersion: opts.baseVersion }, retry: "never" }),
      delete: async (name, opts = {}) => {
        try {
          // Retried, and a 404 on a retry counts as deleted: the try whose response was lost may have done it.
          await this.request({ method: "DELETE", path: `${path(name)}${opts.baseVersion ? `?baseVersion=${encodeURIComponent(opts.baseVersion)}` : ""}`, retry: "safe", goneOnRetry: true });
          return true;
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return false;
          throw err;
        }
      },
      draft: async (name) => {
        try {
          return await this.json<EnvironmentVersion>({ method: "GET", path: `${path(name)}/draft`, retry: "safe" });
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return undefined;
          throw err;
        }
      },
      // Not retried: a retry of a promote that landed would find no draft (404).
      promote: (name, opts = {}) => this.json<EnvironmentVersion>({ method: "POST", path: `${path(name)}/promote`, body: opts.draft === undefined ? {} : { draft: opts.draft }, retry: "never" }),
      // Not retried: each try makes a box per provider, and the server refuses a second check box on a provider while one lives.
      check: (ref, opts = {}) =>
        this.json<EnvironmentCheckReport>({
          method: "POST",
          path: `${path(ref)}/check`,
          body: { ...(opts.providers?.length ? { providers: opts.providers } : {}), ...(opts.record === false ? { record: false } : {}) },
          retry: "never",
        }),
      checks: (opts = {}) => {
        const q = new URLSearchParams();
        if (opts.provider) q.set("provider", opts.provider);
        if (opts.environment) q.set("environment", opts.environment);
        const query = q.toString();
        return this.json<CheckView[]>({ method: "GET", path: `/environments/checks${query ? `?${query}` : ""}`, retry: "safe" });
      },
    };
  }

  /** Reconciles the server's ledger with its providers. */
  sweep(): Promise<{ sandboxes: { stopped: number; failed: number; reaped: number } }> {
    return this.json({ method: "POST", path: "/sweep", retry: "safe" });
  }

  private handle(view: SandboxView, route: RouteAttempt[], reused: boolean): RemoteSandbox {
    if (!view.providerSandboxId) throw new SandboxRouterError("transient", `the router answered without a provider id for ${view.id}`);
    return new RemoteSandbox(this, view.id, view.provider, view.providerSandboxId, route, reused);
  }
}

/** One line of a streamed exec (src/server/http.ts, EXEC STREAM). */
type StreamLine = { t: "out" | "err"; d: string } | { t: "hb" } | { t: "exit"; code: number } | { t: "error"; kind: string; message: string; provider?: string };

export class RemoteSandbox implements SandboxHandle {
  readonly commands: SandboxHandle["commands"];
  readonly files: SandboxHandle["files"];
  /** What the server's `connect` found wrong with the box (the sandbox object's `warnings`); empty otherwise. */
  readonly warnings: string[] = [];

  constructor(
    private readonly router: RemoteRouter,
    readonly id: string,
    readonly provider: string,
    readonly providerSandboxId: string,
    readonly route: RouteAttempt[],
    readonly reused = false,
  ) {
    this.commands = { run: (c, o) => this.run(c, o) };
    this.files = {
      read: async (p) => new TextDecoder().decode(await this.readBytes(p)),
      readBytes: (p) => this.readBytes(p),
      write: (p, c) => this.write(p, typeof c === "string" ? new TextEncoder().encode(c) : c),
      list: (p = ".") => this.router.json<FileInfo[]>({ method: "GET", path: `${this.base}/files/list?path=${encodeURIComponent(p)}`, retry: "safe" }),
    };
  }

  private get base(): string {
    return `/sandboxes/${encodeURIComponent(this.id)}`;
  }

  info(): Promise<SandboxView | undefined> {
    return this.router.get(this.id);
  }

  /**
   * Runs a command, with its output streamed to `onStdout`/`onStderr` as it comes. Resolves only on
   * the server's exit line: a stream cut off before it is an error, since the outcome is unknown.
   */
  private async run(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const res = await this.router.request({
      method: "POST",
      path: `${this.base}/exec`,
      body: { command, cwd: opts.cwd, env: opts.env, timeoutSec: opts.timeoutSec },
      headers: { accept: "application/x-ndjson" },
      retry: "never",
    });
    // An older server ignores the accept header and answers once, as JSON.
    if (!(res.headers.get("content-type") ?? "").includes("application/x-ndjson")) {
      const r = (await res.json()) as ExecResult;
      if (r.stdout) opts.onStdout?.(r.stdout);
      if (r.stderr) opts.onStderr?.(r.stderr);
      return r;
    }
    let stdout = "";
    let stderr = "";
    let end: ExecResult | SandboxRouterError | undefined;
    const take = (line: string) => {
      if (!line.trim()) return;
      const l = JSON.parse(line) as StreamLine;
      if (l.t === "out") {
        stdout += l.d;
        opts.onStdout?.(l.d);
      } else if (l.t === "err") {
        stderr += l.d;
        opts.onStderr?.(l.d);
      } else if (l.t === "exit") {
        end = { stdout, stderr, exitCode: l.code };
      } else if (l.t === "error") {
        const kind = (ERROR_KINDS as string[]).includes(l.kind) ? (l.kind as ErrorKind) : "transient";
        end = new SandboxRouterError(kind, l.message, l.provider);
      }
    };
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          take(buffered.slice(0, nl));
          buffered = buffered.slice(nl + 1);
        }
      }
      take(buffered + decoder.decode());
    } catch (err) {
      if (end === undefined) throw new SandboxRouterError("transient", `the connection to the router dropped while ${this.id} ran the command; whether it finished is unknown (${(err as Error).message})`, this.provider, { cause: err });
    }
    if (end === undefined) throw new SandboxRouterError("transient", `the router's answer ended before the command did; whether it finished on ${this.id} is unknown`, this.provider);
    if (end instanceof SandboxRouterError) throw end;
    return end;
  }

  private async readBytes(path: string): Promise<Uint8Array> {
    const res = await this.router.request({ method: "GET", path: `${this.base}/files?path=${encodeURIComponent(path)}`, retry: "safe" });
    return new Uint8Array(await res.arrayBuffer());
  }

  private async write(path: string, data: Uint8Array): Promise<void> {
    if (data.byteLength > MAX_BODY_BYTES) {
      throw new SandboxRouterError("invalid", `${path} is ${data.byteLength} bytes; one write takes at most ${MAX_BODY_BYTES} (use pushFiles for more)`);
    }
    // Writing the same bytes twice leaves the same file: safe to retry.
    await this.router.request({ method: "PUT", path: `${this.base}/files?path=${encodeURIComponent(path)}`, raw: data, retry: "safe" });
  }

  async getUrl(port: number): Promise<string> {
    return (await this.router.json<{ url: string }>({ method: "GET", path: `${this.base}/url?port=${port}`, retry: "safe" })).url;
  }

  async setTimeout(timeoutSec: number): Promise<void> {
    await this.router.request({ method: "POST", path: `${this.base}/timeout`, body: { timeoutSec }, retry: "safe" });
  }

  async pause(): Promise<void> {
    await this.router.request({ method: "POST", path: `${this.base}/pause`, retry: "never" });
  }

  async resume(): Promise<void> {
    await this.router.request({ method: "POST", path: `${this.base}/resume`, retry: "never" });
  }

  kill(): Promise<void> {
    return this.router.kill(this.id);
  }
}

/** The router behind REST at `url` (default SBR_ROUTER_URL), authenticated from the environment unless told otherwise. */
export async function connectRouter(opts: ConnectOptions = {}): Promise<RemoteRouter> {
  return new RemoteRouter(opts);
}
