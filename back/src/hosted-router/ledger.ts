// The hosted router's ledger: the router's Ledger (src/core/ledger.ts) on Postgres, one row per
// account in router_ledgers. The same contract as FileLedger: `update` runs its function on fresh
// data under a lock and saves the result whole if it changed.
//
// The lock is the account's row lock (lockAccount), the one every write about an account takes
// first, so the ledger, ingest and the vault never wait on each other in different orders. Under
// it, the caller's authority is checked again: a router key revoked while a create was on its way
// can't record what that create made (the router then deletes the box it can't record).
//
// After a write that changed something, `afterWrite` runs in the same transaction: the hosted
// router applies the changes to the dashboard's tables there, so a rolled-back write leaves no
// trace in them and nothing is left to deliver later.
//
// Prepared builds (`LedgerData.environmentBuilds`) live in their own table, environment_builds
// (migration 0008), not in the JSON: read with the ledger, and what an update changed (added,
// changed, gone) written in its transaction, under the same lock. The JSON keeps an empty map. A
// ledger saved before the table had builds keeps them until its next write moves them over.

import type { Db, Queryable } from "../db.js";
import { lockAccount } from "../keys.js";
import {
  BUILD_STATES,
  buildKey,
  emptyLedger,
  newOutbox,
  SandboxRouterError,
  validateJob,
  validateRecord,
  type BuildRecord,
  type Ledger,
  type LedgerData,
  type OutboxData,
} from "./from-router.js";

export interface PostgresLedgerHooks {
  /** Under the account's lock: whether this write may go ahead (the caller's key still active). Absent: always. */
  authorized?: (q: Queryable, account: { status: string }) => Promise<boolean>;
  /** In the write's transaction, after `fn` changed the data: `report` is saved with it. */
  afterWrite?: (q: Queryable, data: LedgerData, report: OutboxData) => Promise<void>;
}

/** The install the hosted router reports as, on every account (install ids are 8 to 64 characters). */
export const HOSTED_INSTALL = "ins_hosted";

/** What the hosted router's reports start from: an outbox whose install is HOSTED_INSTALL. */
export const newHostedReport = (): OutboxData => ({ ...newOutbox(), installId: HOSTED_INSTALL });

/** Ledger data as stored, checked the way FileLedger checks its file. */
export function ledgerFrom(raw: unknown, accountId: string): LedgerData {
  if (raw === undefined || raw === null) return emptyLedger();
  const data = (typeof raw === "string" ? JSON.parse(raw) : raw) as LedgerData;
  if (data.version !== 1) throw new Error(`account ${accountId}: unknown ledger version ${String(data.version)}`);
  data.archivedUsd ??= {};
  data.health ??= {};
  data.jobs ??= {};
  data.environmentBuilds ??= {};
  data.environmentChecks ??= {};
  data.marks ??= [];
  data.sandboxes ??= {};
  for (const rec of Object.values(data.sandboxes)) {
    const problem = validateRecord(rec);
    if (problem) throw new Error(`account ${accountId}: sandbox ${rec.id}: ${problem}`);
  }
  for (const job of Object.values(data.jobs)) {
    const problem = validateJob(job);
    if (problem) throw new Error(`account ${accountId}: job ${job.id}: ${problem}`);
  }
  return data;
}

interface BuildRow {
  name: string;
  hash: string;
  provider: string;
  version: string;
  artifact: string;
  state: string;
  via: string;
  prepare_version: string;
  attempts: number;
  ref: string | null;
  bytes: string | number | null;
  expires_at: Date | string | null;
  build_ms: number | null;
  setup_ms: number | null;
  last_error: string | null;
  uncacheable: string | null;
  lease_owner: string | null;
  lease_until: Date | string | null;
  not_before: Date | string | null;
  sandbox_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  ready_at: Date | string | null;
  used_at: Date | string | null;
  retired_at: Date | string | null;
}

const iso = (v: Date | string) => new Date(v).toISOString();

/** A row of environment_builds as the router's build record. */
export function buildFromRow(r: BuildRow): BuildRecord {
  const opt = <K extends keyof BuildRecord>(k: K, v: BuildRecord[K] | null | undefined): Partial<BuildRecord> => (v === null || v === undefined ? {} : { [k]: v });
  const time = (v: Date | string | null) => (v === null ? undefined : iso(v));
  return {
    key: buildKey(r.name, r.hash, r.provider),
    environment: r.name,
    version: r.version,
    hash: r.hash,
    provider: r.provider,
    artifact: r.artifact,
    state: r.state as BuildRecord["state"],
    via: r.via as BuildRecord["via"],
    prepareVersion: r.prepare_version,
    attempts: r.attempts,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    ...opt("ref", r.ref),
    ...opt("bytes", r.bytes === null ? null : Number(r.bytes)),
    ...opt("expiresAt", time(r.expires_at)),
    ...opt("buildMs", r.build_ms),
    ...opt("setupMs", r.setup_ms),
    ...opt("lastError", r.last_error),
    ...opt("uncacheable", r.uncacheable),
    ...(r.lease_owner !== null && r.lease_until !== null ? { lease: { owner: r.lease_owner, until: iso(r.lease_until) } } : {}),
    ...opt("notBefore", time(r.not_before)),
    ...opt("readyAt", time(r.ready_at)),
    ...opt("usedAt", time(r.used_at)),
    ...opt("retiredAt", time(r.retired_at)),
    ...opt("sandboxId", r.sandbox_id),
  };
}

const BUILD_COLUMNS = [
  "name", "hash", "provider", "version", "artifact", "state", "via", "prepare_version", "attempts", "ref", "bytes", "expires_at", "build_ms", "setup_ms",
  "last_error", "uncacheable", "lease_owner", "lease_until", "not_before", "sandbox_id", "created_at", "updated_at", "ready_at", "used_at", "retired_at",
] as const;

function buildValues(b: BuildRecord): unknown[] {
  const v: Record<(typeof BUILD_COLUMNS)[number], unknown> = {
    name: b.environment,
    hash: b.hash,
    provider: b.provider,
    version: b.version,
    artifact: b.artifact,
    state: b.state,
    via: b.via,
    prepare_version: b.prepareVersion,
    attempts: b.attempts,
    ref: b.ref ?? null,
    bytes: b.bytes ?? null,
    expires_at: b.expiresAt ?? null,
    build_ms: b.buildMs === undefined ? null : Math.round(b.buildMs),
    setup_ms: b.setupMs === undefined ? null : Math.round(b.setupMs),
    last_error: b.lastError ?? null,
    uncacheable: b.uncacheable ?? null,
    lease_owner: b.lease?.owner ?? null,
    lease_until: b.lease?.until ?? null,
    not_before: b.notBefore ?? null,
    sandbox_id: b.sandboxId ?? null,
    created_at: b.createdAt,
    updated_at: b.updatedAt,
    ready_at: b.readyAt ?? null,
    used_at: b.usedAt ?? null,
    retired_at: b.retiredAt ?? null,
  };
  return BUILD_COLUMNS.map((c) => v[c]);
}

const UPSERT_BUILD = `INSERT INTO environment_builds (account_id, ${BUILD_COLUMNS.join(", ")})
  VALUES ($1, ${BUILD_COLUMNS.map((_, i) => `$${i + 2}`).join(", ")})
  ON CONFLICT (account_id, name, hash, provider) DO UPDATE SET ${BUILD_COLUMNS.slice(3)
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(", ")}`;

/** The account's builds, by key. */
async function readBuilds(q: Queryable, accountId: string): Promise<Record<string, BuildRecord>> {
  const { rows } = await q.query<BuildRow>(`SELECT ${BUILD_COLUMNS.join(", ")} FROM environment_builds WHERE account_id = $1`, [accountId]);
  const out: Record<string, BuildRecord> = {};
  for (const r of rows) {
    const b = buildFromRow(r);
    out[b.key] = b;
  }
  return out;
}

/** Writes what changed between `before` (the table's rows) and `after` (the ledger's builds after an update). */
async function writeBuilds(q: Queryable, accountId: string, before: Record<string, BuildRecord>, after: Record<string, BuildRecord>): Promise<void> {
  for (const [key, b] of Object.entries(after)) {
    if (key !== buildKey(b.environment, b.hash, b.provider)) throw new Error(`account ${accountId}: build ${key} is filed under the wrong key`);
    if (!BUILD_STATES.includes(b.state)) throw new Error(`account ${accountId}: build ${key}: unknown state ${String(b.state)}`);
    const was = before[key];
    if (was && JSON.stringify(was) === JSON.stringify(b)) continue;
    await q.query(UPSERT_BUILD, [accountId, ...buildValues(b)]);
  }
  for (const [key, b] of Object.entries(before)) {
    if (after[key]) continue;
    await q.query("DELETE FROM environment_builds WHERE account_id = $1 AND name = $2 AND hash = $3 AND provider = $4", [accountId, b.environment, b.hash, b.provider]);
  }
}

export class PostgresLedger implements Ledger {
  constructor(
    private readonly db: Db,
    readonly accountId: string,
    private readonly hooks: PostgresLedgerHooks = {},
  ) {}

  async read(): Promise<LedgerData> {
    return this.db.tx(
      async (q) => {
        const { rows } = await q.query<{ data: unknown }>("SELECT data FROM router_ledgers WHERE account_id = $1", [this.accountId]);
        const data = ledgerFrom(rows[0]?.data, this.accountId);
        Object.assign(data.environmentBuilds, await readBuilds(q, this.accountId));
        return data;
      },
      { isolation: "repeatable read", readOnly: true },
    );
  }

  update<T>(fn: (data: LedgerData) => T | Promise<T>): Promise<T> {
    return this.db.tx(async (q) => {
      const account = await lockAccount(q, this.accountId);
      if (!account) throw new SandboxRouterError("not_found", `no account ${this.accountId}`);
      if (this.hooks.authorized && !(await this.hooks.authorized(q, account))) {
        throw new SandboxRouterError("invalid", "this key was revoked, or its account disabled, while the request was running");
      }
      const { rows } = await q.query<{ data: unknown; report: unknown }>("SELECT data, report FROM router_ledgers WHERE account_id = $1", [this.accountId]);
      const data = ledgerFrom(rows[0]?.data, this.accountId);
      const stored = await readBuilds(q, this.accountId);
      // The table wins over builds a ledger saved before it had them.
      Object.assign(data.environmentBuilds, structuredClone(stored));
      const before = JSON.stringify(data);
      const out = await fn(data);
      const after = JSON.stringify(data);
      if (after === before) return out;
      await writeBuilds(q, this.accountId, stored, data.environmentBuilds);
      const savedReport = rows[0]?.report;
      const report = savedReport ? ((typeof savedReport === "string" ? JSON.parse(savedReport) : savedReport) as OutboxData) : newHostedReport();
      await this.hooks.afterWrite?.(q, data, report);
      const json = JSON.stringify({ ...data, environmentBuilds: {} });
      await q.query(
        `INSERT INTO router_ledgers (account_id, data, report) VALUES ($1, $2::jsonb, $3::jsonb)
         ON CONFLICT (account_id) DO UPDATE SET data = EXCLUDED.data, report = EXCLUDED.report,
           version = router_ledgers.version + 1, updated_at = now()`,
        [this.accountId, json, JSON.stringify(report)],
      );
      return out;
    });
  }
}
