// The hosted router's HTTP service. Each request authenticates a router key (or an admin key or
// sign-in), builds that account's router (account.ts), answers, and keeps nothing:
//
//   POST /mcp                      MCP over streamable HTTP, stateless: the router's sandbox tools
//                                  (not jobs; list_secret_refs with a 1Password connection; its
//                                  environment tools over the account's saved environments) plus
//                                  list_connections, connect_provider, remove_provider,
//                                  connect_1password, remove_1password, get_config and set_config,
//                                  and propose_environment_change when the account allows it
//   /v1/…                          the router's REST API (src/server/http.ts), without /v1/jobs;
//                                  environment writes, drafts, promote and prepare in the router's
//                                  shapes, for admin keys, and checks, capped (environment-rest.ts)
//   POST /internal/sweep           sweep token: reconciles every account with sandboxes that may
//                                  still be running (deadlines the provider doesn't enforce, boxes
//                                  the ledger closed but the provider still runs) or prepared builds
//                                  to run, retire or delete; runs queued builds, a few per account
//                                  and none once the run's time budget is spent; then the broker's
//                                  grants (revokes those whose sandbox ended, deletes old ones)
//   POST /internal/checks          sweep token: runs the `sbr environment check`s that accounts'
//                                  config environments.checks.schedule makes due, a few per account
//                                  and none once the run's time budget is spent; results are
//                                  recorded in each account's ledger, where its routing reads them
//   GET  /health                   checks the database
//   GET  /robots.txt               no crawler. This host is an API on the Search Console domain,
//                                  and a 401 or a 404 there is an indexing error.
//
// /mcp and /v1 take an X-1Password-Token header: a service-account token used for that request
// instead of the account's saved one, and never stored.
//
// With brokerUrl, brokered secrets that no provider injects itself go through the hosted broker
// (back/src/hosted-broker/): this service writes the grants, the broker reads them.
//
// Nothing runs between requests: Cloud Scheduler calls the sweep and the checks.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Db } from "../db.js";
import { sameSecret } from "../keys.js";
import { resolvePlugins, type BackPlugins, type Principal, type ResolvedPlugins } from "../plugins.js";
import type { SecretBox } from "../secrets.js";
import { AccountCredentials } from "./credentials.js";
import { AccountSecrets } from "./onepassword.js";
import { hostedCheckProviders, ONEPASSWORD_HEADER } from "../hosted.js";
import { accountRouter, type AccountRouterDeps } from "./account.js";
import { registerVaultTools } from "./tools.js";
import { registerEnvironmentTools } from "./environment-tools.js";
import { handleEnvironmentWrite } from "./environment-rest.js";
import { reconcileGrants } from "./grants.js";
import { checkCallerVersion, createMcpServer, handleRequest, SandboxRouterError, type BuildView, type PrepareReport, type EnvironmentPlanReport, type EnvironmentSpec, type OpSdkOptions, type ProviderAdapter, type SandboxSpec } from "./from-router.js";

export interface HostedOptions {
  db: Db;
  /** Opens (and, for connect_provider, seals) saved provider keys. */
  secrets: SecretBox;
  plugins?: BackPlugins;
  /** Lets Cloud Scheduler call /internal/sweep. Without it, the sweep endpoint is off. */
  sweepToken?: string;
  /** Live sandboxes an account may have at once. Default 10. */
  maxLive?: number;
  /** The hosted broker's public URL (SBR_BROKER_URL). Without it, no gateway brokering. */
  brokerUrl?: string;
  /** Prepared builds one sweep starts per account, at most. Default 2. */
  buildsPerAccount?: number;
  /**
   * How long into a sweep a build may still start, in ms. A build that started runs to its end (or
   * its lease runs out and the next sweep queues it again); none starts after. Default 15 minutes.
   */
  buildBudgetMs?: number;
  /** Scheduled checks one /internal/checks call runs per account, at most. Default 2. */
  checksPerAccount?: number;
  /** How long into a /internal/checks call a check may still start, in ms. Default 20 minutes. */
  checkBudgetMs?: number;
  /** The providers it runs. Default: the hosted catalog's. */
  adapters?: () => ProviderAdapter[];
  version?: string;
  /** How the 1Password SDK is loaded; tests pass a fake. */
  onePasswordSdk?: OpSdkOptions["load"];
  now?: () => number;
  /** How often a box's detached setup is polled while it comes up (AccountRouterDeps.bringUpPollMs). For tests. */
  bringUpPollMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

const MCP_BODY_LIMIT = 4 * 1024 * 1024;
/** A definition is at most 256 KiB (environments.ts checkSpec); its request a little more. */
const ENVIRONMENT_BODY_LIMIT = 512 * 1024;

function send(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
  res.end(text);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw Object.assign(new Error(`the body may be at most ${limit} bytes`), { status: 413 });
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    throw Object.assign(new Error("the body is not JSON"), { status: 400 });
  }
}

/** The 1Password token a caller sent for this request, if any. */
const headerToken = (req: IncomingMessage): string | undefined => {
  const h = req.headers[ONEPASSWORD_HEADER];
  return typeof h === "string" && h.trim() ? h.trim() : undefined;
};

const bearer = (req: IncomingMessage) => {
  const h = req.headers.authorization ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
};

export interface SweepResult {
  accounts: number;
  stopped: number;
  failed: number;
  reaped: number;
  errors: number;
  /** Broker grants revoked because their sandbox ended, and old ones deleted. */
  grants: { revoked: number; forgotten: number };
  /** Prepared builds this sweep ran (by how they ended), and accounts whose queued builds wait for the next one (the time budget ran out). */
  builds: { ran: number; ready: number; failed: number; deferred: number };
}

/** What one /internal/checks call did. */
export interface ChecksResult {
  /** Accounts with a schedule. */
  accounts: number;
  /** Checks that ran, and how they ended (`failed`: a failing row, or the box itself). */
  ran: number;
  passed: number;
  failed: number;
  /** Due checks left for the next call (the account's cap or the call's time budget). */
  deferred: number;
  errors: number;
}

/** What every account router this service builds shares. */
export function accountRouterDeps(opts: HostedOptions): AccountRouterDeps {
  const log = opts.log ?? ((msg, err) => console.error(msg, err));
  const version = opts.version ?? "dev";
  return {
    db: opts.db,
    plugins: resolvePlugins(opts.plugins),
    credentials: new AccountCredentials(opts.secrets, { log, ...(opts.now ? { now: opts.now } : {}) }),
    accountSecrets: new AccountSecrets(opts.secrets, { version, log, ...(opts.onePasswordSdk ? { load: opts.onePasswordSdk } : {}), ...(opts.now ? { now: opts.now } : {}) }),
    maxLive: opts.maxLive ?? 10,
    version,
    log,
    ...(opts.brokerUrl ? { brokerUrl: opts.brokerUrl } : {}),
    ...(opts.adapters ? { adapters: opts.adapters } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.bringUpPollMs !== undefined ? { bringUpPollMs: opts.bringUpPollMs } : {}),
  };
}

/**
 * How each provider would take an environment, on the caller's own account router (its saved keys
 * and config, the environments it may see): `router.environments.plan`, for back's
 * POST /v1/environments/:name/plan and the dashboard's compatibility table. Plans only: nothing is
 * created and the ledger isn't written.
 */
export function environmentPlanner(opts: HostedOptions): (p: Principal, environment: string | EnvironmentSpec, request: SandboxSpec) => Promise<EnvironmentPlanReport> {
  const deps = accountRouterDeps(opts);
  return async (p, environment, request) => (await accountRouter(deps, { principal: p })).environments.plan(environment, request);
}

/**
 * An environment's prepared builds on the caller's account router (`router.environments.builds`),
 * for back's GET /v1/environments/:name/builds; and `prepare`, queuing a build per provider for
 * back's POST /v1/environments/:name/prepare. Queuing only: the hosted sweep runs the builds.
 */
export function environmentBuilder(opts: HostedOptions): {
  builds: (p: Principal, environment: string) => Promise<BuildView[]>;
  prepare: (p: Principal, environment: string, providers?: string[]) => Promise<PrepareReport>;
} {
  const deps = accountRouterDeps(opts);
  return {
    builds: async (p, environment) => (await accountRouter(deps, { principal: p })).environments.builds(environment),
    prepare: async (p, environment, providers) =>
      (await accountRouter(deps, { principal: p })).environments.prepare(environment, { ...(providers ? { providers } : {}), wait: false }),
  };
}

export function createHostedHandler(opts: HostedOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { db } = opts;
  const deps = accountRouterDeps(opts);
  const plugins: ResolvedPlugins = deps.plugins;
  const log = deps.log;
  const version = deps.version;

  /** The caller, or an answer saying why not. */
  async function authenticate(req: IncomingMessage, res: ServerResponse): Promise<Principal | undefined> {
    const p = await plugins.auth.authenticate(bearer(req), db);
    if (!p) {
      send(res, 401, { error: "send a router key: Authorization: Bearer sbrk_… (make one on the dashboard's API keys page)" }, { "www-authenticate": 'Bearer realm="sandboxrouting"' });
      return undefined;
    }
    if (p.scope !== "router" && p.scope !== "admin") {
      send(res, 403, { error: `this is an ${p.scope} key; the hosted router takes a router key` });
      return undefined;
    }
    const d = await plugins.entitlements.check(p, "route", { db });
    if (!d.ok) {
      send(res, d.status, { error: d.reason });
      return undefined;
    }
    return p;
  }

  const environmentRest = {
    db,
    plugins,
    send,
    readJson: (req: IncomingMessage) => readJson(req, ENVIRONMENT_BODY_LIMIT),
    prepare: async (p: Principal, ref: string, providers?: string[]) =>
      (await accountRouter(deps, { principal: p })).environments.prepare(ref, { ...(providers ? { providers } : {}), wait: false }),
    check: async (p: Principal, ref: string, o: { providers?: string[]; record?: boolean }) => {
      const router = await accountRouter(deps, { principal: p });
      if (p.scope !== "admin" && !router.config.environments.mcp.mayCheck) {
        throw new SandboxRouterError("auth", "this account doesn't let a router key run environment checks (each makes a box on its provider keys): an admin key can, or a person turns on environments.mcp.mayCheck in the account's routing config");
      }
      await checkCallerVersion(router, ref);
      const providers = await hostedCheckProviders(router, ref, o.providers);
      return router.environments.check(ref, { ...(providers.length ? { providers } : {}), ...(o.record === false ? { record: false } : {}) });
    },
  };

  async function mcp(req: IncomingMessage, res: ServerResponse, p: Principal) {
    const body = await readJson(req, MCP_BODY_LIMIT);
    const router = await accountRouter(deps, { principal: p, onepasswordToken: headerToken(req) });
    const server = createMcpServer(router, { jobs: false, version, proposeTool: false, checkProviders: (ref, providers) => hostedCheckProviders(router, ref, providers) });
    registerVaultTools(server, { db, plugins, secrets: opts.secrets, principal: p, version, ...(opts.onePasswordSdk ? { onePasswordSdk: opts.onePasswordSdk } : {}) });
    registerEnvironmentTools(server, { db, plugins, principal: p, mayPropose: router.config.environments.mcp.mayPropose, mayUse: router.config.environments.mcp.mayUse });
    // Stateless: no session id, a new server and transport per request, answers as plain JSON.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function sweepAll(): Promise<SweepResult> {
    const startedAt = Date.now();
    const perAccount = opts.buildsPerAccount ?? 2;
    const budgetMs = opts.buildBudgetMs ?? 15 * 60_000;
    // Accounts with something that may still be running, or that changed in the last day (a
    // kill that failed after its stop was recorded leaves a box only the remote sweep reaps), or
    // with prepared builds to run, retire or delete (a ready one unused for a day may be superseded).
    const { rows } = await db.query<{ account_id: string }>(
      `SELECT account_id FROM router_ledgers r
       WHERE r.updated_at > now() - interval '1 day'
          OR EXISTS (SELECT 1 FROM jsonb_each(r.data->'sandboxes') s WHERE s.value->>'state' IN ('creating', 'running', 'paused'))
          OR EXISTS (SELECT 1 FROM environment_builds b WHERE b.account_id = r.account_id
                       AND (b.state <> 'ready' OR coalesce(b.used_at, b.ready_at, b.updated_at) < now() - interval '1 day'))
       ORDER BY account_id`,
    );
    const out: SweepResult = {
      accounts: rows.length,
      stopped: 0,
      failed: 0,
      reaped: 0,
      errors: 0,
      grants: { revoked: 0, forgotten: 0 },
      builds: { ran: 0, ready: 0, failed: 0, deferred: 0 },
    };
    for (const { account_id } of rows) {
      try {
        const router = await accountRouter(deps, { sweep: true, accountId: account_id });
        // Reconciles boxes and retires and deletes builds; queued builds run below, capped.
        const r = await router.sweep({ remote: true, builds: false });
        out.stopped += r.stopped;
        out.failed += r.failed;
        out.reaped += r.reaped;
        if (perAccount > 0) {
          if (Date.now() - startedAt >= budgetMs) {
            if (await hasQueuedBuilds(account_id)) out.builds.deferred++;
          } else {
            for (const b of await router.environments.runBuilds({ max: perAccount })) {
              out.builds.ran++;
              if (b.state === "ready") out.builds.ready++;
              else if (b.state === "failed") out.builds.failed++;
            }
          }
        }
      } catch (err) {
        out.errors++;
        log(`hosted: sweeping account ${account_id} failed`, err);
      }
    }
    // After the ledgers: a sandbox the sweep just stopped loses its grant in the same run.
    try {
      out.grants = await reconcileGrants(db);
    } catch (err) {
      out.errors++;
      log("hosted: reconciling broker grants failed", err);
    }
    return out;
  }

  /**
   * Scheduled checks, account by account: each account's due checks (derived from its recorded
   * results) up to `checksPerAccount`, none starting once the call's budget is spent (they count as
   * deferred). Each check makes its boxes on the account's own keys and kills them on every path.
   */
  async function checkAll(): Promise<ChecksResult> {
    const startedAt = Date.now();
    const perAccount = opts.checksPerAccount ?? 2;
    const budgetMs = opts.checkBudgetMs ?? 20 * 60_000;
    const { rows } = await db.query<{ account_id: string }>(
      `SELECT c.account_id FROM account_router_config c JOIN accounts a ON a.id = c.account_id
       WHERE a.status = 'active'
         AND jsonb_typeof(c.config->'environments'->'checks'->'schedule') = 'array'
         AND jsonb_array_length(c.config->'environments'->'checks'->'schedule') > 0
       ORDER BY c.account_id`,
    );
    const out: ChecksResult = { accounts: rows.length, ran: 0, passed: 0, failed: 0, deferred: 0, errors: 0 };
    for (const { account_id } of rows) {
      try {
        const router = await accountRouter(deps, { sweep: true, accountId: account_id });
        const left = Math.max(0, budgetMs - (Date.now() - startedAt));
        const r = await router.environments.runScheduledChecks({ budgetMs: perAccount > 0 ? left : 0, maxProviders: perAccount });
        out.ran += r.ran.length;
        out.passed += r.passed;
        out.failed += r.failed;
        out.deferred += r.deferred;
        out.errors += r.errors.length;
        for (const e of r.errors) log(`hosted: account ${account_id}: scheduled check of ${e.environment}: ${e.error}`);
      } catch (err) {
        out.errors++;
        log(`hosted: scheduled checks for account ${account_id} failed`, err);
      }
    }
    return out;
  }

  async function hasQueuedBuilds(accountId: string): Promise<boolean> {
    const { rows } = await db.query("SELECT 1 FROM environment_builds WHERE account_id = $1 AND state = 'queued' LIMIT 1", [accountId]);
    return rows.length > 0;
  }

  return async (req, res) => {
    // mcp.sandboxrouting.com sits in the domain property. A 401 or a 404 on it is an indexing
    // error, so every response says noindex, including the ones the MCP transport writes itself.
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (path === "/robots.txt" && (method === "GET" || method === "HEAD")) {
        const body = "User-agent: *\nDisallow: /\n";
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": Buffer.byteLength(body),
          "cache-control": "public, max-age=86400",
        });
        res.end(method === "GET" ? body : undefined);
        return;
      }
      if (path === "/health" && method === "GET") {
        await db.query("SELECT 1");
        return send(res, 200, { ok: true });
      }
      if (path === "/internal/sweep") {
        if (method !== "POST") return send(res, 405, { error: "POST" }, { allow: "POST" });
        const token = bearer(req);
        if (!opts.sweepToken || !token || !sameSecret(token, opts.sweepToken)) return send(res, 401, { error: "send the sweep token" });
        return send(res, 200, await sweepAll());
      }
      if (path === "/internal/checks") {
        if (method !== "POST") return send(res, 405, { error: "POST" }, { allow: "POST" });
        const token = bearer(req);
        if (!opts.sweepToken || !token || !sameSecret(token, opts.sweepToken)) return send(res, 401, { error: "send the sweep token" });
        return send(res, 200, await checkAll());
      }
      if (path === "/mcp") {
        // Stateless: there is no session to stream to (GET) or to end (DELETE).
        if (method !== "POST") return send(res, 405, { error: "this MCP server is stateless: POST only" }, { allow: "POST" });
        const p = await authenticate(req, res);
        if (!p) return;
        return await mcp(req, res, p);
      }
      if (path === "/v1" || path.startsWith("/v1/")) {
        const p = await authenticate(req, res);
        if (!p) return;
        if (await handleEnvironmentWrite(environmentRest, p, req, res, url, method)) return;
        const router = await accountRouter(deps, { principal: p, onepasswordToken: headerToken(req) });
        return await handleRequest(router, req, res, { jobs: false });
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 400 || status === 413) return send(res, status, { error: (err as Error).message });
      log(`hosted: ${req.method} ${req.url} failed`, err);
      if (!res.headersSent) send(res, 500, { error: "something went wrong on our side" });
      else res.end();
    }
  };
}

export function createHostedServer(opts: HostedOptions): Server {
  const handler = createHostedHandler(opts);
  return createServer((req, res) => void handler(req, res));
}
