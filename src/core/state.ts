// The sandbox lifecycle, as the router tracks it. This file is the one place that decides
// which moves are allowed; the ledger stores the result and everything else reads it
// through `effectiveState`.
//
//   creating ──created──▶ running ──paused──▶ paused
//      │                    │  ▲                 │
//   createFailed          stop │ resumed ◀────────┘
//      ▼                    ▼  │
//    failed ◀───lost─── (running|paused) ──stop/expire──▶ stopped
//
// Billing is a list of segments; a segment is open exactly while the state is `running`.
// A failed record keeps the provider's id of any box its create made, so the remote sweep
// can delete that box if killing it failed. `made` notes that id on a record still `creating`
// while the router locks the box's network (nobody gets the box before that).
//
// A box made from an environment is `running` while the router brings it up (files, repos, setup)
// and isn't handed to anyone until `environment.bringUp.state` is `done`. `bringUpFailed` ends it
// as `failed`; the sweep sends that event for a bring-up that never finished (`bringUpOverdue`).
// `networkSwitched` replaces a running box's network (made from an environment, handed over).

import type { BoxNetwork, BringUpRecord, EnvironmentRecord } from "./environments/types.js";
import type { EnvSource } from "./types.js";

export type SandboxState = "creating" | "running" | "paused" | "stopped" | "failed";
/** `expired` is never stored: a running sandbox past its deadline reads as expired. */
export type EffectiveState = SandboxState | "expired";

export interface Segment {
  start: string; // ISO time
  end?: string;
}

interface Base {
  id: string; // router id, e.g. sbr_k3j2...
  provider: string;
  cpu: number;
  memoryMiB: number;
  createdAt: string;
  metadata: Record<string, string>;
  /** How it is paid for, as planned when it was reserved: "free", "self-hosted" or "paid". */
  billing?: string;
  /** The environment it was made from (set at reservation), and how its bring-up went. */
  environment?: EnvironmentRecord;
  /**
   * On a provider that takes no variables at create (`info.envAtCreate === false`): the create's
   * variables, which the router adds to every command it runs in the box. Unresolved: plain values
   * and `op://` references, never a value read from a reference, so another process re-reads them.
   * Kept while the box is live; an ended record drops it.
   *
   * `grant`: the variables that carry the box's broker grant (gateway base URLs, the proxy URL with
   * its password, the proxy's CA paths) with the grant's credential written as `{grant}`, never the
   * credential itself. Set by `created`. Another process reads the credential from the broker
   * (`BrokerClient.credential`) and fills it in.
   */
  execEnv?: { env: Record<string, string>; envFrom?: EnvSource[]; grant?: Record<string, string> };
}

export type SandboxRecord =
  /** `timeoutSec`: the lifetime the create asked for, so what it will spend counts before it starts. */
  | (Base & {
      state: "creating";
      timeoutSec?: number;
      /**
       * The box the provider made, while the router still locks its network before anyone may have
       * it (`made`): a crash in between leaves the sweep this id to reap.
       */
      providerSandboxId?: string;
    })
  | (Base & { state: "running"; providerSandboxId: string; expiresAt: string; segments: Segment[] })
  | (Base & { state: "paused"; providerSandboxId: string; expiresAt?: string; segments: Segment[] })
  | (Base & { state: "stopped"; providerSandboxId: string; segments: Segment[]; endedAt: string; reason: StopReason })
  | (Base & { state: "failed"; providerSandboxId?: string; segments: Segment[]; endedAt: string; error: string });

export type StopReason = "killed" | "expired" | "gone";

export type SandboxEvent =
  /** `grantEnv`: `execEnv.grant`, for a box that takes its variables per command and holds a grant. */
  | { type: "created"; providerSandboxId: string; timeoutSec: number; cpu?: number; memoryMiB?: number; grantEnv?: Record<string, string> }
  /** The provider made the box, but it isn't usable yet (its network is being locked): still `creating`, with the box's id. */
  | { type: "made"; providerSandboxId: string }
  /** `providerSandboxId`: the box the provider made anyway, when its record couldn't say so. */
  | { type: "createFailed"; error: string; providerSandboxId?: string }
  | { type: "paused" }
  | { type: "resumed"; timeoutSec: number }
  | { type: "timeoutSet"; timeoutSec: number }
  | { type: "stopped"; reason: StopReason }
  | { type: "lost"; error: string }
  /** The environment's bring-up finished: the box can be handed over. */
  | { type: "bringUpDone"; setupMs?: number; readyMs?: number; logTail?: string; asRoot?: BringUpRecord["asRoot"] }
  /** The bring-up failed (or never finished): the box is over, and its record says why. */
  | { type: "bringUpFailed"; error: string; setupMs?: number; logTail?: string; asRoot?: BringUpRecord["asRoot"] }
  /** The provider took another network for the running box (`router.switchNetwork`): the record's network becomes it. */
  | { type: "networkSwitched"; network: BoxNetwork };

export class InvalidTransitionError extends Error {
  constructor(from: SandboxState, event: SandboxEvent["type"]) {
    super(`sandbox cannot go through "${event}" while ${from}`);
    this.name = "InvalidTransitionError";
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);

export function effectiveState(rec: SandboxRecord, now: number): EffectiveState {
  if (rec.state === "running" && ms(rec.expiresAt) <= now) return "expired";
  return rec.state;
}

/** A bring-up gets its own time limit plus this long before the sweep gives up on it. */
export const BRING_UP_MARGIN_SEC = 300;

/** Whether the box is still being brought up (made from an environment, not yet handed over). */
export function inBringUp(rec: SandboxRecord): boolean {
  return rec.environment?.bringUp?.state === "pending" && (rec.state === "running" || rec.state === "paused");
}

/**
 * A running box whose bring-up should have finished long ago (the process doing it exited): its
 * time limit plus a margin since the box was created. Decided here, on read; the sweep acts on it.
 */
export function bringUpOverdue(rec: SandboxRecord, now: number): boolean {
  if (rec.state !== "running" || !inBringUp(rec)) return false;
  const since = ms(rec.segments[0]?.start ?? rec.createdAt);
  return now - since > (rec.environment!.bringUp!.timeoutSec + BRING_UP_MARGIN_SEC) * 1000;
}

/** Whether the sandbox still holds a slot at the provider (counts against concurrency). */
export function isLive(rec: SandboxRecord, now: number): boolean {
  const s = effectiveState(rec, now);
  return s === "creating" || s === "running";
}

function closeSegments(segments: Segment[], at: number): Segment[] {
  return segments.map((seg) => (seg.end ? seg : { ...seg, end: iso(Math.max(ms(seg.start), at)) }));
}

/** When an open segment really ended: now, or the deadline if the provider already stopped it. */
function endOf(rec: SandboxRecord, now: number): number {
  if (rec.state === "running") return Math.min(now, ms(rec.expiresAt));
  return now;
}

/** The only function that moves a sandbox between states. Pure: returns the new record. */
export function transition(rec: SandboxRecord, ev: SandboxEvent, now: number): SandboxRecord {
  const base: Base = {
    id: rec.id,
    provider: rec.provider,
    cpu: rec.cpu,
    memoryMiB: rec.memoryMiB,
    createdAt: rec.createdAt,
    metadata: rec.metadata,
    ...(rec.billing === undefined ? {} : { billing: rec.billing }),
    ...(rec.environment === undefined ? {} : { environment: rec.environment }),
    ...(rec.execEnv === undefined ? {} : { execEnv: rec.execEnv }),
  };
  // An ended box runs nothing more: its variables go with it.
  const ended: Base = { ...base };
  delete ended.execEnv;
  const segments = rec.state === "creating" ? [] : rec.segments;
  const live = effectiveState(rec, now);

  switch (ev.type) {
    case "created":
      if (rec.state !== "creating") break;
      return {
        ...base,
        cpu: ev.cpu ?? rec.cpu,
        memoryMiB: ev.memoryMiB ?? rec.memoryMiB,
        state: "running",
        providerSandboxId: ev.providerSandboxId,
        expiresAt: iso(now + ev.timeoutSec * 1000),
        segments: [{ start: iso(now) }],
        ...(ev.grantEnv ? { execEnv: { ...(base.execEnv ?? { env: {} }), grant: ev.grantEnv } } : {}),
      };
    case "made":
      if (rec.state !== "creating") break;
      return { ...rec, providerSandboxId: ev.providerSandboxId };
    case "createFailed": {
      const psid = ev.providerSandboxId ?? (rec.state === "creating" ? rec.providerSandboxId : undefined);
      const box = psid === undefined ? {} : { providerSandboxId: psid };
      // A create the sweep gave up on (`lost`) that finished after all: keep its box's id.
      if (rec.state === "failed" && rec.providerSandboxId === undefined && ev.providerSandboxId !== undefined) return { ...rec, ...box };
      if (rec.state !== "creating") break;
      return { ...ended, state: "failed", ...box, segments: [], endedAt: iso(now), error: ev.error };
    }
    case "paused":
      if (live !== "running") break;
      return {
        ...base,
        state: "paused",
        providerSandboxId: (rec as { providerSandboxId: string }).providerSandboxId,
        segments: closeSegments(segments, now),
      };
    case "resumed":
      if (rec.state !== "paused") break;
      return {
        ...base,
        state: "running",
        providerSandboxId: rec.providerSandboxId,
        expiresAt: iso(now + ev.timeoutSec * 1000),
        segments: [...segments, { start: iso(now) }],
      };
    case "timeoutSet":
      if (live !== "running") break;
      return { ...(rec as Extract<SandboxRecord, { state: "running" }>), expiresAt: iso(now + ev.timeoutSec * 1000) };
    case "stopped": {
      if (rec.state === "stopped") return rec; // idempotent
      if (rec.state !== "running" && rec.state !== "paused") break;
      const end = endOf(rec, now);
      return {
        ...ended,
        state: "stopped",
        providerSandboxId: rec.providerSandboxId,
        segments: closeSegments(segments, end),
        endedAt: iso(end),
        // Past its deadline the provider stopped it, whatever we were about to do.
        reason: live === "expired" ? "expired" : ev.reason,
      };
    }
    case "lost": {
      if (rec.state === "stopped" || rec.state === "failed") return rec;
      const end = endOf(rec, now);
      return {
        ...ended,
        state: "failed",
        ...(rec.providerSandboxId === undefined ? {} : { providerSandboxId: rec.providerSandboxId }),
        segments: closeSegments(segments, end),
        endedAt: iso(end),
        error: ev.error,
      };
    }
    case "bringUpDone": {
      if (!inBringUp(rec)) break;
      const bringUp: BringUpRecord = { ...rec.environment!.bringUp!, state: "done", ...pickBringUp(ev) };
      return { ...rec, environment: { ...rec.environment!, bringUp } } as SandboxRecord;
    }
    case "networkSwitched": {
      // Only a box that is running and handed over: a paused one can't take a policy live, and one
      // in bring-up still has its setup network to narrow first.
      if (live !== "running" || !rec.environment || inBringUp(rec)) break;
      return { ...rec, environment: { ...rec.environment, network: { ...ev.network, switchedAt: new Date(now).toISOString() } } } as SandboxRecord;
    }
    case "bringUpFailed": {
      const env = rec.environment;
      if (env?.bringUp?.state !== "pending") break;
      const bringUp: BringUpRecord = { ...env.bringUp, state: "failed", error: ev.error, ...pickBringUp(ev) };
      // Already over another way (killed, gone, failed): only the bring-up's outcome is new.
      if (rec.state === "stopped" || rec.state === "failed") return { ...rec, environment: { ...env, bringUp } };
      if (rec.state !== "running" && rec.state !== "paused") break;
      const end = endOf(rec, now);
      return {
        ...ended,
        environment: { ...env, bringUp },
        state: "failed",
        providerSandboxId: rec.providerSandboxId,
        segments: closeSegments(segments, end),
        endedAt: iso(end),
        error: ev.error,
      };
    }
  }
  throw new InvalidTransitionError(rec.state, ev.type);
}

function pickBringUp(ev: { setupMs?: number; readyMs?: number; logTail?: string; asRoot?: BringUpRecord["asRoot"] }): Partial<BringUpRecord> {
  return {
    ...(ev.setupMs === undefined ? {} : { setupMs: ev.setupMs }),
    ...(ev.readyMs === undefined ? {} : { readyMs: ev.readyMs }),
    ...(ev.logTail === undefined ? {} : { logTail: ev.logTail }),
    ...(ev.asRoot === undefined ? {} : { asRoot: ev.asRoot }),
  };
}

/** Checks the invariants the types cannot express (used when loading a ledger from disk). */
export function validateRecord(rec: SandboxRecord): string | undefined {
  if (rec.state === "creating") return undefined;
  const open = rec.segments.filter((s) => !s.end).length;
  if (rec.state === "running" && open !== 1) return "running sandbox must have exactly one open segment";
  if (rec.state !== "running" && open !== 0) return `${rec.state} sandbox cannot have an open segment`;
  if (rec.state === "running" && !rec.expiresAt) return "running sandbox needs expiresAt";
  if ((rec.state === "running" || rec.state === "paused" || rec.state === "stopped") && !rec.providerSandboxId)
    return `${rec.state} sandbox needs providerSandboxId`;
  return undefined;
}
