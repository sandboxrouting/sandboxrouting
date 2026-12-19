import { createRequire as __sbrCreateRequire } from "node:module"; const require = __sbrCreateRequire(import.meta.url);

// ../src/client/remote.ts
import { randomUUID } from "node:crypto";

// ../src/core/errors.ts
var SandboxRouterError = class extends Error {
  constructor(kind, message, provider, options) {
    super(message, options);
    this.kind = kind;
    this.provider = provider;
    this.name = "SandboxRouterError";
  }
  kind;
  provider;
};
var NoProviderAvailableError = class extends SandboxRouterError {
  constructor(attempts) {
    super(
      "invalid",
      "No sandbox provider could take this request.\n" + attempts.map((a) => `  - ${a.provider}: ${a.outcome}${a.detail ? ` (${a.detail})` : ""}`).join("\n")
    );
    this.attempts = attempts;
    this.name = "NoProviderAvailableError";
  }
  attempts;
  /** When the first reason may lapse (ms epoch); undefined when waiting can't help. */
  get retryAt() {
    const times = this.attempts.flatMap((a) => a.until === void 0 ? [] : [a.until]);
    return times.length ? Math.min(...times) : void 0;
  }
};
function statusOf(err) {
  if (!err || typeof err !== "object") return void 0;
  const e = err;
  for (const key of ["status", "statusCode", "code"]) {
    const v = e[key];
    if (typeof v === "number" && v >= 100 && v < 600) return v;
  }
  const response = e["response"];
  if (response && typeof response["status"] === "number") return response["status"];
  return void 0;
}
var QUOTA = /(quota|credit|insufficient (funds|balance)|payment required|billing|out of (credits|minutes|hours)|plan limit|usage limit|exceeded your|upgrade your plan|spend limit)/i;
var SPENT = /(credit|insufficient (funds|balance)|payment required|billing|out of (credits|minutes|hours)|spend(ing)? (limit|cap))/i;
var RATE = /(rate.?limit|too many (requests|sandboxes)|concurren|max(imum)? (number of )?(running|active) sandboxes)/i;
var AUTH = /(unauthori[sz]ed|invalid (api )?key|api key|forbidden|authentication|not authenticated|missing token)/i;
var NOT_FOUND = /(not found|does not exist|no such sandbox|404)/i;
function classify(err, provider) {
  if (err instanceof SandboxRouterError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const status = statusOf(err);
  let kind = "transient";
  if (status === 402) kind = "quota";
  else if (status === 429) kind = SPENT.test(message) ? "quota" : "rate_limit";
  else if (status === 401 || status === 403) kind = QUOTA.test(message) ? "quota" : "auth";
  else if (status === 404 || status === 410) kind = "not_found";
  else if (status === 400 || status === 422) kind = QUOTA.test(message) ? "quota" : "invalid";
  else if (QUOTA.test(message)) kind = "quota";
  else if (RATE.test(message)) kind = "rate_limit";
  else if (AUTH.test(message)) kind = "auth";
  else if (NOT_FOUND.test(message)) kind = "not_found";
  return new SandboxRouterError(kind, message, provider, { cause: err });
}

// ../src/version.ts
import { readFileSync } from "node:fs";
function packageVersion() {
  if (true) return "0.5.0";
  cached ??= JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  ).version;
  return cached;
}
var cached;

// ../src/client/auth.ts
var staticToken = (token) => ({ token: async () => token });
function authFromEnv(env, opts = {}) {
  return staticToken(opts.token ?? (env["SBR_TOKEN"] || void 0));
}

// ../src/client/github.ts
var FROM_ENV = {
  "github.repository": "GITHUB_REPOSITORY",
  "github.workflow_ref": "GITHUB_WORKFLOW_REF",
  "github.run_id": "GITHUB_RUN_ID",
  "github.run_attempt": "GITHUB_RUN_ATTEMPT",
  "github.job": "GITHUB_JOB",
  "github.ref": "GITHUB_REF",
  "github.sha": "GITHUB_SHA",
  // Set by sandboxrouting/action/setup: one job's sandboxes, apart from its matrix siblings,
  // which share the run, attempt and job name.
  "github.job_instance": "SBR_JOB_INSTANCE"
};
function githubRunMetadata(env = process.env) {
  if (env["GITHUB_ACTIONS"] !== "true") return {};
  const out = {};
  for (const [key, name] of Object.entries(FROM_ENV)) {
    const v = env[name];
    if (v) out[key] = v.slice(0, 512);
  }
  return out;
}
function withRunMetadata(metadata, env = process.env) {
  const run = githubRunMetadata(env);
  if (!Object.keys(run).length) return metadata;
  return { ...run, ...metadata };
}

// ../src/client/remote.ts
var ERROR_KINDS = ["quota", "rate_limit", "auth", "not_found", "unsupported", "invalid", "conflict", "transient"];
var KIND_BY_STATUS = { 400: "invalid", 401: "auth", 402: "quota", 403: "auth", 404: "not_found", 409: "conflict", 413: "invalid", 429: "rate_limit", 501: "unsupported" };
var RETRY_STATUS = /* @__PURE__ */ new Set([502, 503, 504]);
var MAX_BODY_BYTES = 24 * 1024 * 1024;
async function errorFrom(res) {
  const text = await res.text().catch(() => "");
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
  }
  if (Array.isArray(body.attempts)) return new NoProviderAvailableError(body.attempts);
  const nested = body.error && typeof body.error === "object" ? body.error : void 0;
  const message = typeof body.error === "string" ? body.error : typeof nested?.message === "string" ? nested.message : text.slice(0, 300) || `HTTP ${res.status}`;
  const kind = typeof body.kind === "string" && ERROR_KINDS.includes(body.kind) ? body.kind : KIND_BY_STATUS[res.status] ?? "transient";
  return new SandboxRouterError(kind, message, typeof body.provider === "string" ? body.provider : void 0);
}
var RemoteRouter = class {
  url;
  auth;
  fetch;
  attempts;
  retryDelayMs;
  env;
  /** Sandboxes whose `warnings` this process has already said as a process warning. */
  warned = /* @__PURE__ */ new Set();
  constructor(opts = {}) {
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
  async request(call) {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        const token = await this.auth.token();
        res = await this.fetch(`${this.url}/v1${call.path}`, {
          method: call.method,
          headers: {
            "user-agent": `sandboxrouting/${packageVersion()}`,
            ...token ? { authorization: `Bearer ${token}` } : {},
            ...call.body !== void 0 ? { "content-type": "application/json" } : {},
            ...call.raw !== void 0 ? { "content-type": "application/octet-stream" } : {},
            ...call.headers
          },
          ...call.body !== void 0 ? { body: JSON.stringify(call.body) } : {},
          ...call.raw !== void 0 ? { body: call.raw } : {}
        });
      } catch (err) {
        if (call.retry !== "never" && attempt < this.attempts) {
          await this.pause(attempt);
          continue;
        }
        throw new SandboxRouterError("transient", `couldn't reach the router at ${this.url}: ${err.message}`, void 0, { cause: err });
      }
      if (res.status === 401 && !refreshed && this.auth.refresh) {
        await res.body?.cancel();
        refreshed = true;
        await this.auth.refresh();
        attempt--;
        continue;
      }
      const answered = res.status === 503 && Array.isArray((await res.clone().json().catch(() => ({}))).attempts);
      const again = attempt < this.attempts && (call.retry !== "never" && RETRY_STATUS.has(res.status) && !answered || // The first try of this create is still choosing a provider: its answer is coming.
      call.retry === "create" && res.status === 409);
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
  pause(attempt, retryAfter) {
    const header = Number(retryAfter);
    const ms = Number.isFinite(header) && header > 0 ? Math.min(header, 30) * 1e3 : this.retryDelayMs * 2 ** (attempt - 1);
    return new Promise((r) => setTimeout(r, ms));
  }
  async json(call) {
    return await (await this.request(call)).json();
  }
  // ------------------------------------------------------------------ RouterApi
  status(opts = {}) {
    return this.json({ method: "GET", path: `/providers${opts.refreshUsage ? "?refresh=1" : ""}`, retry: "safe" });
  }
  listStrategies() {
    return this.json({ method: "GET", path: "/strategies", retry: "safe" });
  }
  plan(spec = {}) {
    return this.json({ method: "POST", path: "/route", body: spec, retry: "safe" });
  }
  planAll(spec = {}) {
    return this.json({ method: "POST", path: "/route?compare=1", body: spec, retry: "safe" });
  }
  async create(spec = {}, opts = {}) {
    const key = opts.idempotencyKey ?? randomUUID();
    const body = { ...spec, metadata: withRunMetadata(spec.metadata, this.env) };
    const res = await this.request({ method: "POST", path: "/sandboxes", body, headers: { "idempotency-key": key }, retry: "create" });
    const view = await res.json();
    return this.handle(view, view.route ?? [], res.status === 200);
  }
  async connect(id) {
    const view = await this.get(id);
    if (!view) throw new SandboxRouterError("not_found", `no sandbox ${id}`);
    if (!view.providerSandboxId) throw new SandboxRouterError(view.state === "creating" ? "invalid" : "not_found", `${id} ${view.state === "creating" ? "is still being created" : `never started (${view.state})`}`);
    const sbx = this.handle(view, [], false);
    if (Array.isArray(view.warnings)) {
      sbx.warnings.push(...view.warnings.filter((w) => typeof w === "string"));
      if (sbx.warnings.length && !this.warned.has(view.id)) {
        this.warned.add(view.id);
        for (const w of sbx.warnings) process.emitWarning(`sandboxrouting: ${view.id}: ${w}`);
      }
    }
    return sbx;
  }
  async get(id) {
    try {
      return await this.json({ method: "GET", path: `/sandboxes/${encodeURIComponent(id)}`, retry: "safe" });
    } catch (err) {
      if (err instanceof SandboxRouterError && err.kind === "not_found") return void 0;
      throw err;
    }
  }
  list(opts = {}) {
    const q = new URLSearchParams();
    if (opts.all) q.set("all", "1");
    for (const [k, v] of Object.entries(opts.metadata ?? {})) q.append(`metadata.${k}`, v);
    const query = q.toString();
    return this.json({ method: "GET", path: `/sandboxes${query ? `?${query}` : ""}`, retry: "safe" });
  }
  async kill(id) {
    await this.request({ method: "DELETE", path: `/sandboxes/${encodeURIComponent(id)}`, retry: "safe" });
  }
  async move(id, opts = {}) {
    const view = await this.json({ method: "POST", path: `/sandboxes/${encodeURIComponent(id)}/move`, body: opts, retry: "never" });
    return this.handle(view, view.route ?? [], false);
  }
  /** The server decides whether a switch may widen (environments.restWrites); `mayWiden: false` asks it not to. */
  switchNetwork(id, target, opts = {}) {
    const body = typeof target === "string" ? { environment: target } : target;
    return this.json({ method: "POST", path: `/sandboxes/${encodeURIComponent(id)}/network`, body: { ...body, ...opts.mayWiden === false ? { widen: false } : {} }, retry: "never" });
  }
  /**
   * Named environments on the server: definitions, versions and per-provider plans. Writes need
   * the server to take them (config `environments.restWrites`); a create names one with
   * `create({ environment: "name" })`.
   */
  get environments() {
    const path = (name) => `/environments/${encodeURIComponent(name)}`;
    return {
      list: () => this.json({ method: "GET", path: "/environments", retry: "safe" }),
      get: async (ref) => {
        const at = ref.indexOf("@");
        const name = at < 0 ? ref : ref.slice(0, at);
        const query = at < 0 ? "" : `?version=${encodeURIComponent(ref.slice(at + 1))}`;
        try {
          return await this.json({ method: "GET", path: `${path(name)}${query}`, retry: "safe" });
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return void 0;
          throw err;
        }
      },
      plan: (name, spec) => this.json({ method: "POST", path: `${path(name)}/plan`, body: spec === void 0 ? {} : { spec }, retry: "safe" }),
      // Not retried: a retry of a save that landed would answer 409 against its own version.
      save: (name, spec, opts) => this.json({ method: "PUT", path: path(name), body: { spec, baseVersion: opts.baseVersion }, retry: "never" }),
      delete: async (name, opts = {}) => {
        try {
          await this.request({ method: "DELETE", path: `${path(name)}${opts.baseVersion ? `?baseVersion=${encodeURIComponent(opts.baseVersion)}` : ""}`, retry: "safe", goneOnRetry: true });
          return true;
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return false;
          throw err;
        }
      },
      draft: async (name) => {
        try {
          return await this.json({ method: "GET", path: `${path(name)}/draft`, retry: "safe" });
        } catch (err) {
          if (err instanceof SandboxRouterError && err.kind === "not_found") return void 0;
          throw err;
        }
      },
      // Not retried: a retry of a promote that landed would find no draft (404).
      promote: (name, opts = {}) => this.json({ method: "POST", path: `${path(name)}/promote`, body: opts.draft === void 0 ? {} : { draft: opts.draft }, retry: "never" }),
      // Not retried: each try makes a box per provider, and the server refuses a second check box on a provider while one lives.
      check: (ref, opts = {}) => this.json({
        method: "POST",
        path: `${path(ref)}/check`,
        body: { ...opts.providers?.length ? { providers: opts.providers } : {}, ...opts.record === false ? { record: false } : {} },
        retry: "never"
      }),
      checks: (opts = {}) => {
        const q = new URLSearchParams();
        if (opts.provider) q.set("provider", opts.provider);
        if (opts.environment) q.set("environment", opts.environment);
        const query = q.toString();
        return this.json({ method: "GET", path: `/environments/checks${query ? `?${query}` : ""}`, retry: "safe" });
      }
    };
  }
  /** Reconciles the server's ledger with its providers. */
  sweep() {
    return this.json({ method: "POST", path: "/sweep", retry: "safe" });
  }
  handle(view, route, reused) {
    if (!view.providerSandboxId) throw new SandboxRouterError("transient", `the router answered without a provider id for ${view.id}`);
    return new RemoteSandbox(this, view.id, view.provider, view.providerSandboxId, route, reused);
  }
};
var RemoteSandbox = class {
  constructor(router, id, provider, providerSandboxId, route, reused = false) {
    this.router = router;
    this.id = id;
    this.provider = provider;
    this.providerSandboxId = providerSandboxId;
    this.route = route;
    this.reused = reused;
    this.commands = { run: (c, o) => this.run(c, o) };
    this.files = {
      read: async (p) => new TextDecoder().decode(await this.readBytes(p)),
      readBytes: (p) => this.readBytes(p),
      write: (p, c) => this.write(p, typeof c === "string" ? new TextEncoder().encode(c) : c),
      list: (p = ".") => this.router.json({ method: "GET", path: `${this.base}/files/list?path=${encodeURIComponent(p)}`, retry: "safe" })
    };
  }
  router;
  id;
  provider;
  providerSandboxId;
  route;
  reused;
  commands;
  files;
  /** What the server's `connect` found wrong with the box (the sandbox object's `warnings`); empty otherwise. */
  warnings = [];
  get base() {
    return `/sandboxes/${encodeURIComponent(this.id)}`;
  }
  info() {
    return this.router.get(this.id);
  }
  /**
   * Runs a command, with its output streamed to `onStdout`/`onStderr` as it comes. Resolves only on
   * the server's exit line: a stream cut off before it is an error, since the outcome is unknown.
   */
  async run(command, opts = {}) {
    const res = await this.router.request({
      method: "POST",
      path: `${this.base}/exec`,
      body: { command, cwd: opts.cwd, env: opts.env, timeoutSec: opts.timeoutSec },
      headers: { accept: "application/x-ndjson" },
      retry: "never"
    });
    if (!(res.headers.get("content-type") ?? "").includes("application/x-ndjson")) {
      const r = await res.json();
      if (r.stdout) opts.onStdout?.(r.stdout);
      if (r.stderr) opts.onStderr?.(r.stderr);
      return r;
    }
    let stdout = "";
    let stderr = "";
    let end;
    const take = (line) => {
      if (!line.trim()) return;
      const l = JSON.parse(line);
      if (l.t === "out") {
        stdout += l.d;
        opts.onStdout?.(l.d);
      } else if (l.t === "err") {
        stderr += l.d;
        opts.onStderr?.(l.d);
      } else if (l.t === "exit") {
        end = { stdout, stderr, exitCode: l.code };
      } else if (l.t === "error") {
        const kind = ERROR_KINDS.includes(l.kind) ? l.kind : "transient";
        end = new SandboxRouterError(kind, l.message, l.provider);
      }
    };
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for await (const chunk of res.body) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          take(buffered.slice(0, nl));
          buffered = buffered.slice(nl + 1);
        }
      }
      take(buffered + decoder.decode());
    } catch (err) {
      if (end === void 0) throw new SandboxRouterError("transient", `the connection to the router dropped while ${this.id} ran the command; whether it finished is unknown (${err.message})`, this.provider, { cause: err });
    }
    if (end === void 0) throw new SandboxRouterError("transient", `the router's answer ended before the command did; whether it finished on ${this.id} is unknown`, this.provider);
    if (end instanceof SandboxRouterError) throw end;
    return end;
  }
  async readBytes(path) {
    const res = await this.router.request({ method: "GET", path: `${this.base}/files?path=${encodeURIComponent(path)}`, retry: "safe" });
    return new Uint8Array(await res.arrayBuffer());
  }
  async write(path, data) {
    if (data.byteLength > MAX_BODY_BYTES) {
      throw new SandboxRouterError("invalid", `${path} is ${data.byteLength} bytes; one write takes at most ${MAX_BODY_BYTES} (use pushFiles for more)`);
    }
    await this.router.request({ method: "PUT", path: `${this.base}/files?path=${encodeURIComponent(path)}`, raw: data, retry: "safe" });
  }
  async getUrl(port) {
    return (await this.router.json({ method: "GET", path: `${this.base}/url?port=${port}`, retry: "safe" })).url;
  }
  async setTimeout(timeoutSec) {
    await this.router.request({ method: "POST", path: `${this.base}/timeout`, body: { timeoutSec }, retry: "safe" });
  }
  async pause() {
    await this.router.request({ method: "POST", path: `${this.base}/pause`, retry: "never" });
  }
  async resume() {
    await this.router.request({ method: "POST", path: `${this.base}/resume`, retry: "never" });
  }
  kill() {
    return this.router.kill(this.id);
  }
};
async function connectRouter(opts = {}) {
  return new RemoteRouter(opts);
}

// src/actions.ts
import { EOL } from "node:os";
function input(env, name) {
  const v = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`]?.trim();
  return v ? v : void 0;
}
var getState = (env, key) => env[`STATE_${key}`] ?? "";
var escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
var Commands = class {
  constructor(out = process.stdout) {
    this.out = out;
  }
  out;
  /** Hides `secret` in every later log line, each line of a multi-line one too. */
  mask(secret) {
    if (!secret) return;
    for (const line of secret.split(/\r?\n/)) if (line.trim()) this.out.write(`::add-mask::${escapeData(line)}${EOL}`);
  }
  info(s) {
    this.out.write(`${s}${EOL}`);
  }
  warning(s) {
    this.out.write(`::warning::${escapeData(s)}${EOL}`);
  }
  error(s) {
    this.out.write(`::error::${escapeData(s)}${EOL}`);
  }
  group(title) {
    this.out.write(`::group::${escapeData(title)}${EOL}`);
  }
  endGroup() {
    this.out.write(`::endgroup::${EOL}`);
  }
};

// src/inputs.ts
var DEFAULT_ROUTER_URL = "https://mcp.sandboxrouting.com";

// src/setup.ts
var STATE_INSTANCE = "instance";
var STATE_CLEANUP = "cleanup";
async function setupPostStep(deps) {
  const { env } = deps;
  const cmd = new Commands(deps.stdout ?? process.stdout);
  const instance = getState(env, STATE_INSTANCE);
  if (!instance || getState(env, STATE_CLEANUP) === "false") return;
  const token = input(env, "router-key") ?? (env["SBR_TOKEN"] || void 0);
  const router = await connectRouter({ url: input(env, "router-url") ?? DEFAULT_ROUTER_URL, token, env, ...deps.fetch ? { fetch: deps.fetch } : {} });
  let left;
  try {
    left = (await router.list()).filter((s) => s.metadata["github.job_instance"] === instance);
  } catch (raw) {
    cmd.warning(`couldn't list this job's sandboxes; their timeouts or the router's sweep will stop them: ${classify(raw).message}`);
    return;
  }
  for (const s of left) {
    await router.kill(s.id).then(
      () => cmd.info(`killed ${s.id} (${s.provider})`),
      (raw) => cmd.warning(`couldn't kill ${s.id}: ${classify(raw).message}`)
    );
  }
}

// src/entry/setup-post.ts
setupPostStep({ env: process.env }).catch((err) => process.stdout.write(`::warning::${String(err?.message ?? err).replace(/\n/g, "%0A")}
`));
