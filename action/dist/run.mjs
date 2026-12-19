import { createRequire as __sbrCreateRequire } from "node:module"; const require = __sbrCreateRequire(import.meta.url);

// src/run.ts
import { join, resolve } from "node:path";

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

// ../src/client/transfer.ts
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";

// ../src/core/secrets/index.ts
import { AsyncLocalStorage } from "node:async_hooks";
var agentCall = new AsyncLocalStorage();

// ../src/core/sandbox.ts
var shellQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
var WRITE_CHUNK = 48 * 1024;

// ../src/client/transfer.ts
var sha256 = (b) => createHash("sha256").update(b).digest("hex");
function local(cmd, args, opts = {}) {
  return new Promise((resolve2, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let err = "";
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err += b.toString());
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve2(Buffer.concat(out)) : reject(new Error(`${cmd} ${args[0] ?? ""} exited ${code}: ${err.trim()}`)));
    child.stdin.end(opts.input);
  });
}
async function filesOf(dir) {
  try {
    return await local("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: dir });
  } catch {
    return void 0;
  }
}
var boxPath = (p) => p.startsWith("/") ? shellQuote(p) : `"$HOME"/${shellQuote(p)}`;
async function must(sbx, command, what) {
  const r = await sbx.commands.run(command);
  if (r.exitCode !== 0) throw new SandboxRouterError("transient", `${what} failed in ${sbx.id} (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-500)}`, sbx.provider);
  return r.stdout;
}
var SHA_CMD = `if command -v sha256sum >/dev/null 2>&1; then sha256sum; elif command -v shasum >/dev/null 2>&1; then shasum -a 256; else echo unchecked; fi`;
async function pushDir(sbx, dir, opts = {}) {
  const list = await filesOf(dir);
  const archive = list ? await local("tar", ["-czf", "-", "--null", "-T", "-"], { cwd: dir, input: list }) : await local("tar", ["-czf", "-", "."], { cwd: dir });
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  if (archive.byteLength > max) throw new SandboxRouterError("invalid", `${dir} packs to ${archive.byteLength} bytes, over the ${max}-byte limit`);
  return pushArchive(sbx, archive, opts);
}
async function pushArchive(sbx, archive, opts = {}) {
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  if (archive.byteLength > max) throw new SandboxRouterError("invalid", `the archive is ${archive.byteLength} bytes, over the ${max}-byte limit`);
  const size = opts.partBytes ?? MAX_BODY_BYTES;
  const scratch = `/tmp/sbr-xfer/${randomBytes(6).toString("hex")}`;
  const parts = Math.max(1, Math.ceil(archive.byteLength / size));
  const strip = opts.stripComponents ? ` --strip-components=${Math.floor(opts.stripComponents)}` : "";
  try {
    for (let i = 0; i < parts; i++) {
      await sbx.files.write(`${scratch}/part-${String(i).padStart(4, "0")}`, archive.subarray(i * size, (i + 1) * size));
    }
    const dest = boxPath(opts.to ?? "work");
    const sum = sha256(archive);
    await must(
      sbx,
      `set -e; cd ${shellQuote(scratch)}; cat part-* > all.tgz; got=$(${SHA_CMD} < all.tgz | cut -d' ' -f1); if [ "$got" != unchecked ] && [ "$got" != ${sum} ]; then echo "archive arrived corrupt (sha256 $got)" >&2; exit 1; fi; mkdir -p ${dest}; tar -xzf all.tgz -C ${dest}${strip}`,
      "unpacking the upload"
    );
  } finally {
    await sbx.commands.run(`rm -rf ${shellQuote(scratch)}`).catch(() => void 0);
  }
  return { bytes: archive.byteLength, parts };
}
async function pullPaths(sbx, paths, outDir, opts = {}) {
  if (!paths.length) throw new SandboxRouterError("invalid", "name at least one path to pull");
  const size = opts.partBytes ?? MAX_BODY_BYTES;
  const max = opts.maxBytes ?? 512 * 1024 * 1024;
  const scratch = `/tmp/sbr-xfer/${randomBytes(6).toString("hex")}`;
  const patterns = paths.map((p) => p.replace(/[^A-Za-z0-9_.\-/*?[\]]/g, (c) => `\\${c}`)).join(" ");
  try {
    const listing = await must(
      sbx,
      `set -e; mkdir -p ${shellQuote(scratch)}; cd ${boxPath(opts.from ?? "work")} 2>/dev/null || { echo none; exit 0; }; set -- ; for p in ${patterns}; do [ -e "$p" ] && set -- "$@" "$p"; done; if [ $# -eq 0 ]; then echo none; exit 0; fi; tar -czf ${shellQuote(`${scratch}/all.tgz`)} -- "$@"; cd ${shellQuote(scratch)}; wc -c < all.tgz; ${SHA_CMD} < all.tgz | cut -d' ' -f1; split -b ${size} -a 4 all.tgz part-; ls part-*`,
      "packing the files to pull"
    );
    const lines = listing.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines[0] === "none") return { bytes: 0, parts: 0 };
    const [bytesLine, sum, ...names] = lines;
    const bytes = Number(bytesLine);
    if (!(bytes <= max)) throw new SandboxRouterError("invalid", `the files to pull pack to ${bytesLine} bytes, over the ${max}-byte limit`);
    const chunks = [];
    for (const name of names) chunks.push(await sbx.files.readBytes(`${scratch}/${name}`));
    const archive = Buffer.concat(chunks);
    if (sum !== "unchecked" && sha256(archive) !== sum) throw new SandboxRouterError("transient", `the files pulled from ${sbx.id} arrived corrupt`, sbx.provider);
    await mkdir(outDir, { recursive: true });
    await local("tar", ["-xzf", "-", "-C", outDir], { input: archive });
    return { bytes: archive.byteLength, parts: names.length };
  } finally {
    await sbx.commands.run(`rm -rf ${shellQuote(scratch)}`).catch(() => void 0);
  }
}

// src/actions.ts
import { appendFileSync } from "node:fs";
import { randomBytes as randomBytes2 } from "node:crypto";
import { EOL } from "node:os";
function input(env, name) {
  const v = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`]?.trim();
  return v ? v : void 0;
}
function boolInput(env, name, def) {
  const v = input(env, name);
  if (v === void 0) return def;
  if (/^(true|yes|1)$/i.test(v)) return true;
  if (/^(false|no|0)$/i.test(v)) return false;
  throw new Error(`input ${name} must be true or false, not ${JSON.stringify(v)}`);
}
function listInput(env, name) {
  return (input(env, name) ?? "").split(/\r?\n|,/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
}
function appendKeyValue(env, fileVar, key, value) {
  const file = env[fileVar];
  if (!file) throw new Error(`${fileVar} isn't set: is this running in GitHub Actions?`);
  let delimiter;
  do
    delimiter = `sbr_${randomBytes2(8).toString("hex")}`;
  while (value.includes(delimiter));
  appendFileSync(file, `${key}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`);
}
var setOutput = (env, key, value) => appendKeyValue(env, "GITHUB_OUTPUT", key, value);
var saveState = (env, key, value) => appendKeyValue(env, "GITHUB_STATE", key, value);
var getState = (env, key) => env[`STATE_${key}`] ?? "";
function appendSummary(env, markdown) {
  const file = env["GITHUB_STEP_SUMMARY"];
  if (file) appendFileSync(file, markdown.endsWith("\n") ? markdown : `${markdown}
`);
}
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
var CAPABILITIES = ["ports", "pause", "customImage", "gpu", "snapshot", "fileList", "extendTimeout"];
var ISOLATIONS = ["container", "gvisor", "microvm", "vm"];
function num(env, name) {
  const v = input(env, name);
  if (v === void 0) return void 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`input ${name} must be a positive number, not ${JSON.stringify(v)}`);
  return n;
}
function pairs(env, name) {
  const lines = listInput(env, name);
  if (!lines.length) return void 0;
  const out = {};
  for (const line of lines) {
    const i = line.indexOf("=");
    if (i < 1) throw new Error(`input ${name}: expected KEY=VALUE, got a line without "="`);
    out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}
function envPairs(env) {
  const out = {};
  for (const raw of (input(env, "env") ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) throw new Error('input env: expected KEY=VALUE, got a line without "="');
    const key = line.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`input env: ${JSON.stringify(key)} isn't a variable name`);
    out[key] = line.slice(i + 1);
  }
  return out;
}
function readRunInputs(env) {
  const script = input(env, "run");
  if (!script) throw new Error("input run is required: the commands to run in the sandbox");
  const needs = listInput(env, "needs");
  for (const n of needs) if (!CAPABILITIES.includes(n)) throw new Error(`input needs: ${n} isn't one of ${CAPABILITIES.join(", ")}`);
  const minIsolation = input(env, "min-isolation");
  if (minIsolation && !ISOLATIONS.includes(minIsolation)) throw new Error(`input min-isolation must be one of ${ISOLATIONS.join(", ")}`);
  const workspace = input(env, "workspace") ?? "upload";
  if (!["upload", "clone", "none"].includes(workspace)) throw new Error("input workspace must be upload, clone or none");
  const list = (name) => {
    const l = listInput(env, name);
    return l.length ? l : void 0;
  };
  const environment = input(env, "environment");
  if (environment !== void 0 && !/^[a-z0-9][a-z0-9-]{0,63}(@[0-9a-z]+)?$/.test(environment)) throw new Error(`input environment must be an environment's name (or name@version), not ${JSON.stringify(environment)}`);
  const spec = {
    environment,
    image: input(env, "image"),
    template: pairs(env, "template"),
    cpu: num(env, "cpu"),
    memoryMiB: num(env, "memory"),
    timeoutSec: num(env, "timeout"),
    providers: list("providers"),
    exclude: list("exclude"),
    prefer: list("prefer"),
    avoid: list("avoid"),
    strategy: input(env, "strategy"),
    needs: needs.length ? needs : void 0,
    minIsolation,
    execTimeoutSec: num(env, "exec-timeout")
  };
  return {
    script,
    routerUrl: input(env, "router-url") ?? DEFAULT_ROUTER_URL,
    token: input(env, "router-key") ?? (env["SBR_TOKEN"] || void 0),
    spec: Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== void 0)),
    env: envPairs(env),
    workspace,
    workspacePath: input(env, "workspace-path") ?? env["GITHUB_WORKSPACE"] ?? process.cwd(),
    workingDirectory: input(env, "working-directory") ?? "work",
    artifacts: listInput(env, "artifacts"),
    artifactsPath: input(env, "artifacts-path") ?? "sbr-artifacts",
    keep: boolInput(env, "keep", false)
  };
}

// src/run.ts
var STATE_SANDBOXES = "sandboxes";
var STATE_KEEP = "keep";
var boxDir = (p) => p.startsWith("/") ? shellQuote(p) : `"$HOME"/${shellQuote(p)}`;
function routeTable(route) {
  if (!route.length) return "";
  const rows = route.map((a) => `| ${a.provider} | ${a.outcome}${a.lane ? ` (${a.lane})` : ""} | ${(a.detail ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160)} |`);
  return ["", "| Provider | Outcome | Why |", "| --- | --- | --- |", ...rows, ""].join("\n");
}
async function runStep(deps) {
  const { env } = deps;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cmd = new Commands(stdout);
  let inputs;
  try {
    inputs = readRunInputs(env);
  } catch (err) {
    cmd.error(err.message);
    return 1;
  }
  cmd.mask(inputs.token);
  for (const v of Object.values(inputs.env)) cmd.mask(v);
  if (!inputs.token) cmd.warning("no router-key input and no SBR_TOKEN: the router will refuse unless it takes anonymous calls");
  const router = await connectRouter({ url: inputs.routerUrl, token: inputs.token, env, ...deps.fetch ? { fetch: deps.fetch } : {} });
  const started = Date.now();
  let sbx;
  try {
    sbx = await router.create(inputs.spec);
  } catch (raw) {
    const err = raw instanceof NoProviderAvailableError ? raw : classify(raw);
    cmd.error(`no sandbox: ${err.message}`);
    appendSummary(env, `### sandboxrouting

No sandbox could be created: ${err.message.split("\n")[0]}
${raw instanceof NoProviderAvailableError ? routeTable(raw.attempts) : ""}`);
    return 1;
  }
  saveState(env, STATE_SANDBOXES, [getState(env, STATE_SANDBOXES), sbx.id].filter(Boolean).join(","));
  saveState(env, STATE_KEEP, String(inputs.keep));
  setOutput(env, "sandbox-id", sbx.id);
  setOutput(env, "provider", sbx.provider);
  setOutput(env, "route", JSON.stringify(sbx.route));
  cmd.info(`sandbox ${sbx.id} on ${sbx.provider}${sbx.route.at(-1)?.lane ? ` (${sbx.route.at(-1).lane})` : ""}`);
  let exitCode = 1;
  let failure;
  try {
    const dir = inputs.workingDirectory;
    if (inputs.workspace === "upload") {
      cmd.group(`Upload ${inputs.workspacePath}`);
      const sent = await pushDir(sbx, inputs.workspacePath, { to: dir });
      cmd.info(`${sent.bytes} bytes in ${sent.parts} part${sent.parts === 1 ? "" : "s"}`);
      cmd.endGroup();
    } else if (inputs.workspace === "clone") {
      const repo = env["GITHUB_REPOSITORY"];
      const sha = env["GITHUB_SHA"];
      if (!repo || !sha) throw new Error("workspace: clone needs GITHUB_REPOSITORY and GITHUB_SHA");
      const url = `${env["GITHUB_SERVER_URL"] ?? "https://github.com"}/${repo}.git`;
      cmd.group(`Clone ${repo}@${sha.slice(0, 12)} in the sandbox`);
      const r2 = await sbx.commands.run(`git clone --quiet --filter=blob:none ${shellQuote(url)} ${boxDir(dir)} && git -C ${boxDir(dir)} checkout --quiet ${shellQuote(sha)}`, {
        onStdout: (d) => stdout.write(d),
        onStderr: (d) => stderr.write(d)
      });
      cmd.endGroup();
      if (r2.exitCode !== 0) throw new Error(`git clone exited ${r2.exitCode} (the image needs git, and the repository must be public)`);
    }
    const r = await sbx.commands.run(`mkdir -p ${boxDir(dir)} && cd ${boxDir(dir)} && exec sh -e -c ${shellQuote(inputs.script)}`, {
      env: inputs.env,
      onStdout: (d) => stdout.write(d),
      onStderr: (d) => stderr.write(d)
    });
    exitCode = r.exitCode;
    if (exitCode !== 0) failure = `the script exited ${exitCode}`;
  } catch (raw) {
    failure = classify(raw).message;
  }
  if (inputs.artifacts.length) {
    try {
      const out = resolve(env["GITHUB_WORKSPACE"] ?? process.cwd(), inputs.artifactsPath);
      const got = await pullPaths(sbx, inputs.artifacts, out, { from: inputs.workingDirectory });
      cmd.info(got.bytes ? `artifacts: ${got.bytes} bytes into ${join(inputs.artifactsPath)}` : `artifacts: nothing matched ${inputs.artifacts.join(", ")}`);
    } catch (raw) {
      cmd.warning(`couldn't pull the artifacts: ${classify(raw).message}`);
    }
  }
  if (!inputs.keep) await sbx.kill().catch((raw) => cmd.warning(`couldn't kill ${sbx.id} (the post step tries again): ${classify(raw).message}`));
  const view = await sbx.info().catch(() => void 0);
  const seconds = Math.round((Date.now() - started) / 1e3);
  setOutput(env, "exit-code", String(exitCode));
  setOutput(env, "duration-sec", String(seconds));
  if (view) setOutput(env, "cost-usd", view.costUsd.toFixed(6));
  appendSummary(
    env,
    [
      `### sandboxrouting: ${failure ? `failed (${failure})` : "passed"}`,
      "",
      `Ran on **${sbx.provider}** (\`${sbx.id}\`) for ${seconds} s${view ? `, about $${view.costUsd.toFixed(4)} at list price` : ""}${inputs.keep ? "; kept running" : ""}.`,
      routeTable(sbx.route)
    ].join("\n")
  );
  if (failure) {
    cmd.error(failure);
    return exitCode === 0 ? 1 : exitCode;
  }
  return 0;
}

// src/entry/run.ts
runStep({ env: process.env }).then(
  (code) => process.exitCode = code,
  (err) => {
    process.stdout.write(`::error::${String(err?.message ?? err).replace(/\n/g, "%0A")}
`);
    process.exitCode = 1;
  }
);
