// What `sbr environment check` found, kept: one record per provider, facet and environment, the
// latest run's, in the ledger (`LedgerData.environmentChecks`). Everything that matters for routing
// is derived from them on read (docs/environments.md, "Checking it"):
//
//   - a provider whose latest network check FAILED for an enforcement it claims (its own egress
//     control, or the router's proxy) can't be used for that enforcement until a later check passes:
//     `limited` and `none` skip it, saying when and which row failed;
//   - results older than config `environments.checks.maxAgeDays` don't count (not a downgrade);
//   - a scheduled check is due when the environment's latest record on that provider is older than
//     its `everyHours`, or there is none.
//
// Why not a mark (marks.ts): a mark is a provider's refusal, in force until its `until`. A check
// result is an observation with no end of its own: whether it still counts depends on config (its
// maximum age) and on what the next check finds, so storing an `until` would store a verdict that
// config or time could make stale. One record per key, replaced by the next run: one home.
//
// The records hold the check's rows that failed (what was probed and what was expected) and never a
// variable's or secret's value: the check itself reports only "present", "a different value" or
// "not a placeholder". Pure.

import type { LedgerData } from "../ledger.js";
import type { EnvironmentPlanContext, NetworkEnforcement, NetworkMode, NetworkPlan } from "./types.js";

// The shapes of a check's report that records are made from. They live here, not in check.ts, so
// the ledger's types don't reach the router (check.ts uses the router); check.ts re-exports them.

export type CheckResult = "pass" | "fail" | "skip";

export interface CheckRow {
  check: "start" | "allow" | "blocked" | "bypass" | "credential" | "iptables" | "none" | "setup" | "variables";
  target?: string;
  expect: string;
  result: CheckResult;
  detail?: string;
}

export interface ProviderCheck {
  provider: string;
  /** `skipped`: routing refused it (the reason says why); `failed`: the create or bring-up failed. */
  status: "checked" | "skipped" | "failed";
  reason?: string;
  sandbox?: string;
  network?: Pick<NetworkPlan, "mode" | "enforcement">;
  rows: CheckRow[];
  passed: number;
  failed: number;
  skipped: number;
}

export interface EnvironmentCheckReport {
  name: string;
  version: string;
  hash: string;
  providers: ProviderCheck[];
  passed: number;
  failed: number;
}

/**
 * What a record is about: `start` (the box was made and brought up; every run has one, which is what
 * due-ness reads), `network` (the rows that show whether the policy is enforced: blocked, bypass,
 * iptables, none, setup), `reach` (allowed destinations reachable; an over-blocking policy breaks a
 * box but leaks nothing, so it is never a downgrade), `secrets` (brokered placeholders, never values).
 */
export type CheckFacet = "start" | "network" | "reach" | "secrets";
export const CHECK_FACETS: readonly CheckFacet[] = ["start", "network", "reach", "secrets"];

/** A row that failed, as recorded: no values, detail cut short. */
export interface FailedRow {
  check: CheckRow["check"];
  target?: string;
  expect: string;
  detail?: string;
}

export interface CheckRecord {
  provider: string;
  facet: CheckFacet;
  /** The environment's name, and the version and hash the box was made from. */
  environment: string;
  version: string;
  hash: string;
  checkedAt: string;
  /** `skip`: nothing in this facet could be probed (or, for `start`, routing refused the provider). */
  result: "pass" | "fail" | "skip";
  /** `network`: what the box's network was enforced by, and its mode. */
  enforcement?: NetworkEnforcement | "none";
  mode?: NetworkMode;
  /** At most MAX_FAILED_ROWS. */
  failed?: FailedRow[];
  /** `start`: why the box wasn't made or brought up. */
  reason?: string;
  sandbox?: string;
}

/** Rows whose failure says the policy isn't enforced. */
const NETWORK_ROWS: ReadonlySet<CheckRow["check"]> = new Set(["blocked", "bypass", "iptables", "none", "setup"]);
const MAX_FAILED_ROWS = 10;
const MAX_DETAIL = 300;
const DAY = 86_400_000;
/** Records older than this (or twice maxAgeDays, if longer) are dropped at the next record. */
const KEEP_DAYS = 180;

export const checkKey = (provider: string, facet: CheckFacet, environment: string): string => `${provider}/${facet}/${environment}`;

const cut = (s: string | undefined) => (s === undefined ? undefined : s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s);

function failedRows(rows: CheckRow[]): FailedRow[] | undefined {
  const failed = rows.filter((r) => r.result === "fail");
  if (!failed.length) return undefined;
  return failed.slice(0, MAX_FAILED_ROWS).map((r) => ({ check: r.check, ...(r.target ? { target: r.target } : {}), expect: r.expect, ...(r.detail ? { detail: cut(r.detail) } : {}) }));
}

function facetResult(rows: CheckRow[]): CheckRecord["result"] {
  if (rows.some((r) => r.result === "fail")) return "fail";
  return rows.some((r) => r.result === "pass") ? "pass" : "skip";
}

/** The records one provider's check makes. */
export function checkRecords(report: Pick<EnvironmentCheckReport, "name" | "version" | "hash">, p: ProviderCheck, checkedAt: string): CheckRecord[] {
  const base = { provider: p.provider, environment: report.name, version: report.version, hash: report.hash, checkedAt, ...(p.sandbox ? { sandbox: p.sandbox } : {}) };
  const startRows = p.rows.filter((r) => r.check === "start");
  const start: CheckRecord = {
    ...base,
    facet: "start",
    result: p.status === "skipped" ? "skip" : p.status === "failed" ? "fail" : facetResult(startRows),
    ...(p.reason ? { reason: cut(p.reason) } : {}),
    ...(failedRows(startRows) ? { failed: failedRows(startRows) } : {}),
  };
  if (p.status !== "checked") return [start];
  const out = [start];
  const groups: [CheckFacet, CheckRow[]][] = [
    ["network", p.rows.filter((r) => NETWORK_ROWS.has(r.check))],
    ["reach", p.rows.filter((r) => r.check === "allow")],
    ["secrets", p.rows.filter((r) => r.check === "variables" && r.expect === "placeholder")],
  ];
  for (const [facet, rows] of groups) {
    if (!rows.length) continue;
    const failed = failedRows(rows);
    out.push({
      ...base,
      facet,
      result: facetResult(rows),
      ...(facet === "network" && p.network ? { enforcement: p.network.enforcement, mode: p.network.mode } : {}),
      ...(failed ? { failed } : {}),
    });
  }
  return out;
}

/**
 * Records one provider's check; the caller holds the ledger lock. A record is replaced only by a
 * newer one (two runs finishing out of order keep the later check). Old records go.
 */
export function recordCheck(data: LedgerData, records: CheckRecord[], now: number, maxAgeDays = 30): void {
  const checks = (data.environmentChecks ??= {});
  const keep = Math.max(KEEP_DAYS, 2 * maxAgeDays) * DAY;
  for (const [k, r] of Object.entries(checks)) if (now - Date.parse(r.checkedAt) > keep) delete checks[k];
  for (const r of records) {
    const key = checkKey(r.provider, r.facet, r.environment);
    const prev = checks[key];
    if (prev && Date.parse(prev.checkedAt) > Date.parse(r.checkedAt)) continue;
    checks[key] = r;
  }
}

/** The latest record per provider and facet, across environments, newest first. */
export function latestChecks(data: LedgerData, opts: { provider?: string; environment?: string } = {}): CheckRecord[] {
  const best = new Map<string, CheckRecord>();
  for (const r of Object.values(data.environmentChecks ?? {})) {
    if (opts.provider && r.provider !== opts.provider) continue;
    if (opts.environment && r.environment !== opts.environment) continue;
    const k = `${r.provider}/${r.facet}`;
    const b = best.get(k);
    if (!b || Date.parse(r.checkedAt) > Date.parse(b.checkedAt)) best.set(k, r);
  }
  return [...best.values()].sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt) || a.provider.localeCompare(b.provider) || CHECK_FACETS.indexOf(a.facet) - CHECK_FACETS.indexOf(b.facet));
}

/** A record as `router.environments.checks()` (and GET /v1/environments/checks) answer it. */
export interface CheckView extends CheckRecord {
  /** Why routing doesn't count it, when it doesn't: `older than 30 days: ignored` (config environments.checks.maxAgeDays). */
  ignored?: string;
}

/** `records` marked with whether they still count, as of `now`. */
export function checkViews(records: CheckRecord[], now: number, maxAgeDays: number): CheckView[] {
  return records.map((r) => (now - Date.parse(r.checkedAt) > maxAgeDays * DAY ? { ...r, ignored: `older than ${maxAgeDays} days: ignored` } : r));
}

/** A failed network check still in force: the enforcement it failed for, when, and the first failing row. */
export interface NetworkCheckFailure {
  enforcement: "provider" | "router";
  at: string;
  row: string;
}

/** A failing row as one line: `blocked example.com:443: expected blocked`. */
export function rowText(r: FailedRow | undefined): string {
  if (!r) return "a row failed";
  return `${r.check}${r.target ? ` ${r.target}` : ""}: expected ${r.expect}`;
}

/**
 * Per enforcement, whether the provider's latest network check that passed or failed for it failed,
 * no more than `maxAgeDays` ago. Derived on read: a later pass clears it, and age does too.
 */
export function networkCheckFailures(data: LedgerData, provider: string, now: number, maxAgeDays: number): NetworkCheckFailure[] {
  const latest = new Map<"provider" | "router", CheckRecord>();
  for (const r of Object.values(data.environmentChecks ?? {})) {
    if (r.provider !== provider || r.facet !== "network" || r.result === "skip") continue;
    if (r.enforcement !== "provider" && r.enforcement !== "router") continue;
    const b = latest.get(r.enforcement);
    if (!b || Date.parse(r.checkedAt) > Date.parse(b.checkedAt)) latest.set(r.enforcement, r);
  }
  const out: NetworkCheckFailure[] = [];
  for (const [enforcement, r] of latest) {
    if (r.result !== "fail" || now - Date.parse(r.checkedAt) > maxAgeDays * DAY) continue;
    out.push({ enforcement, at: r.checkedAt, row: rowText(r.failed?.[0]) });
  }
  return out;
}

/**
 * Whether the provider's latest `secrets` check that passed or failed (across environments) failed,
 * no more than `maxAgeDays` ago: a box saw something other than its brokered placeholder. Derived
 * on read: a later pass clears it, and age does too.
 */
export function secretCheckFailure(data: LedgerData, provider: string, now: number, maxAgeDays: number): { at: string; row: string } | undefined {
  let latest: CheckRecord | undefined;
  for (const r of Object.values(data.environmentChecks ?? {})) {
    if (r.provider !== provider || r.facet !== "secrets" || r.result === "skip") continue;
    if (!latest || Date.parse(r.checkedAt) > Date.parse(latest.checkedAt)) latest = r;
  }
  if (!latest || latest.result !== "fail" || now - Date.parse(latest.checkedAt) > maxAgeDays * DAY) return undefined;
  return { at: latest.checkedAt, row: rowText(latest.failed?.[0]) };
}

/** What the environment facets and the secret plan need to know about one provider's checks (routing's call). */
export function checkContext(data: LedgerData, provider: string, now: number, maxAgeDays: number): Pick<EnvironmentPlanContext, "networkChecks" | "secretChecks"> {
  const failures = networkCheckFailures(data, provider, now, maxAgeDays);
  const secrets = secretCheckFailure(data, provider, now, maxAgeDays);
  return { ...(failures.length ? { networkChecks: { [provider]: failures } } : {}), ...(secrets ? { secretChecks: { [provider]: secrets } } : {}) };
}

/** Why a provider's brokered secrets count as injected: its last secrets check failed. */
export function secretFailureText(f: { at: string; row: string }): string {
  return `its last secrets check failed on ${f.at.slice(0, 10)}: ${f.row}`;
}

/** The newest record of any facet for an environment on a provider: when it was last checked there. */
export function lastChecked(data: LedgerData, provider: string, environment?: string): CheckRecord | undefined {
  let best: CheckRecord | undefined;
  for (const r of Object.values(data.environmentChecks ?? {})) {
    if (r.provider !== provider || (environment !== undefined && r.environment !== environment)) continue;
    if (!best || Date.parse(r.checkedAt) > Date.parse(best.checkedAt)) best = r;
  }
  return best;
}

/** A provider's latest check as plans show it: when, the network facet's result, and whether routing downgrades it now. */
export interface LastCheck {
  checkedAt: string;
  environment: string;
  /** The network facet's result in that run; absent when it had none. */
  network?: CheckRecord["result"];
  /** Set while a failed network check keeps the provider from an enforcement: why. */
  downgraded?: string;
}

export function lastCheckOf(data: LedgerData, provider: string, now: number, maxAgeDays: number): LastCheck | undefined {
  const last = lastChecked(data, provider);
  if (!last) return undefined;
  const net = data.environmentChecks?.[checkKey(provider, "network", last.environment)];
  const failures = networkCheckFailures(data, provider, now, maxAgeDays);
  return {
    checkedAt: last.checkedAt,
    environment: last.environment,
    ...(net && net.checkedAt === last.checkedAt ? { network: net.result } : {}),
    ...(failures.length ? { downgraded: failures.map((f) => failureText(f)).join("; ") } : {}),
  };
}

/** The skip reason's tail: `its last network check failed on 2026-12-01: blocked example.com:443: expected blocked`. */
export function failureText(f: NetworkCheckFailure): string {
  return `its last network check failed on ${f.at.slice(0, 10)}: ${f.row}`;
}

/** One entry of config `environments.checks.schedule`. */
export interface CheckScheduleEntry {
  environment: string;
  providers?: string[];
  everyHours: number;
}

/** When the environment was last checked on the provider, and whether a schedule of `everyHours` makes it due now. */
export function checkDue(data: LedgerData, environment: string, provider: string, everyHours: number, now: number): { due: boolean; last?: string; overdueMs: number } {
  const last = lastChecked(data, provider, environment);
  if (!last) return { due: true, overdueMs: Number.POSITIVE_INFINITY };
  const overdueMs = now - Date.parse(last.checkedAt) - everyHours * 3600_000;
  return { due: overdueMs >= 0, last: last.checkedAt, overdueMs };
}
