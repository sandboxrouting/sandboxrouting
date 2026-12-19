// Environments on the hosted router: reads that never return a secret value (definitions hold
// references only, and the table's CHECK refuses a value), and writes that are compare-and-set on
// the version the caller saw. Writes run under the account's lock with the caller's authority
// re-checked there (app.ts, tools.ts: underAccountLock), and write their event in the same
// transaction, so the history can't miss a change or show one that didn't happen.
//
// Who sees what (docs/environments-plan.md, section 11):
//
//   account scope   every admin key and sign-in of the account, and router keys whose
//                   `environments` globs match the name
//   member scope    only the sign-ins of its owner
//   drafts          only callers who may edit (admin keys and sign-ins); nobody can create a
//                   sandbox from one until a person promotes it
//
// PostgresEnvironmentStore is the router's EnvironmentStore over these tables for one caller, read
// on every call: the account router (hosted-router/account.ts) uses it to resolve `environment`.

import type { Db, Queryable } from "./db.js";
import { iso } from "./db.js";
import type { Principal } from "./plugins.js";
import { sessionUser } from "./sessions.js";
import { dbNow } from "./derive.js";
import { specChanges } from "./environment-diff.js";
import {
  COUNTER,
  HASH,
  environmentHash,
  environmentStoredSchema,
  formatIssues,
  parseEnvironmentRef,
  parseStoredEnvironment,
  widenings,
  type EnvironmentSpec,
  type EnvironmentStore,
  type EnvironmentSummary,
  type EnvironmentVersion,
} from "./router.js";
import type {
  EnvironmentEventView,
  EnvironmentEventsView,
  EnvironmentListItem,
  EnvironmentScope,
  EnvironmentVersionsView,
  EnvironmentView,
  EnvironmentsView,
} from "./api.js";

/** What one caller may see and do with the account's environments. */
export interface Viewer {
  accountId: string;
  /** A signed-in person: also sees their own member-scope environments. */
  userId?: string;
  /** Router keys: the name globs it may read and use. Undefined: every account-scope name. */
  allow?: string[];
  /** May save, delete, promote and see drafts: admin keys and sign-ins. */
  editor: boolean;
  /** The sweep: sees every environment of the account, member scope too, to resolve what boxes were made from. */
  everything?: boolean;
}

/** `*` any run of characters, `?` one; names are `[a-z0-9-]`, so nothing else needs escaping. */
export function globMatch(glob: string, name: string): boolean {
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  return re.test(name);
}

/** A list of globs an API key may carry: at most 100, each `[a-z0-9*?-]{1,64}`. Mirrors the column's CHECK. */
export const ENVIRONMENT_GLOB = /^[a-z0-9*?-]{1,64}$/;

export async function viewerFor(q: Queryable, p: Principal): Promise<Viewer> {
  if (p.via === "session") {
    const user = await sessionUser(q, p.credentialId);
    return { accountId: p.accountId, editor: p.scope === "admin", ...(user ? { userId: user.id } : {}) };
  }
  if (p.scope === "router") {
    const { rows } = await q.query<{ environments: string[] }>("SELECT environments FROM api_keys WHERE id = $1 AND account_id = $2", [p.credentialId, p.accountId]);
    // A router key this table doesn't know (another auth plugin's) may use none.
    return { accountId: p.accountId, editor: false, allow: rows[0]?.environments ?? [] };
  }
  return { accountId: p.accountId, editor: p.scope === "admin" };
}

interface EnvRow {
  name: string;
  scope: EnvironmentScope;
  owner_user: string | null;
  state: "active" | "deleted";
  current_version: number;
}

function visible(v: Viewer, row: EnvRow): boolean {
  if (v.everything) return true;
  if (row.scope === "member" && (!v.userId || row.owner_user !== v.userId)) return false;
  if (v.allow && !v.allow.some((g) => globMatch(g, row.name))) return false;
  return true;
}

/** Who did it, readable: a person's login, "key <name>", else the stored "session:<id>"/"key:<id>". */
const actorName = (col: string) => `COALESCE(
  CASE WHEN ${col} LIKE 'session:%' THEN (SELECT u.login FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id::text = substr(${col}, 9))
       WHEN ${col} LIKE 'key:%' THEN (SELECT 'key ' || k.name FROM api_keys k WHERE k.id::text = substr(${col}, 5)) END,
  ${col})`;

const by = (p: Principal) => `${p.via}:${p.credentialId}`;
const nowIso = async (q: Queryable) => new Date(await dbNow(q)).toISOString();

async function envRow(q: Queryable, accountId: string, name: string, forUpdate = false): Promise<EnvRow | undefined> {
  const { rows } = await q.query<EnvRow>(
    `SELECT name, scope, owner_user, state, current_version FROM environments WHERE account_id = $1 AND name = $2${forUpdate ? " FOR UPDATE" : ""}`,
    [accountId, name],
  );
  return rows[0];
}

interface VersionRow {
  version: number;
  hash: string;
  status: "draft" | "published";
  spec: Record<string, unknown> | string;
  note: string | null;
  created_at: Date | string;
  created_by: string;
}

const VERSION_COLUMNS = `version, hash, status, spec, note, created_at, ${actorName("created_by")} AS created_by`;
const specOf = (s: VersionRow["spec"]) => (typeof s === "string" ? (JSON.parse(s) as Record<string, unknown>) : s);

function view(now: string, row: EnvRow, v: VersionRow): EnvironmentView {
  return {
    now,
    name: row.name,
    scope: row.scope,
    version: v.version,
    hash: v.hash,
    status: v.status,
    currentVersion: row.current_version,
    spec: specOf(v.spec),
    note: v.note,
    createdAt: iso(v.created_at),
    createdBy: v.created_by,
  };
}

/**
 * The version a reference names, if the caller may see it: no version, the current one (an active
 * environment only); `7`, that counted version; a 12-hex hash, the newest version with that
 * content. Drafts only for editors and only with `drafts`. A deleted environment's versions still
 * resolve by number or hash: a box or job made from one may need it.
 */
async function resolveVersion(q: Queryable, v: Viewer, row: EnvRow, version: string | undefined, drafts: boolean): Promise<VersionRow | undefined> {
  const status = drafts && v.editor ? "" : " AND status = 'published'";
  if (version === undefined) {
    if (row.state !== "active") return undefined;
    const { rows } = await q.query<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM environment_versions WHERE account_id = $1 AND name = $2 AND version = $3`, [
      v.accountId,
      row.name,
      row.current_version,
    ]);
    return rows[0];
  }
  if (COUNTER.test(version) && !HASH.test(version)) {
    const { rows } = await q.query<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM environment_versions WHERE account_id = $1 AND name = $2 AND version = $3${status}`, [
      v.accountId,
      row.name,
      Number(version),
    ]);
    return rows[0];
  }
  if (HASH.test(version)) {
    const { rows } = await q.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM environment_versions WHERE account_id = $1 AND name = $2 AND hash = $3${status} ORDER BY version DESC LIMIT 1`,
      [v.accountId, row.name, version],
    );
    return rows[0];
  }
  return undefined;
}

// ---------------------------------------------------------------- reads

export async function listEnvironments(q: Queryable, v: Viewer): Promise<EnvironmentsView> {
  const { rows } = await q.query<EnvRow & { hash: string; description: string | null; updated_at: Date | string; updated_by: string; drafts: number }>(
    `SELECT e.name, e.scope, e.owner_user, e.state, e.current_version, v.hash, v.spec->>'description' AS description, e.updated_at,
       ${actorName("e.updated_by")} AS updated_by,
       (SELECT count(*)::int FROM environment_versions d WHERE d.account_id = e.account_id AND d.name = e.name AND d.status = 'draft') AS drafts
     FROM environments e JOIN environment_versions v ON v.account_id = e.account_id AND v.name = e.name AND v.version = e.current_version
     WHERE e.account_id = $1 AND e.state = 'active' ORDER BY e.name`,
    [v.accountId],
  );
  const environments: EnvironmentListItem[] = rows
    .filter((r) => visible(v, r))
    .map((r) => ({
      name: r.name,
      scope: r.scope,
      version: r.current_version,
      hash: r.hash,
      ...(r.description === null ? {} : { description: r.description }),
      updatedAt: iso(r.updated_at),
      updatedBy: r.updated_by,
      drafts: v.editor ? r.drafts : 0,
    }));
  return { now: await nowIso(q), environments, mayEdit: v.editor };
}

/** One version by name and optional version (counter or hash); undefined when the caller can't see it. */
export async function getEnvironment(q: Queryable, v: Viewer, name: string, version?: string): Promise<EnvironmentView | undefined> {
  const row = await envRow(q, v.accountId, name);
  if (!row || !visible(v, row)) return undefined;
  const ver = await resolveVersion(q, v, row, version, true);
  return ver && view(await nowIso(q), row, ver);
}

/**
 * The newest draft of an active environment, if the caller may see drafts (an editor): what the
 * router's `draft(name)` answers on the hosted router (hosted-router/environment-rest.ts).
 */
export async function latestDraft(q: Queryable, v: Viewer, name: string): Promise<EnvironmentView | undefined> {
  if (!v.editor) return undefined;
  const row = await envRow(q, v.accountId, name);
  if (!row || !visible(v, row) || row.state !== "active") return undefined;
  const { rows } = await q.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM environment_versions WHERE account_id = $1 AND name = $2 AND status = 'draft' ORDER BY version DESC LIMIT 1`,
    [v.accountId, name],
  );
  return rows[0] && view(await nowIso(q), row, rows[0]);
}

export async function listVersions(q: Queryable, v: Viewer, name: string): Promise<EnvironmentVersionsView | undefined> {
  const row = await envRow(q, v.accountId, name);
  if (!row || !visible(v, row) || row.state !== "active") return undefined;
  const { rows } = await q.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM environment_versions WHERE account_id = $1 AND name = $2${v.editor ? "" : " AND status = 'published'"} ORDER BY version DESC LIMIT 200`,
    [v.accountId, name],
  );
  return {
    now: await nowIso(q),
    name,
    currentVersion: row.current_version,
    versions: rows.map((r) => ({ version: r.version, hash: r.hash, status: r.status, current: r.version === row.current_version, note: r.note, createdAt: iso(r.created_at), createdBy: r.created_by })),
  };
}

export async function listEvents(q: Queryable, v: Viewer, name: string, limit = 100): Promise<EnvironmentEventsView | undefined> {
  const row = await envRow(q, v.accountId, name);
  if (!row || !visible(v, row) || row.state !== "active") return undefined;
  const { rows } = await q.query<{ id: string | number; at: Date | string; actor: string; action: EnvironmentEventView["action"]; version: number | null; diff: unknown }>(
    `SELECT id, at, ${actorName("actor")} AS actor, action, version, diff FROM environment_events WHERE account_id = $1 AND name = $2 ORDER BY id DESC LIMIT $3`,
    [v.accountId, name, limit],
  );
  return {
    now: await nowIso(q),
    name,
    events: rows
      // A draft is an editor's business: router keys see what was published.
      .filter((r) => v.editor || r.action !== "draft")
      .map((r) => {
        const d = (typeof r.diff === "string" ? JSON.parse(r.diff) : r.diff) as { changes?: EnvironmentEventView["changes"]; widens?: string[] };
        return { id: Number(r.id), at: iso(r.at), actor: r.actor, action: r.action, version: r.version, changes: d.changes ?? [], widens: d.widens ?? [] };
      }),
  };
}

// ---------------------------------------------------------------- writes

/** Checks a definition a person sent, with the router's schema; the name filled in from the path. */
export function checkSpec(name: string, raw: unknown): { ok: true; spec: EnvironmentSpec } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: "spec must be an object" };
  const given = (raw as { name?: unknown }).name;
  if (given !== undefined && given !== name) return { ok: false, message: `spec.name is "${String(given)}", but this is ${name}` };
  const parsed = environmentStoredSchema.safeParse({ ...raw, name });
  if (!parsed.success) return { ok: false, message: formatIssues(parsed.error, "spec") };
  if (JSON.stringify(parsed.data).length > 256 * 1024) return { ok: false, message: "a definition may be at most 256 KiB" };
  return { ok: true, spec: parsed.data as EnvironmentSpec };
}

export interface SaveInput {
  spec: EnvironmentSpec;
  /** The current version the caller saw: 0 for a name with no environment (or a deleted one). */
  baseVersion: number;
  /** Only when creating; an existing environment keeps its scope. Default account. */
  scope?: EnvironmentScope;
  note?: string;
  /** Save as a draft: a proposal nobody can use until a person promotes it. */
  draft?: boolean;
}

export type WriteOutcome =
  | { outcome: "saved"; view: EnvironmentView; widens: string[]; created: boolean }
  | { outcome: "unchanged"; view: EnvironmentView }
  | { outcome: "promoted"; view: EnvironmentView; widens: string[] }
  | { outcome: "deleted"; name: string; version: number }
  /** The current version isn't the one the caller saw: `view` is how it stands now (absent: there is none). */
  | { outcome: "stale"; view?: EnvironmentView }
  | { outcome: "not_found"; message: string }
  /** The name belongs to someone else's member-scope environment. */
  | { outcome: "taken"; message: string }
  | { outcome: "invalid"; message: string }
  | { outcome: "forbidden"; message: string };

async function currentView(q: Queryable, v: Viewer, name: string): Promise<EnvironmentView | undefined> {
  return getEnvironment(q, v, name);
}

async function writeEvent(q: Queryable, accountId: string, name: string, actor: string, action: EnvironmentEventView["action"], version: number | null, before: unknown, after: unknown) {
  const diff = action === "delete" ? { changes: [], widens: [] } : { changes: specChanges(before ?? {}, after), widens: widenings(before, after) };
  await q.query("INSERT INTO environment_events (account_id, name, actor, action, version, diff) VALUES ($1, $2, $3, $4, $5, $6)", [
    accountId,
    name,
    actor,
    action,
    version,
    JSON.stringify(diff),
  ]);
  return diff.widens;
}

/**
 * Saves a new version of `spec.name` if its current version is still `baseVersion`. The caller
 * holds the account's lock (underAccountLock) and has checked the spec (checkSpec).
 */
export async function saveEnvironment(q: Queryable, p: Principal, v: Viewer, input: SaveInput): Promise<WriteOutcome> {
  // A draft changes nothing anyone uses, so a router key may propose one (hosted MCP, when the
  // account allows it); publishing stays with people.
  if (!v.editor && !input.draft) return { outcome: "forbidden", message: "only admin keys and signed-in members may change environments: a router key only uses them" };
  const name = input.spec.name;
  const row = await envRow(q, v.accountId, name, true);
  if (row && !visible(v, row)) {
    return v.editor ? { outcome: "taken", message: `${name} is another member's own environment; pick another name` } : { outcome: "not_found", message: `no environment ${name}` };
  }
  const active = row?.state === "active";
  const seen = active ? row.current_version : 0;
  if (input.draft && !active) return { outcome: "not_found", message: `a draft proposes a change to an environment that exists; ${name} doesn't` };
  if (input.baseVersion !== seen) return { outcome: "stale", ...(active ? { view: await currentView(q, v, name) } : {}) };

  let scope: EnvironmentScope;
  let owner: string | null;
  if (active) {
    if (input.scope && input.scope !== row.scope) return { outcome: "invalid", message: `${name} is ${row.scope}-scoped; to change that, delete it and make it again` };
    scope = row.scope;
    owner = row.owner_user;
  } else {
    // A deleted name keeps its versions, and who may see them follows the name's scope: a box or
    // job made from an old version still resolves it. So a name made again keeps its scope (and
    // owner, which visible() checked above); taking it over in another scope would hide the old
    // versions from everyone who used them, or show one person's own versions to the account.
    scope = input.scope ?? row?.scope ?? "account";
    if (row && scope !== row.scope) {
      return { outcome: "invalid", message: `${name} was ${row.scope}-scoped, and its versions stay so for the boxes and jobs made from them: make it ${row.scope}-scoped again, or pick another name` };
    }
    if (scope === "member" && !v.userId) return { outcome: "invalid", message: "a member-scoped environment belongs to a signed-in person; an API key can only make account-scoped ones" };
    owner = scope === "member" ? v.userId! : null;
  }

  const hash = environmentHash(input.spec);
  let before: Record<string, unknown> | undefined;
  if (active) {
    const cur = await resolveVersion(q, v, row, undefined, false);
    if (cur) {
      before = specOf(cur.spec);
      if (!input.draft && cur.hash === hash) return { outcome: "unchanged", view: view(await nowIso(q), row, cur) };
    }
  }
  const { rows: next } = await q.query<{ n: number }>("SELECT COALESCE(max(version), 0) + 1 AS n FROM environment_versions WHERE account_id = $1 AND name = $2", [v.accountId, name]);
  const version = Number(next[0]!.n);
  const actor = by(p);
  if (!row) {
    await q.query(`INSERT INTO environments (account_id, name, scope, owner_user, state, current_version, updated_by) VALUES ($1, $2, $3, $4, 'active', $5, $6)`, [
      v.accountId,
      name,
      scope,
      owner,
      version,
      actor,
    ]);
  } else if (!input.draft) {
    await q.query(
      `UPDATE environments SET scope = $3, owner_user = $4, state = 'active', current_version = $5, updated_by = $6, updated_at = now() WHERE account_id = $1 AND name = $2`,
      [v.accountId, name, scope, owner, version, actor],
    );
  }
  await q.query(`INSERT INTO environment_versions (account_id, name, version, spec, hash, note, created_by, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
    v.accountId,
    name,
    version,
    JSON.stringify(input.spec),
    hash,
    input.note ?? null,
    actor,
    input.draft ? "draft" : "published",
  ]);
  const widens = await writeEvent(q, v.accountId, name, actor, input.draft ? "draft" : active ? "update" : "create", version, before, input.spec);
  // The proposer of a draft sees what they proposed, editor or not.
  const saved = await getEnvironment(q, { ...v, editor: true }, name, String(version));
  return { outcome: "saved", view: saved!, widens, created: !active };
}

/** Marks an environment deleted if its current version is still `baseVersion`. Its versions stay. */
export async function deleteEnvironment(q: Queryable, p: Principal, v: Viewer, name: string, baseVersion: number): Promise<WriteOutcome> {
  if (!v.editor) return { outcome: "forbidden", message: "only admin keys and signed-in members may delete environments" };
  const row = await envRow(q, v.accountId, name, true);
  if (!row || !visible(v, row) || row.state !== "active") return { outcome: "not_found", message: `no environment ${name}` };
  if (row.current_version !== baseVersion) return { outcome: "stale", view: await currentView(q, v, name) };
  await q.query("UPDATE environments SET state = 'deleted', updated_by = $3, updated_at = now() WHERE account_id = $1 AND name = $2", [v.accountId, name, by(p)]);
  await writeEvent(q, v.accountId, name, by(p), "delete", null, undefined, undefined);
  return { outcome: "deleted", name, version: row.current_version };
}

/**
 * Publishes a draft and makes it current, if the current version is still `baseVersion` (the one
 * the person compared the draft against). A version's status only ever goes draft → published.
 */
export async function promoteDraft(q: Queryable, p: Principal, v: Viewer, name: string, version: number, baseVersion: number): Promise<WriteOutcome> {
  if (!v.editor) return { outcome: "forbidden", message: "only admin keys and signed-in members may promote a draft: that is the approval" };
  const row = await envRow(q, v.accountId, name, true);
  if (!row || !visible(v, row) || row.state !== "active") return { outcome: "not_found", message: `no environment ${name}` };
  if (row.current_version !== baseVersion) return { outcome: "stale", view: await currentView(q, v, name) };
  const draft = await resolveVersion(q, v, row, String(version), true);
  if (!draft) return { outcome: "not_found", message: `${name} has no version ${version}` };
  if (draft.status !== "draft") return { outcome: "invalid", message: `${name}@${version} is already published` };
  const cur = await resolveVersion(q, v, row, undefined, false);
  await q.query("UPDATE environment_versions SET status = 'published' WHERE account_id = $1 AND name = $2 AND version = $3 AND status = 'draft'", [v.accountId, name, version]);
  await q.query("UPDATE environments SET current_version = $3, updated_by = $4, updated_at = now() WHERE account_id = $1 AND name = $2", [v.accountId, name, version, by(p)]);
  const widens = await writeEvent(q, v.accountId, name, by(p), "promote", version, cur ? specOf(cur.spec) : undefined, specOf(draft.spec));
  return { outcome: "promoted", view: (await getEnvironment(q, v, name))!, widens };
}

// ---------------------------------------------------------------- the router's store

/** Whom a store resolves for: a caller (its scope, sign-in and key allow list apply), or the sweep. */
export type StoreFor = { principal: Principal } | { accountId: string };

/**
 * The router's EnvironmentStore over one account's tables, for one caller: published versions
 * only, filtered by what the caller may see. Nothing is cached: each call reads the database, so a
 * save, a promotion or a key's narrowed allow list applies to the next request.
 */
export class PostgresEnvironmentStore implements EnvironmentStore {
  constructor(
    private readonly db: Db,
    private readonly who: StoreFor,
  ) {}

  private viewer(q: Queryable): Promise<Viewer> {
    return "principal" in this.who ? viewerFor(q, this.who.principal) : Promise.resolve({ accountId: this.who.accountId, editor: false, everything: true });
  }

  async list(): Promise<EnvironmentSummary[]> {
    return this.db.tx(
      async (q) => {
        const v = await this.viewer(q);
        return (await listEnvironments(q, v)).environments.map((e) => ({ name: e.name, version: String(e.version), hash: e.hash, ...(e.description === undefined ? {} : { description: e.description }) }));
      },
      { isolation: "repeatable read", readOnly: true },
    );
  }

  async get(ref: string): Promise<EnvironmentVersion | undefined> {
    const r = parseEnvironmentRef(ref);
    if (!r) return undefined;
    return this.db.tx(
      async (q) => {
        const v = await this.viewer(q);
        const row = await envRow(q, v.accountId, r.name);
        if (!row || !visible(v, row)) return undefined;
        const ver = await resolveVersion(q, v, row, r.version, false);
        if (!ver) return undefined;
        const spec = parseStoredEnvironment(specOf(ver.spec), `environment ${r.name}@${ver.version}`);
        return { name: row.name, version: String(ver.version), hash: ver.hash, spec };
      },
      { isolation: "repeatable read", readOnly: true },
    );
  }
}

/**
 * Why an account's routing config can't hold these environment settings on the hosted router, or
 * undefined: definitions live in the environments tables (the dashboard's Environments page, PUT
 * /v1/environments/:name), and there is no directory to read.
 */
export function configEnvironmentsProblem(config: Record<string, unknown>): string | undefined {
  const e = config["environments"];
  if (!e || typeof e !== "object" || Array.isArray(e)) return undefined;
  for (const k of ["definitions", "dir", "restWrites"]) {
    if (k in e) return `environments.${k} isn't used on the hosted router: save environments on the Environments page (or PUT /v1/environments/:name)`;
  }
  // Building images needs Docker where the router runs, which the hosted router doesn't have (plan 7.3).
  if ("imageBuilder" in e) return "environments.imageBuilder isn't available on the hosted router: it builds with Docker on the router's own machine";
  return undefined;
}
