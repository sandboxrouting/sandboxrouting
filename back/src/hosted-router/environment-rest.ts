// The hosted router's environment writes over its REST API, in the router's own shapes, so that
// `sbr environment create/edit/delete/promote` (src/client/remote.ts) work against
// mcp.sandboxrouting.com with an admin key, as they do against a local server with
// environments.restWrites. The account router's store (PostgresEnvironmentStore) only reads, so
// these requests never reach the router's handler: they are answered here with back's own writes
// (../environments.ts), under the account's lock, compare-and-set, with their events, exactly as
// back's PUT /v1/environments/:name and the dashboard save them.
//
//   PUT    /v1/environments/{name}           {spec, baseVersion: "<version>" | null} → 201 {name, version, hash, spec}
//                                            (200 when it is unchanged); 409 {error, kind, current} when stale
//   DELETE /v1/environments/{name}[?baseVersion=] → {name, deleted: true}; 404 when there is none
//   GET    /v1/environments/{name}/draft     the newest draft {name, version, hash, spec}; 404 when none
//   POST   /v1/environments/{name}/promote   {draft?: "<version or hash>"} → {name, version, hash, spec, was, widens}
//   POST   /v1/environments/{ref}/prepare    {providers?} → 202: builds queued, which the sweep runs
//   POST   /v1/environments/{ref}/check      {providers?, record?} → 200 the check's report: a box per provider
//                                            (at most HOSTED_MAX_CHECK_PROVIDERS, the hosted catalog's), probed,
//                                            killed, each result recorded in the account's ledger unless record: false
//
// Versions are back's counters, as strings ("7"), as the account router's store names them.
// Writes, drafts and prepare take an admin key (or a sign-in) with environments.manage; a router
// key only uses environments (and reads their builds, which the router's handler answers).
// Prepare never runs a build inside the request: `wait: true` is refused, since a build can take
// as long as its setup does, and the hosted router's sweep runs queued builds within its budget.
//
// A check runs inside the request (its report is the answer), so it is capped instead: at most
// HOSTED_MAX_CHECK_PROVIDERS providers per call (src/hosted/checks.ts: Cloud Run's request timeout),
// one live check box per provider (the router's own guard, across requests). Who may: an admin key
// with environments.manage, as for prepare (a person; it makes boxes on the account's keys and its
// results change routing); a router key only when the account's config lets its clients check
// (environments.mcp.mayCheck), the rule the MCP tool check_environment already follows for any key,
// so a client gets the same power over REST as over MCP, no more.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Db } from "../db.js";
import { underAccountLock } from "../keys.js";
import type { Principal, ResolvedPlugins } from "../plugins.js";
import { checkSpec, deleteEnvironment, getEnvironment, latestDraft, promoteDraft, saveEnvironment, viewerFor, type WriteOutcome } from "../environments.js";
import { COUNTER, ENVIRONMENT_NAME } from "../router.js";
import type { EnvironmentCheckReport, PrepareReport } from "./from-router.js";

export interface EnvironmentRestDeps {
  db: Db;
  plugins: ResolvedPlugins;
  /** Queues the environment's builds on the caller's account router (never waits). */
  prepare: (p: Principal, ref: string, providers?: string[]) => Promise<PrepareReport>;
  /**
   * Runs a check on the caller's account router: refused (an `auth` error) for a router key unless
   * the account's config says environments.mcp.mayCheck; providers capped (hostedCheckProviders).
   */
  check: (p: Principal, ref: string, opts: { providers?: string[]; record?: boolean }) => Promise<EnvironmentCheckReport>;
  send: (res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>) => void;
  readJson: (req: IncomingMessage) => Promise<unknown>;
}

type Answer = { status: number; body: unknown };
const routerError = (status: number, kind: string, error: string, extra: Record<string, unknown> = {}): Answer => ({ status, body: { error, kind, ...extra } });

/** A router-shaped version from back's view. */
const versionOf = (v: { name: string; version: number; hash: string; spec: Record<string, unknown> }) => ({ name: v.name, version: String(v.version), hash: v.hash, spec: v.spec });

/** A write's outcome, as the router's REST API answers it. */
function answer(out: WriteOutcome, name: string): Answer {
  switch (out.outcome) {
    case "saved":
      return { status: 201, body: versionOf(out.view) };
    case "unchanged":
      return { status: 200, body: versionOf(out.view) };
    case "deleted":
      return { status: 200, body: { name: out.name, deleted: true } };
    case "promoted":
      return { status: 200, body: versionOf(out.view) };
    case "stale":
      return routerError(409, "conflict", out.view ? `environment ${name} is at version ${out.view.version} now, not the one you started from` : `environment ${name} doesn't exist (any more): save it with no base version to make it`, {
        current: out.view ? String(out.view.version) : null,
      });
    case "taken":
      return routerError(409, "conflict", out.message, { current: null });
    case "not_found":
      return routerError(404, "not_found", out.message);
    case "invalid":
      return routerError(400, "invalid", out.message);
    case "forbidden":
      return routerError(403, "auth", out.message);
  }
}

const STATUS_BY_KIND: Record<string, number> = { invalid: 400, auth: 403, not_found: 404, conflict: 409, unsupported: 501 };

/**
 * Answers the request if it is one of the writes above, and returns true; false leaves it to the
 * router's handler (reads, plans, builds and everything else).
 */
export async function handleEnvironmentWrite(deps: EnvironmentRestDeps, p: Principal, req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1" || parts[1] !== "environments" || !parts[2] || parts.length > 4) return false;
  let ref: string;
  try {
    ref = decodeURIComponent(parts[2]);
  } catch {
    return false;
  }
  const sub = parts[3];
  const kind =
    !sub && method === "PUT"
      ? "save"
      : !sub && method === "DELETE"
        ? "delete"
        : sub === "draft" && method === "GET"
          ? "draft"
          : sub === "promote" && method === "POST"
            ? "promote"
            : sub === "prepare" && method === "POST"
              ? "prepare"
              : sub === "check" && method === "POST"
                ? "check"
                : undefined;
  if (!kind) return false;
  const a = await answerWrite(deps, p, req, url, kind, ref);
  deps.send(res, a.status, a.body);
  return true;
}

/** A router error (`kind`) as its REST answer; anything else is rethrown. */
function kindAnswer(err: unknown): Answer {
  const k = (err as { kind?: string }).kind;
  if (k && k in STATUS_BY_KIND) return routerError(STATUS_BY_KIND[k]!, k, (err as Error).message);
  throw err;
}

async function answerCheck(deps: EnvironmentRestDeps, p: Principal, req: IncomingMessage, ref: string): Promise<Answer> {
  if (p.scope === "admin") {
    const d = await deps.plugins.entitlements.check(p, "environments.manage", { db: deps.db });
    if (!d.ok) return routerError(d.status, "auth", d.reason);
  }
  const b = (await deps.readJson(req)) ?? {};
  if (typeof b !== "object" || Array.isArray(b)) return routerError(400, "invalid", "the body is {providers?, record?}");
  const { providers, record } = b as { providers?: unknown; record?: unknown };
  if (providers !== undefined && !(Array.isArray(providers) && providers.every((x) => typeof x === "string"))) return routerError(400, "invalid", "providers must be a list of provider ids");
  if (record !== undefined && typeof record !== "boolean") return routerError(400, "invalid", "record is true or false");
  try {
    return { status: 200, body: await deps.check(p, ref, { ...(providers ? { providers: providers as string[] } : {}), ...(record === false ? { record: false } : {}) }) };
  } catch (err) {
    return kindAnswer(err);
  }
}

async function answerWrite(deps: EnvironmentRestDeps, p: Principal, req: IncomingMessage, url: URL, kind: "save" | "delete" | "draft" | "promote" | "prepare" | "check", ref: string): Promise<Answer> {
  const { db, plugins } = deps;
  if (kind === "check") return answerCheck(deps, p, req, ref);
  // Drafts are an editor's business: to a router key there is none.
  if (kind === "draft" && p.scope !== "admin") return routerError(404, "not_found", `environment ${ref} has no draft`);
  if (p.scope !== "admin") {
    return routerError(403, "auth", "only an admin key (or a person signed in on the dashboard) changes or prepares environments; a router key only uses them");
  }
  const d = await plugins.entitlements.check(p, "environments.manage", { db });
  if (!d.ok) return routerError(d.status, "auth", d.reason);

  if (kind === "prepare") {
    const b = (await deps.readJson(req)) ?? {};
    if (typeof b !== "object" || Array.isArray(b)) return routerError(400, "invalid", "the body is {providers?}");
    const { providers, wait } = b as { providers?: unknown; wait?: unknown };
    if (providers !== undefined && !(Array.isArray(providers) && providers.every((x) => typeof x === "string"))) return routerError(400, "invalid", "providers must be a list of provider ids");
    if (wait === true) {
      const name = ref.split("@", 1)[0];
      return routerError(400, "invalid", `the hosted router doesn't build inside a request: it queues the builds and its sweep runs them. Prepare without wait, then follow GET /v1/environments/${name}/builds (sbr environment builds ${name})`);
    }
    try {
      return { status: 202, body: await deps.prepare(p, ref, providers as string[] | undefined) };
    } catch (err) {
      return kindAnswer(err);
    }
  }

  const name = ref;
  if (!ENVIRONMENT_NAME.test(name)) return routerError(kind === "save" ? 400 : 404, kind === "save" ? "invalid" : "not_found", `"${name}" is not an environment name`);

  if (kind === "draft") {
    const draft = await db.tx(async (q) => latestDraft(q, await viewerFor(q, p), name), { isolation: "repeatable read", readOnly: true });
    return draft ? { status: 200, body: versionOf(draft) } : routerError(404, "not_found", `environment ${name} has no draft`);
  }

  if (kind === "save") {
    const b = await deps.readJson(req);
    if (!b || typeof b !== "object" || Array.isArray(b) || (b as { spec?: unknown }).spec === undefined) return routerError(400, "invalid", "the body is {spec, baseVersion}");
    const base = (b as { baseVersion?: unknown }).baseVersion;
    if (base !== undefined && base !== null && !(typeof base === "string" && COUNTER.test(base))) {
      return routerError(400, "invalid", "baseVersion is the version the change was made from (a number here), or null for a new environment");
    }
    const checked = checkSpec(name, (b as { spec: unknown }).spec);
    if (!checked.ok) return routerError(400, "invalid", checked.message);
    const out = await underAccountLock(db, plugins.auth, p, async (q) => saveEnvironment(q, p, await viewerFor(q, p), { spec: checked.spec, baseVersion: typeof base === "string" ? Number(base) : 0 }));
    return "unauthorized" in out ? revoked() : answer(out.value, name);
  }

  if (kind === "delete") {
    const given = url.searchParams.get("baseVersion");
    if (given !== null && !COUNTER.test(given)) return routerError(400, "invalid", "baseVersion is the version you saw (a number here)");
    const out = await underAccountLock(db, plugins.auth, p, async (q): Promise<WriteOutcome> => {
      const v = await viewerFor(q, p);
      // Without a base version: whatever is current (the router's delete takes it as optional).
      const base = given !== null ? Number(given) : (await getEnvironment(q, v, name))?.currentVersion;
      if (base === undefined) return { outcome: "not_found", message: `environment "${name}" not found` };
      return deleteEnvironment(q, p, v, name, base);
    });
    return "unauthorized" in out ? revoked() : answer(out.value, name);
  }

  // promote
  const b = (await deps.readJson(req)) ?? {};
  if (typeof b !== "object" || Array.isArray(b)) return routerError(400, "invalid", "the body is {draft?}");
  const reviewed = (b as { draft?: unknown }).draft;
  if (reviewed !== undefined && typeof reviewed !== "string") return routerError(400, "invalid", "draft is the version (or hash) of the draft you reviewed");
  const out = await underAccountLock(db, plugins.auth, p, async (q): Promise<Answer> => {
    const v = await viewerFor(q, p);
    const draft = await latestDraft(q, v, name);
    if (!draft) return routerError(404, "not_found", `environment ${name} has no draft to promote`);
    // Only the draft a person reviewed: one proposed since is refused, not promoted unseen.
    if (reviewed !== undefined && reviewed !== String(draft.version) && reviewed !== draft.hash) {
      return routerError(409, "conflict", `the draft of ${name} is now ${draft.version}, not ${reviewed} (it was replaced after you reviewed it); review it again`, { current: String(draft.version) });
    }
    const r = await promoteDraft(q, p, v, name, draft.version, draft.currentVersion);
    if (r.outcome !== "promoted") return answer(r, name);
    return { status: 200, body: { ...versionOf(r.view), was: String(draft.currentVersion), widens: r.widens } };
  });
  return "unauthorized" in out ? revoked() : out.value;
}

const revoked = (): Answer => routerError(401, "auth", "this key was revoked, or its account disabled, meanwhile");
