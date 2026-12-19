// The HTTP API. Hono, so the same app runs on Node (main.ts) or on any runtime a host prefers.
//
//   GET  /v1/auth/config            none         how to sign in: {github: {clientId} | null}
//   POST /v1/sessions/github        none         {code, verifier, redirectUri} from GitHub's redirect → a session (201)
//   DELETE /v1/sessions/current     session      signs that session out
//   POST /v1/ingest                 ingest key   a router's batch of events
//   GET  /v1/me                     any key      who the key (or session) belongs to
//   (router keys call the hosted router, back/src/hosted-router/, and only /v1/me here)
//   (admin: an admin key, or a signed-in session)
//   GET  /v1/usage?days=30          admin        sandboxes, sandbox-hours, GiB-hours, USD per day and provider
//   GET  /v1/providers              admin        spend, free usage left, marks, health and breaker per provider
//   GET  /v1/sandboxes?view=live    admin        live (or recent) sandboxes with their effective state
//   GET  /v1/jobs                   admin        jobs and their moves
//   GET  /v1/refusals?days=30       admin        refusals, marks in force, failed creates
//   GET  /v1/keys, POST /v1/keys, POST /v1/keys/:id/revoke   admin
//   GET  /v1/credentials            admin        the hosted router's providers and what this account saved (hints only)
//   PUT  /v1/credentials/:provider  admin        {values, expectedVersion} → saved, or 409 with the row as it is
//   DELETE /v1/credentials/:provider?expectedVersion=n   admin   forgets the values, or 409
//   PUT  /v1/onepassword            admin        {values: {OP_SERVICE_ACCOUNT_TOKEN}, expectedVersion} → the 1Password
//                                                connection the hosted router reads op:// references with, or 409
//   DELETE /v1/onepassword?expectedVersion=n     admin   forgets the token, or 409
//   GET  /v1/config, PUT /v1/config {config, expectedVersion}   admin   routing config for the hosted router
//   (environments: admin keys and sign-ins read and change them; router keys read the ones their
//   key's `environments` globs allow, and never change any. Member-scoped ones: their owner only)
//   GET  /v1/environments                         admin, router   [{name, scope, version, hash, …}], mayEdit
//   GET  /v1/environments/:name[?version=n|hash]  admin, router   one version's definition (references only)
//   PUT  /v1/environments/:name    admin  {spec, baseVersion, scope?, note?, draft?} → 201 the new version
//                                         (200 when nothing changed); 409 with how it stands if baseVersion is stale
//   DELETE /v1/environments/:name?baseVersion=n   admin   marks it deleted (versions stay), or 409
//   POST /v1/environments/:name/promote  admin  {version, baseVersion} → the draft published and current, or 409
//   GET  /v1/environments/:name/versions, /events  admin, router   history, newest first
//   POST /v1/environments/:name/plan     admin, router  {version?, spec?, request?} → per provider, how it would
//                                         be honoured or why not (the caller's account router; 404 when not set up)
//   POST /v1/sweep                  sweep token (all accounts) or admin key (its own account)
//   GET  /v1/operator/stats?days=30 operator token: every account's people, usage and reliability (404 without SBR_OPERATOR_TOKEN)
//   GET  /health, /healthz          checks the database (Cloud Run's front end swallows paths ending in z, so it gets /health)
//   GET  /robots.txt                no crawler. This host is an API on the Search Console domain,
//                                   and a 401 or a 404 there is an indexing error.

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Db, Queryable } from "./db.js";
import { IngestError, ingest } from "./ingest.js";
import { createKey, listKeys, lockAccount, revokeKey, sameSecret, underAccountLock } from "./keys.js";
import { exchangeCode, GitHubError, type GitHubConfig } from "./github.js";
import { revokeSession, signIn } from "./sessions.js";
import type { SecretBox } from "./secrets.js";
import { getConfig, listCredentials, removeCredentials, removeSource, saveConfig, saveCredentials, saveSource } from "./vault.js";
import { ONEPASSWORD_ID, ONEPASSWORD_TOKEN, catalogEntry, checkCredentials, checkHostedConfig, checkOnePasswordToken } from "./hosted.js";
import { resolvePlugins, type Action, type BackPlugins, type Principal, type Scope } from "./plugins.js";
import {
  ENVIRONMENT_GLOB,
  checkSpec,
  configEnvironmentsProblem,
  deleteEnvironment,
  getEnvironment,
  listEnvironments,
  listEvents,
  listVersions,
  promoteDraft,
  saveEnvironment,
  viewerFor,
  type WriteOutcome,
} from "./environments.js";
import { COUNTER, ENVIRONMENT_NAME, HASH, type EnvironmentSpec } from "./router.js";
import * as reads from "./reads.js";
import { sweep } from "./sweep.js";
import { deliverUsage } from "./usage.js";
import { operatorStats } from "./operator.js";
import { dbNow } from "./derive.js";
import type {
  ApiError,
  AuthConfig,
  ConnectionResult,
  CreatedKey,
  CredentialsView,
  EnvironmentBuildView,
  EnvironmentBuildsView,
  EnvironmentDeleted,
  EnvironmentPrepareView,
  EnvironmentEventsView,
  EnvironmentSaved,
  EnvironmentVersionsView,
  EnvironmentView,
  EnvironmentsView,
  KeysView,
  RouterConfigView,
  SignedIn,
} from "./api.js";

export interface AppOptions {
  db: Db;
  plugins?: BackPlugins;
  /** Lets a cron trigger sweep every account (SBR_SWEEP_TOKEN). Without it, admin keys sweep their own. */
  sweepToken?: string;
  /** GitHub sign-in (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET). Without it the dashboard signs in with admin keys. */
  github?: GitHubConfig;
  /** Seals the provider keys people save (SBR_KMS_KEY or SBR_SECRETS_KEY). Without it, saving keys is off. */
  secrets?: SecretBox;
  /** Lets whoever runs this back read stats across every account (SBR_OPERATOR_TOKEN). Without it, /v1/operator answers 404. */
  operatorToken?: string;
  /**
   * Plans an environment on the caller's own account router (hosted-router/server.ts
   * environmentPlanner), for POST /v1/environments/:name/plan. Without it, that route answers 404.
   * `request`: the rest of a create request, merged over the environment as a create would.
   */
  planEnvironment?: (p: Principal, environment: string | EnvironmentSpec, request: Record<string, unknown>) => Promise<unknown>;
  /**
   * An environment's prepared builds on the caller's account router, and queuing new ones
   * (hosted-router/server.ts environmentBuilder), for GET /v1/environments/:name/builds and
   * POST /v1/environments/:name/prepare. Without it, those routes answer 404.
   */
  environmentBuilds?: {
    builds: (p: Principal, environment: string) => Promise<BuildViewLike[]>;
    prepare: (p: Principal, environment: string, providers?: string[]) => Promise<{ name: string; version: string; builds: BuildViewLike[]; skipped: { provider: string; reason: string }[] }>;
  };
  /** Logs errors the client can't see; default console.error. */
  log?: (msg: string, err?: unknown) => void;
}

type Env = { Variables: { principal: Principal } };

/** What the router's `environments.builds` answers per build (src/core/environments/builds.ts BuildView), as far as the API shows it. */
export interface BuildViewLike {
  provider: string;
  hash: string;
  version: string;
  state: EnvironmentBuildView["state"];
  status: EnvironmentBuildView["status"];
  usable: boolean;
  current?: boolean;
  why?: string;
  bytes?: number;
  attempts: number;
  lastError?: string;
  buildMs?: number;
  createdAt: string;
  updatedAt: string;
  readyAt?: string;
  usedAt?: string;
  expiresAt?: string;
}

/** A build as the API shows it: references and timings, nothing about who holds its lease. */
const buildView = (b: BuildViewLike, current?: boolean): EnvironmentBuildView => ({
  provider: b.provider,
  hash: b.hash,
  version: b.version,
  state: b.state,
  status: b.status,
  usable: b.usable,
  current: current ?? b.current ?? false,
  why: b.why ?? null,
  bytes: b.bytes ?? null,
  attempts: b.attempts,
  lastError: b.lastError ?? null,
  buildMs: b.buildMs ?? null,
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
  readyAt: b.readyAt ?? null,
  usedAt: b.usedAt ?? null,
  expiresAt: b.expiresAt ?? null,
});

const fail = (c: Context, status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502, code: string, message: string, extra: Partial<ApiError["error"]> = {}) =>
  c.json({ error: { code, message, ...extra } } satisfies ApiError, status);

const intParam = (v: string | undefined, def: number, min: number, max: number) => {
  const n = v === undefined ? def : Number(v);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
};

export function createApp(opts: AppOptions): Hono<Env> {
  const { db } = opts;
  const plugins = resolvePlugins(opts.plugins);
  const log = opts.log ?? ((msg, err) => console.error(msg, err));
  const app = new Hono<Env>();

  // api.sandboxrouting.com sits in the domain property. Nothing on it is a page: robots.txt
  // refuses the crawl, and every response says noindex for a client that fetches one anyway.
  app.use("*", async (c, next) => {
    c.header("X-Robots-Tag", "noindex, nofollow");
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof IngestError) return fail(c, err.status, err.code, err.message);
    log(`${c.req.method} ${c.req.path} failed`, err);
    return fail(c, 500, "internal", "something went wrong on our side");
  });
  app.notFound((c) => fail(c, 404, "not_found", "no such endpoint"));

  const health = async (c: Context<Env>) => {
    await db.query("SELECT 1");
    return c.json({ ok: true });
  };
  app.get("/health", health);
  app.get("/healthz", health);
  app.get("/robots.txt", (c) => {
    c.header("Cache-Control", "public, max-age=86400");
    return c.text("User-agent: *\nDisallow: /\n");
  });

  const bearer = (c: Context) => {
    const h = c.req.header("authorization") ?? "";
    return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : "";
  };

  /** Authenticates, checks the scope, then asks entitlements. */
  const guard = (scopes: Scope[], action: Action) =>
    async function (c: Context<Env>, next: () => Promise<void>) {
      const p = await plugins.auth.authenticate(bearer(c), db);
      if (!p) return fail(c, 401, "unauthorized", "missing, unknown, expired or revoked key or sign-in");
      if (!scopes.includes(p.scope)) return fail(c, 403, "wrong_scope", `this needs ${scopes.join(" or ")} key; this one is ${p.scope}`);
      const d = await plugins.entitlements.check(p, action, { db });
      if (!d.ok) return fail(c, d.status, "not_entitled", d.reason);
      c.set("principal", p);
      await next();
    };

  // ---------------------------------------------------------------- sign-in
  app.get("/v1/auth/config", (c) => c.json({ github: opts.github ? { clientId: opts.github.clientId } : null } satisfies AuthConfig));

  const githubCallback = z.object({ code: z.string().min(1).max(500), verifier: z.string().min(43).max(128), redirectUri: z.string().url().max(500) }).strict();
  app.post("/v1/sessions/github", async (c) => {
    if (!opts.github) return fail(c, 404, "github_off", "GitHub sign-in isn't set up on this server; sign in with an admin key.");
    const parsed = githubCallback.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { code, verifier, redirectUri }");
    let who;
    try {
      who = await exchangeCode(opts.github, parsed.data.code, parsed.data.verifier, parsed.data.redirectUri);
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      return err.code === "bad_code" ? fail(c, 401, "bad_code", err.message) : fail(c, 502, "github_unavailable", err.message);
    }
    const out = await signIn(db, plugins.entitlements, who);
    switch (out.outcome) {
      case "refused":
        return fail(c, out.decision.status, "not_entitled", out.decision.reason);
      case "account-disabled":
        return fail(c, 403, "account_disabled", "This account is disabled.");
      case "signed-in":
        return c.json(
          { token: out.token, account: { id: out.accountId, name: out.accountName }, user: { id: out.userId, login: out.login }, created: out.created } satisfies SignedIn,
          201,
        );
    }
  });

  app.delete("/v1/sessions/current", guard(["admin"], "read"), async (c) => {
    const p = c.get("principal");
    if (p.via !== "session") return fail(c, 400, "not_a_session", "This is an API key, not a sign-in. Revoke keys with POST /v1/keys/:id/revoke.");
    const out = await db.tx(async (q) => {
      await lockAccount(q, p.accountId);
      return revokeSession(q, p);
    });
    return c.json({ outcome: out });
  });

  // ---------------------------------------------------------------- ingest
  app.post("/v1/ingest", bodyLimit({ maxSize: 4 * 1024 * 1024, onError: (c) => fail(c, 413, "too_large", "a batch may be at most 4 MiB") }), guard(["ingest"], "ingest"), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return fail(c, 400, "invalid_json", "the body must be JSON");
    }
    const res = await ingest(db, plugins, c.get("principal"), body);
    // Usage reaches the hook after commit; if this fails, the sweep delivers it.
    if (plugins.onUsage) void deliverUsage(db, plugins.onUsage).catch((err) => log("delivering usage failed", err));
    return c.json(res);
  });

  // ---------------------------------------------------------------- reads
  app.get("/v1/me", guard(["ingest", "admin", "router"], "read"), async (c) => {
    const p = c.get("principal");
    return c.json(await reads.me(db, p));
  });
  app.get("/v1/usage", guard(["admin"], "read"), async (c) => c.json(await reads.usage(db, c.get("principal").accountId, intParam(c.req.query("days"), 30, 1, 366))));
  app.get("/v1/providers", guard(["admin"], "read"), async (c) => c.json(await reads.providers(db, c.get("principal").accountId)));
  /** `?environment=name` (every version) or `name@7`/`name@<hash>`; undefined when absent, null when malformed. */
  const environmentQuery = (c: Context) => {
    const e = c.req.query("environment");
    if (e === undefined || e === "") return undefined;
    const [name, version, ...rest] = e.split("@");
    return ENVIRONMENT_NAME.test(name ?? "") && !rest.length && (version === undefined || COUNTER.test(version) || HASH.test(version)) ? e : null;
  };
  app.get("/v1/sandboxes", guard(["admin"], "read"), async (c) => {
    const view = c.req.query("view") === "recent" ? "recent" : "live";
    const environment = environmentQuery(c);
    if (environment === null) return fail(c, 400, "invalid", "environment is a name, or name@version");
    return c.json(await reads.sandboxes(db, c.get("principal").accountId, view, intParam(c.req.query("limit"), 100, 1, 500), environment));
  });
  app.get("/v1/jobs", guard(["admin"], "read"), async (c) => {
    const environment = environmentQuery(c);
    if (environment === null) return fail(c, 400, "invalid", "environment is a name, or name@version");
    return c.json(await reads.jobs(db, c.get("principal").accountId, intParam(c.req.query("limit"), 100, 1, 500), environment));
  });
  app.get("/v1/refusals", guard(["admin"], "read"), async (c) => c.json(await reads.refusals(db, c.get("principal").accountId, intParam(c.req.query("days"), 30, 1, 366))));

  // ---------------------------------------------------------------- keys
  app.get("/v1/keys", guard(["admin"], "keys.manage"), async (c) => {
    const p = c.get("principal");
    const out = await db.tx(async (q) => ({ now: new Date(await dbNow(q)).toISOString(), keys: await listKeys(q, p.accountId) }) satisfies KeysView, {
      isolation: "repeatable read",
      readOnly: true,
    });
    return c.json(out);
  });

  const newKey = z
    .object({
      name: z.string().trim().min(1).max(100),
      scope: z.enum(["ingest", "admin", "router"]),
      environments: z.array(z.string().regex(ENVIRONMENT_GLOB)).max(100).optional(),
    })
    .strict();
  app.post("/v1/keys", guard(["admin"], "keys.manage"), async (c) => {
    const parsed = newKey.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { name, scope: \"ingest\" | \"admin\" | \"router\", environments?: [\"name or glob\"] }");
    if (parsed.data.environments && parsed.data.scope !== "router") return fail(c, 400, "invalid", "only a router key takes environments: admin keys see every one, ingest keys none");
    const p = c.get("principal");
    const out = await db.tx(async (q) => {
      await lockAccount(q, p.accountId);
      if (!(await plugins.auth.stillAuthorized(p, q))) return undefined;
      return createKey(q, p.accountId, parsed.data.name, parsed.data.scope, [...new Set(parsed.data.environments ?? ["*"])]);
    });
    if (!out) return fail(c, 401, "unauthorized", "Your key or sign-in was revoked meanwhile.");
    return c.json(out satisfies CreatedKey, 201);
  });

  app.post("/v1/keys/:id/revoke", guard(["admin"], "keys.manage"), async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id") ?? "";
    if (!/^[0-9a-f-]{36}$/i.test(id)) return fail(c, 404, "not_found", "no such key");
    const out = await db.tx(async (q) => {
      await lockAccount(q, p.accountId);
      if (!(await plugins.auth.stillAuthorized(p, q))) return "unauthorized" as const;
      return revokeKey(q, p.accountId, id);
    });
    if (out === "unauthorized") return fail(c, 401, "unauthorized", "Your key or sign-in was revoked meanwhile.");
    switch (out.outcome) {
      case "revoked":
        return c.json({ key: out.key });
      case "not-found":
        return fail(c, 404, "not_found", "no such key");
      case "already-revoked":
        return fail(c, 409, "already_revoked", "This key was already revoked.", { key: out.key });
      case "last-admin-key":
        return fail(c, 409, "last_admin_key", "This is the account's last admin key. Make another admin key before revoking it.", { key: out.key });
    }
  });

  // ---------------------------------------------------------------- saved provider keys and config
  /** Runs a write under the account's lock, after re-checking the caller's authority there. */
  const locked = <T>(p: Principal, fn: (q: Queryable) => Promise<T>) => underAccountLock(db, plugins.auth, p, fn);
  const revokedMeanwhile = (c: Context) => fail(c, 401, "unauthorized", "Your key or sign-in was revoked meanwhile.");
  const version = z.number().int().min(0).max(2 ** 31 - 2);

  app.get("/v1/credentials", guard(["admin"], "read"), async (c) => {
    const p = c.get("principal");
    const out = await db.tx(async (q) => listCredentials(q, p.accountId, new Date(await dbNow(q)).toISOString(), Boolean(opts.secrets)), { isolation: "repeatable read", readOnly: true });
    return c.json(out satisfies CredentialsView);
  });

  const saveBody = z.object({ values: z.record(z.unknown()), expectedVersion: version }).strict();
  app.put("/v1/credentials/:provider", bodyLimit({ maxSize: 64 * 1024, onError: (c) => fail(c, 413, "too_large", "at most 64 KiB") }), guard(["admin"], "credentials.manage"), async (c) => {
    const box = opts.secrets;
    if (!box) return fail(c, 404, "secrets_off", "Saving provider keys isn't set up on this server (SBR_KMS_KEY or SBR_SECRETS_KEY).");
    const provider = c.req.param("provider") ?? "";
    if (!catalogEntry(provider)) return fail(c, 404, "not_found", `${provider} isn't a provider the hosted router runs`);
    const parsed = saveBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { values: { VARIABLE: value }, expectedVersion }");
    const checked = checkCredentials(provider, parsed.data.values);
    if (!checked.ok) return fail(c, 400, "invalid", checked.message);
    const p = c.get("principal");
    const out = await locked(p, (q) => saveCredentials(q, box, p, provider, checked.values, parsed.data.expectedVersion));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    if (out.value.outcome === "stale") return fail(c, 409, "stale", "Someone changed these keys since you loaded them. Here is how they stand now.", { connection: out.value.connection });
    return c.json({ provider, connection: out.value.connection } satisfies ConnectionResult);
  });

  app.delete("/v1/credentials/:provider", guard(["admin"], "credentials.manage"), async (c) => {
    const provider = c.req.param("provider") ?? "";
    if (!catalogEntry(provider)) return fail(c, 404, "not_found", `${provider} isn't a provider the hosted router runs`);
    const expected = version.safeParse(Number(c.req.query("expectedVersion") ?? "NaN"));
    if (!expected.success) return fail(c, 400, "invalid", "send ?expectedVersion=<the version you saw>");
    const p = c.get("principal");
    const out = await locked(p, (q) => removeCredentials(q, p, provider, expected.data));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    if (out.value.outcome === "stale") return fail(c, 409, "stale", "These keys changed (or were removed) since you loaded them. Here is how they stand now.", { connection: out.value.connection });
    return c.json({ provider, connection: out.value.connection } satisfies ConnectionResult);
  });

  // The 1Password connection: one token per account, sealed like a provider key. back only seals;
  // the hosted router opens it to read references.
  app.put("/v1/onepassword", bodyLimit({ maxSize: 16 * 1024, onError: (c) => fail(c, 413, "too_large", "at most 16 KiB") }), guard(["admin"], "credentials.manage"), async (c) => {
    const box = opts.secrets;
    if (!box) return fail(c, 404, "secrets_off", "Saving keys isn't set up on this server (SBR_KMS_KEY or SBR_SECRETS_KEY).");
    const parsed = saveBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", `send { values: { ${ONEPASSWORD_TOKEN}: "ops_…" }, expectedVersion }`);
    const extra = Object.keys(parsed.data.values).find((k) => k !== ONEPASSWORD_TOKEN);
    if (extra) return fail(c, 400, "invalid", `1Password doesn't take ${extra}`);
    const checked = checkOnePasswordToken(parsed.data.values[ONEPASSWORD_TOKEN]);
    if (!checked.ok) return fail(c, 400, "invalid", checked.message);
    const p = c.get("principal");
    const out = await locked(p, (q) => saveSource(q, box, p, checked.token, parsed.data.expectedVersion));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    if (out.value.outcome === "stale") return fail(c, 409, "stale", "Someone changed the 1Password connection since you loaded it. Here is how it stands now.", { connection: out.value.connection });
    return c.json({ provider: ONEPASSWORD_ID, connection: out.value.connection } satisfies ConnectionResult);
  });

  app.delete("/v1/onepassword", guard(["admin"], "credentials.manage"), async (c) => {
    const expected = version.safeParse(Number(c.req.query("expectedVersion") ?? "NaN"));
    if (!expected.success) return fail(c, 400, "invalid", "send ?expectedVersion=<the version you saw>");
    const p = c.get("principal");
    const out = await locked(p, (q) => removeSource(q, p, expected.data));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    if (out.value.outcome === "stale") return fail(c, 409, "stale", "The 1Password connection changed (or was removed) since you loaded it. Here is how it stands now.", { connection: out.value.connection });
    return c.json({ provider: ONEPASSWORD_ID, connection: out.value.connection } satisfies ConnectionResult);
  });

  app.get("/v1/config", guard(["admin"], "read"), async (c) => {
    const p = c.get("principal");
    const out = await db.tx(async (q) => getConfig(q, p.accountId, new Date(await dbNow(q)).toISOString()), { isolation: "repeatable read", readOnly: true });
    return c.json(out satisfies RouterConfigView);
  });

  const configBody = z.object({ config: z.unknown(), expectedVersion: version }).strict();
  app.put("/v1/config", bodyLimit({ maxSize: 128 * 1024, onError: (c) => fail(c, 413, "too_large", "at most 128 KiB") }), guard(["admin"], "config.manage"), async (c) => {
    const parsed = configBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { config, expectedVersion }");
    const checked = checkHostedConfig(parsed.data.config);
    if (!checked.ok) return fail(c, 400, "invalid", checked.message);
    const envProblem = configEnvironmentsProblem(checked.config);
    if (envProblem) return fail(c, 400, "invalid", envProblem);
    const p = c.get("principal");
    const out = await locked(p, async (q) => saveConfig(q, p, checked.config, parsed.data.expectedVersion, new Date(await dbNow(q)).toISOString()));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    if (out.value.outcome === "stale") return fail(c, 409, "stale", "The config changed since you loaded it. Here is how it stands now.", { config: out.value.view });
    return c.json(out.value.view satisfies RouterConfigView);
  });

  // ---------------------------------------------------------------- environments
  const readOnly = <T>(fn: (q: Queryable) => Promise<T>) => db.tx(fn, { isolation: "repeatable read", readOnly: true });
  const envName = (c: Context) => {
    const n = c.req.param("name") ?? "";
    return ENVIRONMENT_NAME.test(n) ? n : undefined;
  };
  const noEnvironment = (c: Context, name: string) => fail(c, 404, "not_found", `no environment ${name}`);
  /** A write's outcome as the API answers it. */
  const answer = (c: Context, out: WriteOutcome) => {
    switch (out.outcome) {
      case "saved":
        return c.json({ environment: out.view, outcome: "saved", widens: out.widens } satisfies EnvironmentSaved, 201);
      case "unchanged":
        return c.json({ environment: out.view, outcome: "unchanged", widens: [] } satisfies EnvironmentSaved);
      case "promoted":
        return c.json({ environment: out.view, outcome: "promoted", widens: out.widens } satisfies EnvironmentSaved);
      case "deleted":
        return c.json({ name: out.name, deleted: true, version: out.version } satisfies EnvironmentDeleted);
      case "stale":
        return fail(
          c,
          409,
          "stale",
          out.view ? "This environment changed since you loaded it. Here is how it stands now." : "This environment was deleted (or never existed) since you loaded it: save with baseVersion 0 to make it.",
          out.view ? { environment: out.view } : {},
        );
      case "taken":
        return fail(c, 409, "taken", out.message);
      case "not_found":
        return fail(c, 404, "not_found", out.message);
      case "invalid":
        return fail(c, 400, "invalid", out.message);
      case "forbidden":
        return fail(c, 403, "wrong_scope", out.message);
    }
  };

  app.get("/v1/environments", guard(["admin", "router"], "read"), async (c) => {
    const p = c.get("principal");
    return c.json((await readOnly(async (q) => listEnvironments(q, await viewerFor(q, p)))) satisfies EnvironmentsView);
  });

  app.get("/v1/environments/:name", guard(["admin", "router"], "read"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const version = c.req.query("version") || undefined;
    if (version !== undefined && !COUNTER.test(version) && !HASH.test(version)) return fail(c, 400, "invalid", "version is a number (7) or a content hash (12 hex characters)");
    const p = c.get("principal");
    const out = await readOnly(async (q) => getEnvironment(q, await viewerFor(q, p), name, version));
    return out ? c.json(out satisfies EnvironmentView) : noEnvironment(c, version ? `${name}@${version}` : name);
  });

  const saveEnv = z
    .object({
      spec: z.unknown(),
      baseVersion: version,
      scope: z.enum(["account", "member"]).optional(),
      note: z.string().trim().max(500).optional(),
      draft: z.boolean().optional(),
    })
    .strict();
  app.put("/v1/environments/:name", bodyLimit({ maxSize: 512 * 1024, onError: (c) => fail(c, 413, "too_large", "at most 512 KiB") }), guard(["admin"], "environments.manage"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 400, "invalid", "an environment name is 1 to 64 of a-z, 0-9 and '-', starting with a letter or digit");
    const parsed = saveEnv.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { spec, baseVersion (0 for a new one), scope?: \"account\" | \"member\", note?, draft? }");
    const checked = checkSpec(name, parsed.data.spec);
    if (!checked.ok) return fail(c, 400, "invalid", checked.message);
    const p = c.get("principal");
    const { baseVersion, scope, note, draft } = parsed.data;
    const out = await locked(p, async (q) =>
      saveEnvironment(q, p, await viewerFor(q, p), { spec: checked.spec, baseVersion, ...(scope ? { scope } : {}), ...(note ? { note } : {}), ...(draft ? { draft } : {}) }),
    );
    if ("unauthorized" in out) return revokedMeanwhile(c);
    return answer(c, out.value);
  });

  app.delete("/v1/environments/:name", guard(["admin"], "environments.manage"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const base = version.safeParse(Number(c.req.query("baseVersion") ?? "NaN"));
    if (!base.success) return fail(c, 400, "invalid", "send ?baseVersion=<the version you saw>");
    const p = c.get("principal");
    const out = await locked(p, async (q) => deleteEnvironment(q, p, await viewerFor(q, p), name, base.data));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    return answer(c, out.value);
  });

  const promoteBody = z.object({ version: z.number().int().min(1).max(2 ** 31 - 2), baseVersion: version }).strict();
  app.post("/v1/environments/:name/promote", guard(["admin"], "environments.manage"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const parsed = promoteBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return fail(c, 400, "invalid", "send { version: <the draft>, baseVersion: <the current version you compared it with> }");
    const p = c.get("principal");
    const out = await locked(p, async (q) => promoteDraft(q, p, await viewerFor(q, p), name, parsed.data.version, parsed.data.baseVersion));
    if ("unauthorized" in out) return revokedMeanwhile(c);
    return answer(c, out.value);
  });

  app.get("/v1/environments/:name/versions", guard(["admin", "router"], "read"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const p = c.get("principal");
    const out = await readOnly(async (q) => listVersions(q, await viewerFor(q, p), name));
    return out ? c.json(out satisfies EnvironmentVersionsView) : noEnvironment(c, name);
  });

  app.get("/v1/environments/:name/events", guard(["admin", "router"], "read"), async (c) => {
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const p = c.get("principal");
    const out = await readOnly(async (q) => listEvents(q, await viewerFor(q, p), name, intParam(c.req.query("limit"), 100, 1, 500)));
    return out ? c.json(out satisfies EnvironmentEventsView) : noEnvironment(c, name);
  });

  const planBody = z
    .object({
      version: z.union([z.string(), z.number()]).optional(),
      spec: z.unknown().optional(),
      request: z.record(z.unknown()).optional(),
    })
    .strict();
  app.post("/v1/environments/:name/plan", bodyLimit({ maxSize: 512 * 1024, onError: (c) => fail(c, 413, "too_large", "at most 512 KiB") }), guard(["admin", "router"], "read"), async (c) => {
    const planner = opts.planEnvironment;
    if (!planner) return fail(c, 404, "planner_off", "Planning environments isn't set up on this server (it needs SBR_KMS_KEY or SBR_SECRETS_KEY, as the hosted router does).");
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const parsed = planBody.safeParse((await c.req.json().catch(() => undefined)) ?? {});
    if (!parsed.success) return fail(c, 400, "invalid", "send { version?, spec?, request? }");
    const { spec, request } = parsed.data;
    const ver = parsed.data.version === undefined ? undefined : String(parsed.data.version);
    if (ver !== undefined && !COUNTER.test(ver) && !HASH.test(ver)) return fail(c, 400, "invalid", "version is a number (7) or a content hash (12 hex characters)");
    let environment: string | EnvironmentSpec = ver ? `${name}@${ver}` : name;
    if (spec !== undefined) {
      // An unsaved definition (the editor's form): planned as it is, without saving anything.
      const checked = checkSpec(name, spec);
      if (!checked.ok) return fail(c, 400, "invalid", checked.message);
      environment = checked.spec;
    }
    try {
      return c.json((await planner(c.get("principal"), environment, request ?? {})) as Record<string, unknown>);
    } catch (err) {
      const kind = (err as { kind?: string }).kind;
      if (kind === "invalid") return fail(c, 400, "invalid", (err as Error).message);
      throw err;
    }
  });

  const buildsOff = (c: Context) =>
    fail(c, 404, "builds_off", "Prepared builds aren't set up on this server (they need SBR_KMS_KEY or SBR_SECRETS_KEY, as the hosted router does).");
  const routerFailure = (c: Context, err: unknown) => {
    const kind = (err as { kind?: string }).kind;
    if (kind === "not_found") return fail(c, 404, "not_found", (err as Error).message);
    if (kind === "invalid" || kind === "unsupported") return fail(c, 400, "invalid", (err as Error).message);
    throw err;
  };
  app.get("/v1/environments/:name/builds", guard(["admin", "router"], "read"), async (c) => {
    const builder = opts.environmentBuilds;
    if (!builder) return buildsOff(c);
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const p = c.get("principal");
    if (!(await readOnly(async (q) => getEnvironment(q, await viewerFor(q, p), name)))) return noEnvironment(c, name);
    try {
      const builds = await builder.builds(p, name);
      return c.json({ now: new Date(await dbNow(db)).toISOString(), name, builds: builds.map((b) => buildView(b)) } satisfies EnvironmentBuildsView);
    } catch (err) {
      return routerFailure(c, err);
    }
  });

  const prepareBody = z.object({ providers: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)).min(1).max(50).optional() }).strict();
  app.post("/v1/environments/:name/prepare", guard(["admin"], "environments.manage"), async (c) => {
    const builder = opts.environmentBuilds;
    if (!builder) return buildsOff(c);
    const name = envName(c);
    if (!name) return fail(c, 404, "not_found", "no such environment");
    const parsed = prepareBody.safeParse((await c.req.json().catch(() => undefined)) ?? {});
    if (!parsed.success) return fail(c, 400, "invalid", "send { providers?: [\"e2b\", …] }");
    const p = c.get("principal");
    if (!(await readOnly(async (q) => getEnvironment(q, await viewerFor(q, p), name)))) return noEnvironment(c, name);
    try {
      const out = await builder.prepare(p, name, parsed.data.providers);
      return c.json(
        {
          now: new Date(await dbNow(db)).toISOString(),
          name: out.name,
          version: out.version,
          builds: out.builds.map((b) => buildView(b, true)),
          skipped: out.skipped,
        } satisfies EnvironmentPrepareView,
        202,
      );
    } catch (err) {
      return routerFailure(c, err);
    }
  });

  // ---------------------------------------------------------------- sweep
  app.post("/v1/sweep", async (c) => {
    const token = bearer(c);
    if (opts.sweepToken && token && sameSecret(token, opts.sweepToken)) return c.json(await sweep(db, plugins));
    const p = await plugins.auth.authenticate(token, db);
    if (!p || p.scope !== "admin") return fail(c, 401, "unauthorized", "send the sweep token, or an admin key (or sign-in) to sweep its own account");
    const d = await plugins.entitlements.check(p, "sweep", { db });
    if (!d.ok) return fail(c, d.status, "not_entitled", d.reason);
    return c.json(await sweep(db, plugins, { accountId: p.accountId }));
  });

  // ---------------------------------------------------------------- operator
  // Unset, the endpoint doesn't exist; set, only that exact token reads it. No account key or
  // sign-in reaches it, whatever its scope.
  app.get("/v1/operator/stats", async (c) => {
    if (!opts.operatorToken) return fail(c, 404, "not_found", "no such endpoint");
    const token = bearer(c);
    if (!token || !sameSecret(token, opts.operatorToken)) return fail(c, 401, "unauthorized", "send the operator token");
    c.header("cache-control", "no-store");
    return c.json(await operatorStats(db, intParam(c.req.query("days"), 30, 1, 90)));
  });

  plugins.routes?.(app as unknown as Hono, { db });
  return app;
}
