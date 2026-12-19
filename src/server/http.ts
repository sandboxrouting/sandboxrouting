// REST API: one HTTP front for every provider, shaped like the providers' own sandbox APIs
// (and openci's). JSON in and out; bearer token when `serverToken` is set.
//
// The contract is docs/rest.md, pinned by test/rest-contract.test.ts. A change to a part it marks
// stable needs the hub's owner to agree: a client in another repo depends on it.
//
//   GET    /v1/providers                     free-tier status, availability, health, capabilities
//   GET    /v1/strategies                    [{name, description, active}]
//   POST   /v1/route[?compare=1]             dry run: the ranked plan for a spec (+ `strategy`);
//                                            compare=1: {[strategy]: plan} under every strategy
//   GET    /v1/secrets[?vault=&item=]        1Password vaults, a vault's items, or an item's fields: names and
//                                            op:// references, never values (needs secrets.onepassword.allow)
//   POST   /v1/sandboxes                     SandboxSpec → 201, sandbox (+ route); env values may be op:// references.
//                                            With an Idempotency-Key header, a retry returns the sandbox that key made: 200, route []
//   GET    /v1/sandboxes[?all=1][&metadata.<key>=<value>]...
//                                            list; each metadata.<key> must match exactly (all of them)
//   GET    /v1/sandboxes/{id}                one
//   DELETE /v1/sandboxes/{id}                kill
//   POST   /v1/sandboxes/{id}/exec           {command, cwd?, env?, timeoutSec?} → {stdout, stderr, exitCode};
//                                            with accept: application/x-ndjson, streamed (see EXEC STREAM below)
//   GET    /v1/sandboxes/{id}/files?path=    file bytes
//   PUT    /v1/sandboxes/{id}/files?path=    write bytes
//   GET    /v1/sandboxes/{id}/files/list?path=
//   GET    /v1/sandboxes/{id}/url?port=      {url}
//   POST   /v1/sandboxes/{id}/timeout        {timeoutSec}
//   POST   /v1/sandboxes/{id}/pause | /resume
//   POST   /v1/sandboxes/{id}/move           {workdir?, spec?} → 201, the new sandbox (+ route); the old one is killed
//   POST   /v1/sandboxes/{id}/network        {environment} or {network}, widen? → 200 {id, provider, network}: the running box
//                                            switched to that environment's network (or that policy) live; widening
//                                            only with config environments.restWrites, else 400 (not stable yet)
//   POST   /v1/jobs[?wait=1]                 JobSpec → 202 and the job once this server has claimed it (it
//                                            drives it on); wait=1: 200 and the job once it has ended
//   GET    /v1/jobs[?all=1]                  unfinished jobs (all with all=1)
//   GET    /v1/jobs/{id}                     one
//   POST   /v1/jobs/{id}/resume              202 once claimed and driven here; 409 and the job while another
//                                            runner holds it; 200 and the job if it already ended
//   POST   /v1/jobs/{id}/cancel              the job after cancelling (one that already ended, as it ended)
//   GET    /v1/jobs/{id}/workspace           latest workspace archive (application/gzip)
//   POST   /v1/sweep                         reconcile with providers and jobs → {sandboxes, jobs}
//   GET    /v1/environments                  [{name, version, hash, description?}]: every environment's current version
//   GET    /v1/environments/{name}[?version=] {name, version, hash, spec}: the definition (references as references);
//                                            {name} may also be name@version. 404 when there is no such one
//   POST   /v1/environments/{name}/plan      {spec?} → {name, version, hash, providers: [{provider, plan, skipped?}], route}
//   PUT    /v1/environments/{name}           {spec, baseVersion} → 201 the new version (compare-and-set: baseVersion is the
//                                            version the change was made from, null for a new one; 409 {current} when stale)
//   DELETE /v1/environments/{name}[?baseVersion=] → {name, deleted: true}; 404 when there is none, 409 when stale
//   GET    /v1/environments/{name}/draft     the draft an MCP client proposed, waiting for a person; 404 when none
//   POST   /v1/environments/{name}/promote   {draft?} → 200 {name, version, hash, spec, was, widens}: the draft made current
//                                            (draft: its hash, the one reviewed; 409 {current} when replaced since)
//                                            (PUT, DELETE and promote only with config environments.restWrites; else 405)
//   GET    /v1/environments/checks[?provider=&environment=]
//                                            the latest recorded `sbr environment check` result per provider and
//                                            facet (not stable yet; shadows GET of an environment named "checks")
//   GET    /v1/environments/{ref}/builds     the environment's prepared builds (not stable yet)
//   POST   /v1/environments/{ref}/prepare    {providers?, wait?} → 202 and the report (builds queued); wait: 200
//                                            once they have run (not stable yet)
//   POST   /v1/environments/{ref}/check      {providers?, record?} → 200 the check's report (`sbr environment check`):
//                                            a box per provider, probed, killed, each result recorded unless
//                                            record: false. Only with config environments.restWrites, else 405
//                                            (it makes boxes and writes results routing reads); not stable yet
//
// An answer about one sandbox the server reached (GET /v1/sandboxes/{id}, timeout, pause, resume)
// carries `warnings` when `connect` found something wrong that doesn't stop the box working.

import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { checkCallerSpec, checkCallerVersion, type SandboxRouter } from "../core/router.js";
import { classify, NoProviderAvailableError, SandboxRouterError, type ErrorKind } from "../core/errors.js";
import type { JobManagerApi, JobRunOptions, JobSpec, JobView } from "../core/jobs/types.js";
import type { SandboxSpec } from "../core/types.js";
import { widenings } from "../core/environments/diff.js";
import type { NetworkPolicy } from "../core/environments/types.js";

const STATUS: Record<ErrorKind, number> = {
  quota: 402,
  rate_limit: 429,
  auth: 502, // a provider's credentials are wrong: the router's problem, not the caller's
  not_found: 404,
  unsupported: 501,
  invalid: 400,
  conflict: 409,
  transient: 502,
};

/** Seconds a create that answered 409 (the same key's first create is still running) should wait. */
const CREATE_RETRY_AFTER_SEC = 2;

async function body(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function json<T>(req: IncomingMessage): Promise<T> {
  const raw = await body(req);
  if (!raw.length) return {} as T;
  try {
    return JSON.parse(raw.toString("utf8")) as T;
  } catch {
    throw Object.assign(new Error("body is not JSON"), { status: 400 });
  }
}

function send(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * EXEC STREAM. With `accept: application/x-ndjson`, exec answers 200 at once and writes one JSON
 * object per line while the command runs:
 *
 *   {"t":"out","d":"…"}   stdout       {"t":"err","d":"…"}   stderr       {"t":"hb"}   every 15 s
 *
 * and ends with exactly one of {"t":"exit","code":n} or {"t":"error","kind":"…","message":"…"}.
 * A stream that ends without one of those two lines was cut off: the command's outcome is unknown.
 * When the client goes away the command runs on; only the writing stops.
 */
export type ExecStreamLine =
  | { t: "out" | "err"; d: string }
  | { t: "hb" }
  | { t: "exit"; code: number }
  | { t: "error"; kind: ErrorKind | "internal"; message: string; provider?: string };

export const EXEC_STREAM_TYPE = "application/x-ndjson";
const HEARTBEAT_MS = 15_000;

async function execStream(
  res: ServerResponse,
  run: (onOut: (d: string) => void, onErr: (d: string) => void) => Promise<{ exitCode: number }>,
  heartbeatMs = HEARTBEAT_MS,
): Promise<void> {
  res.writeHead(200, { "content-type": EXEC_STREAM_TYPE, "cache-control": "no-store", "x-accel-buffering": "no" });
  const write = (line: ExecStreamLine) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(line)}\n`);
  };
  const beat = setInterval(() => write({ t: "hb" }), heartbeatMs);
  try {
    const r = await run(
      (d) => d && write({ t: "out", d }),
      (d) => d && write({ t: "err", d }),
    );
    write({ t: "exit", code: r.exitCode });
  } catch (raw) {
    const err = classify(raw);
    write({ t: "error", kind: err.kind, message: err.message, ...(err.provider ? { provider: err.provider } : {}) });
  } finally {
    clearInterval(beat);
    res.end();
  }
}

/**
 * `metadata.<key>=<value>` query parameters, repeatable, all of which must match: the filter, or
 * undefined for none, or "none" when one key is given two different values.
 */
function metadataFilter(params: URLSearchParams): Record<string, string> | "none" | undefined {
  // A Map, so a key such as __proto__ is a key like any other.
  const filter = new Map<string, string>();
  for (const [name, value] of params) {
    if (!name.startsWith("metadata.")) continue;
    const key = name.slice("metadata.".length);
    if (!key) throw new SandboxRouterError("invalid", "a metadata filter needs a key: metadata.<key>=<value>");
    if (filter.has(key) && filter.get(key) !== value) return "none";
    filter.set(key, value);
  }
  return filter.size ? Object.fromEntries(filter) : undefined;
}

/** A sandbox object with `warnings` when there are any (docs/rest.md: optional, never empty). */
function withWarnings<T extends object>(view: T | undefined, warnings: string[]): T | undefined {
  return view && warnings.length ? { ...view, warnings } : view;
}

/** The Idempotency-Key header, if the request sent one. */
function idempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers["idempotency-key"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v === undefined || v === "" ? undefined : v;
}

/** A spec from the request body: an object whose metadata stays out of the router's namespace. */
function callerSpec<T>(spec: T): T {
  if (spec !== undefined && (spec === null || typeof spec !== "object" || Array.isArray(spec))) throw new SandboxRouterError("invalid", "the spec must be an object");
  checkCallerSpec(spec);
  return spec;
}

type Started = { claimed: JobView } | { ended: JobView };

/**
 * Starts driving a job in this process. `first` settles as soon as this process holds the job,
 * or with how it ended when there was nothing to claim, or with whatever stopped it before a
 * claim (an invalid request, an unknown job, another runner's live lease). `done` is the drive.
 */
function start(go: (opts: JobRunOptions) => Promise<JobView>): { first: Promise<Started>; done: Promise<JobView> } {
  let done!: Promise<JobView>;
  const first = new Promise<Started>((resolve, reject) => {
    done = go({ onClaimed: (job) => resolve({ claimed: job }) });
    done.then((job) => resolve({ ended: job }), reject);
  });
  return { first, done };
}

/** The drive goes on after the answer; nobody waits for it, so its failures go to stderr. */
function inBackground(id: string, done: Promise<JobView>): void {
  done.catch((raw) => console.error(`[sbr] job ${id}: ${classify(raw).message}`));
}

/** Another runner holds the job: 409 with where it stands now. Anything else goes to the error handler. */
async function conflictOr(res: ServerResponse, jobs: JobManagerApi, id: string, raw: unknown): Promise<void> {
  const err = classify(raw);
  if (err.kind !== "conflict") throw raw;
  send(res, 409, { error: err.message, kind: err.kind, job: await jobs.get(id) });
}

/** /v1/environments: reads and plans always; writes only when config `environments.restWrites` says so. */
async function environments(router: SandboxRouter, req: IncomingMessage, res: ServerResponse, url: URL, method: string, ref: string | undefined, sub: string | undefined): Promise<void> {
  const api = router.environments;
  if (!ref) {
    if (method === "GET") return send(res, 200, await api.list());
    return send(res, 404, { error: "not found" });
  }
  if (sub === "plan" && method === "POST") {
    const b = await json<{ spec?: SandboxSpec }>(req);
    if (!b || typeof b !== "object" || Array.isArray(b)) return send(res, 400, { error: "the body is {spec?}" });
    const spec = b.spec === undefined ? {} : callerSpec(b.spec);
    if (spec.environment !== undefined) throw new SandboxRouterError("invalid", "spec.environment: the environment is the one in the path");
    return send(res, 200, await api.plan(ref, spec));
  }
  if (sub === "draft" && method === "GET") {
    const d = await api.draft(ref);
    return d ? send(res, 200, d) : send(res, 404, { error: `environment ${ref} has no draft` });
  }
  const promote = sub === "promote" && method === "POST";
  if (sub && !promote) return send(res, 404, { error: "not found" });
  if (method === "GET") {
    const version = url.searchParams.get("version");
    if (version !== null && ref.includes("@")) throw new SandboxRouterError("invalid", "give the version once: in the path (name@version) or as ?version=");
    const full = version === null ? ref : `${ref}@${version}`;
    const v = await api.get(full);
    return v ? send(res, 200, v) : send(res, 404, { error: `environment ${JSON.stringify(full)} not found` });
  }
  if (method !== "PUT" && method !== "DELETE" && !promote) return send(res, 404, { error: "not found" });
  if (!router.config.environments.restWrites) {
    return send(
      res,
      405,
      { error: "this router doesn't take writes to environments over REST (config environments.restWrites is off): its definitions are files on the router's own machine, changed there, or turn environments.restWrites on in its config", kind: "unsupported" },
      promote ? {} : { allow: "GET" },
    );
  }
  if (promote) {
    const b = await json<{ draft?: unknown }>(req);
    if (b !== undefined && (!b || typeof b !== "object" || Array.isArray(b))) return send(res, 400, { error: "the body is {draft?}" });
    if (b?.draft !== undefined && typeof b.draft !== "string") return send(res, 400, { error: "draft is the hash of the draft you reviewed" });
    const reviewed = b?.draft as string | undefined;
    const current = await api.get(ref);
    const saved = await conflictBody(res, () => api.promote(ref, reviewed === undefined ? {} : { draft: reviewed }));
    if (saved === undefined) return;
    // What the promoted version allows that the one before didn't, as the person promoting should see.
    return send(res, 200, { ...saved, was: current?.version ?? null, widens: widenings(current?.spec, saved.spec) });
  }
  if (method === "DELETE") {
    const base = url.searchParams.get("baseVersion") ?? undefined;
    const deleted = await conflictBody(res, () => api.delete(ref, base === undefined ? {} : { baseVersion: base }));
    if (deleted === undefined) return;
    return deleted ? send(res, 200, { name: ref, deleted: true }) : send(res, 404, { error: `environment ${JSON.stringify(ref)} not found` });
  }
  const b = await json<{ spec?: unknown; baseVersion?: unknown }>(req);
  if (!b || typeof b !== "object" || Array.isArray(b) || b.spec === undefined) return send(res, 400, { error: "the body is {spec, baseVersion}" });
  if (b.baseVersion !== undefined && b.baseVersion !== null && typeof b.baseVersion !== "string") return send(res, 400, { error: "baseVersion is the version the change was made from, or null for a new environment" });
  const saved = await conflictBody(res, () => api.save(ref, b.spec, { baseVersion: (b.baseVersion as string | null | undefined) ?? null }));
  if (saved !== undefined) send(res, 201, saved);
}

/** Runs a compare-and-set write: a conflict answers 409 with the current version (undefined is returned); anything else goes to the error handler. */
async function conflictBody<T>(res: ServerResponse, write: () => Promise<T>): Promise<T | undefined> {
  try {
    return await write();
  } catch (raw) {
    if (!(raw instanceof SandboxRouterError) || raw.kind !== "conflict") throw raw;
    send(res, 409, { error: raw.message, kind: raw.kind, current: (raw as { current?: string | null }).current ?? null });
    return undefined;
  }
}

export interface HandleOptions {
  /**
   * Jobs keep driving after the request that started them returns, so they need a process that
   * lives on. false: /v1/jobs answers 404 and /v1/sweep leaves jobs alone (the hosted router,
   * which builds a router per request). Default true.
   */
  jobs?: boolean;
  /** How often a streamed exec writes a heartbeat line. Default 15 s; tests shorten it. */
  heartbeatMs?: number;
}

export function createServer(router: SandboxRouter, opts: HandleOptions = {}): Server {
  return createHttpServer(async (req, res) => {
    if (!authorized(req, router.config.serverToken)) return send(res, 401, { error: "unauthorized" });
    await handleRequest(router, req, res, opts);
  });
}

/**
 * Answers one REST request with `router`. The caller has already decided who may call: the local
 * server checks `serverToken`; the hosted router checks the account's key and builds its router.
 */
export async function handleRequest(router: SandboxRouter, req: IncomingMessage, res: ServerResponse, opts: HandleOptions = {}): Promise<void> {
  const withJobs = opts.jobs !== false;
  const streamOpts = { heartbeatMs: opts.heartbeatMs ?? HEARTBEAT_MS };
  const jobs = (): JobManagerApi => router.jobs;
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";
    if (parts[0] !== "v1") return send(res, 404, { error: "not found" });
    const [, resource, id, sub, subsub] = parts;

    if (resource === "health") return send(res, 200, { ok: true });
    if (resource === "providers" && method === "GET") {
      return send(res, 200, await router.status({ refreshUsage: url.searchParams.get("refresh") === "1" }));
    }
    if (resource === "strategies" && method === "GET") return send(res, 200, await router.listStrategies());
    if (resource === "secrets" && method === "GET" && !id) {
      if (!router.secrets.configured) return send(res, 404, { error: "secret references aren't turned on here" });
      const vault = url.searchParams.get("vault") ?? undefined;
      const item = url.searchParams.get("item") ?? undefined;
      if (item && !vault) return send(res, 400, { error: "item needs vault" });
      return send(res, 200, await router.secrets.list({ ...(vault ? { vault } : {}), ...(item ? { item } : {}) }));
    }
    if (resource === "route" && method === "POST") {
      const spec = callerSpec(await json<SandboxSpec>(req));
      return send(res, 200, url.searchParams.get("compare") === "1" ? await router.planAll(spec) : await router.plan(spec));
    }
    if (resource === "sweep" && method === "POST") {
      const sandboxes = await router.sweep({ remote: true });
      if (!withJobs) return send(res, 200, { sandboxes });
      // This server lives on, so it can drive orphaned jobs itself.
      return send(res, 200, { sandboxes, jobs: await jobs().sweep({ resumeOrphans: true }) });
    }

    // Recorded check results (docs/environments.md, "Checking it"): not part of the stable contract yet.
    if (resource === "environments" && id === "checks" && !sub && method === "GET") {
      const provider = url.searchParams.get("provider");
      const environment = url.searchParams.get("environment");
      return send(res, 200, await router.environments.checks({ ...(provider ? { provider } : {}), ...(environment ? { environment } : {}) }));
    }
    // Preparation (docs/environments.md): not part of the stable contract yet.
    if (resource === "environments" && id && !subsub && (sub === "builds" || sub === "prepare")) {
      if (sub === "builds" && method === "GET") return send(res, 200, await router.environments.builds(id));
      if (sub === "prepare" && method === "POST") {
        const b = await json<{ providers?: unknown; wait?: unknown }>(req);
        if (b.providers !== undefined && !(Array.isArray(b.providers) && b.providers.every((x) => typeof x === "string"))) return send(res, 400, { error: "providers must be a list of provider ids" });
        const wait = b.wait === true;
        const report = await router.environments.prepare(id, { ...(b.providers ? { providers: b.providers as string[] } : {}), wait });
        return send(res, wait ? 200 : 202, report);
      }
    }
    // Checking (docs/environments.md, "Checking it"): not part of the stable contract yet.
    if (resource === "environments" && id && sub === "check" && !subsub && method === "POST") {
      // It makes a box per provider and records results routing reads: as a write, a person's call.
      if (!router.config.environments.restWrites) {
        return send(res, 405, { error: "this router doesn't run environment checks over REST (config environments.restWrites is off): run sbr environment check on the router's own machine, or turn environments.restWrites on in its config", kind: "unsupported" });
      }
      const b = await json<{ providers?: unknown; record?: unknown }>(req);
      if (!b || typeof b !== "object" || Array.isArray(b)) return send(res, 400, { error: "the body is {providers?, record?}" });
      if (b.providers !== undefined && !(Array.isArray(b.providers) && b.providers.every((x) => typeof x === "string"))) return send(res, 400, { error: "providers must be a list of provider ids" });
      if (b.record !== undefined && typeof b.record !== "boolean") return send(res, 400, { error: "record is true or false" });
      await checkCallerVersion(router, id);
      return send(res, 200, await router.environments.check(id, { ...(b.providers ? { providers: b.providers as string[] } : {}), ...(b.record === false ? { record: false } : {}) }));
    }
    if (resource === "environments") return await environments(router, req, res, url, method, id, sub);

    if (resource === "sandboxes") {
      if (!id) {
        if (method === "POST") {
          const key = idempotencyKey(req);
          const spec = callerSpec(await json<SandboxSpec>(req));
          await checkCallerVersion(router, spec.environment);
          let sbx;
          try {
            sbx = await router.create(spec, key === undefined ? {} : { idempotencyKey: key });
          } catch (raw) {
            // The first create with this key is still choosing a provider: its answer is coming.
            const err = classify(raw);
            if (err.kind !== "conflict") throw raw;
            return send(res, 409, { error: err.message, kind: err.kind, provider: err.provider }, { "retry-after": String(CREATE_RETRY_AFTER_SEC) });
          }
          return send(res, sbx.reused ? 200 : 201, { ...(await sbx.info()), route: sbx.route });
        }
        if (method === "GET") {
          const metadata = metadataFilter(url.searchParams);
          // One key asked for with two values: no sandbox can match both.
          if (metadata === "none") return send(res, 200, []);
          return send(res, 200, await router.list({ all: url.searchParams.get("all") === "1", ...(metadata ? { metadata } : {}) }));
        }
      } else {
        if (!sub && method === "GET") {
          const view = await router.get(id);
          return view ? send(res, 200, withWarnings(view, await router.sandboxWarnings(id))) : send(res, 404, { error: `no sandbox ${id}` });
        }
        if (!sub && method === "DELETE") {
          await router.kill(id);
          return send(res, 200, await router.get(id));
        }
        // Not stable yet (docs/environments.md, "Switching a box's network").
        if (sub === "network" && method === "POST") {
          const b = await json<{ environment?: unknown; network?: unknown; widen?: unknown }>(req);
          if (!b || typeof b !== "object" || Array.isArray(b) || (b.environment === undefined) === (b.network === undefined)) return send(res, 400, { error: "the body is {environment} (a name) or {network} (a policy), not both" });
          if (b.environment !== undefined && typeof b.environment !== "string") return send(res, 400, { error: "environment is a name, or name@version" });
          if (b.widen !== undefined && typeof b.widen !== "boolean") return send(res, 400, { error: "widen is true or false" });
          await checkCallerVersion(router, b.environment);
          const target = b.environment !== undefined ? { environment: b.environment as string } : { network: b.network as NetworkPolicy };
          // Widening is a person's decision: here, only where the operator lets REST edit definitions.
          const mayWiden = router.config.environments.restWrites && b.widen !== false;
          return send(res, 200, await router.switchNetwork(id, target, { mayWiden }));
        }
        // Before connect: move connects itself, and connecting twice to a provider:id would adopt it twice.
        if (sub === "move" && method === "POST") {
          const b = await json<{ workdir?: string; spec?: SandboxSpec }>(req);
          if (b.workdir !== undefined && typeof b.workdir !== "string") return send(res, 400, { error: "workdir must be a path" });
          if (b.spec !== undefined) await checkCallerVersion(router, callerSpec(b.spec).environment);
          const sbx = await router.move(id, { workdir: b.workdir, spec: b.spec === undefined ? undefined : callerSpec(b.spec) });
          return send(res, 201, { ...(await sbx.info()), route: sbx.route });
        }
        const sbx = await router.connect(id);
        const path = url.searchParams.get("path") ?? ".";
        if (sub === "exec" && method === "POST") {
          const b = await json<{ command: string; cwd?: string; env?: Record<string, string>; timeoutSec?: number }>(req);
          if (typeof b.command !== "string") return send(res, 400, { error: "command is required" });
          const opts = { cwd: b.cwd, env: b.env, timeoutSec: b.timeoutSec };
          if ((req.headers.accept ?? "").includes(EXEC_STREAM_TYPE)) {
            return await execStream(res, (onStdout, onStderr) => sbx.commands.run(b.command, { ...opts, onStdout, onStderr }), streamOpts.heartbeatMs);
          }
          return send(res, 200, await sbx.commands.run(b.command, opts));
        }
        if (sub === "files" && subsub === "list" && method === "GET") return send(res, 200, await sbx.files.list(path));
        if (sub === "files" && !subsub && method === "GET") {
          const data = await sbx.files.readBytes(path);
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length });
          res.end(data);
          return;
        }
        if (sub === "files" && !subsub && method === "PUT") {
          await sbx.files.write(path, new Uint8Array(await body(req)));
          return send(res, 200, { ok: true });
        }
        if (sub === "url" && method === "GET") return send(res, 200, { url: await sbx.getUrl(Number(url.searchParams.get("port"))) });
        if (sub === "timeout" && method === "POST") {
          await sbx.setTimeout((await json<{ timeoutSec: number }>(req)).timeoutSec);
          return send(res, 200, withWarnings(await sbx.info(), sbx.warnings));
        }
        if (sub === "pause" && method === "POST") {
          await sbx.pause();
          return send(res, 200, withWarnings(await sbx.info(), sbx.warnings));
        }
        if (sub === "resume" && method === "POST") {
          await sbx.resume();
          return send(res, 200, withWarnings(await sbx.info(), sbx.warnings));
        }
      }
    }

    if (resource === "jobs" && !withJobs) return send(res, 404, { error: "jobs aren't available here" });
    if (resource === "jobs") {
      const jobsApi = jobs();
      if (!id) {
        if (method === "POST") {
          const spec = await json<JobSpec>(req);
          if (spec && typeof spec === "object" && spec.sandbox !== undefined) await checkCallerVersion(router, callerSpec(spec.sandbox)?.environment);
          // run() checks the request (checkJobSpec): an invalid one rejects before the claim, as a 400.
          const { first, done } = start((opts) => jobsApi.run(spec, opts));
          const started = await first;
          if ("ended" in started) return send(res, 200, started.ended);
          const jobId = started.claimed.id;
          if (url.searchParams.get("wait") !== "1") {
            inBackground(jobId, done);
            return send(res, 202, started.claimed);
          }
          try {
            return send(res, 200, await done);
          } catch (raw) {
            // Awaited, so anything but a conflict reaches the error handler below.
            return await conflictOr(res, jobsApi, jobId, raw);
          }
        }
        if (method === "GET") return send(res, 200, await jobsApi.list({ all: url.searchParams.get("all") === "1" }));
      } else {
        if (!sub && method === "GET") {
          const view = await jobsApi.get(id);
          return view ? send(res, 200, view) : send(res, 404, { error: `no job ${id}` });
        }
        if (sub === "resume" && method === "POST") {
          // Decided by the claim itself, never by a read before it.
          const { first, done } = start((opts) => jobsApi.resume(id, opts));
          let started: Started;
          try {
            started = await first;
          } catch (raw) {
            // A runner here or elsewhere holds its lease: 409. An unknown job: 404 from the handler below.
            return await conflictOr(res, jobsApi, id, raw);
          }
          // Already over: nothing was claimed, and the job says how it ended.
          if ("ended" in started) return send(res, 200, started.ended);
          inBackground(id, done);
          return send(res, 202, started.claimed);
        }
        if (sub === "cancel" && method === "POST") return send(res, 200, await jobsApi.cancel(id));
        if (sub === "workspace" && method === "GET") {
          const data = await jobsApi.workspace(id);
          if (!data) return send(res, 404, { error: `job ${id} has no workspace archive yet` });
          res.writeHead(200, { "content-type": "application/gzip", "content-length": data.byteLength });
          res.end(data);
          return;
        }
      }
    }
    send(res, 404, { error: "not found" });
  } catch (raw) {
    const status = (raw as { status?: number }).status;
    if (status === 400 || status === 413) return send(res, status, { error: (raw as Error).message });
    if (raw instanceof NoProviderAvailableError) return send(res, 503, { error: raw.message, attempts: raw.attempts });
    const err = classify(raw);
    send(res, STATUS[err.kind], { error: err.message, kind: err.kind, provider: err.provider });
  }
}
