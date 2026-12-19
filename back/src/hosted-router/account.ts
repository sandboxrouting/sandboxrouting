// One account's router, made for one request: the hosted catalog's adapters, the account's saved
// config (with what only makes sense on someone's own machine taken out) and its own keys, and a
// ledger in Postgres whose every write also updates the dashboard's tables in its transaction.
//
// Nothing outlives the request but the ledger row: no router, no env, no job keeps running.

import type { Db } from "../db.js";
import type { Principal, ResolvedPlugins } from "../plugins.js";
import { applyBatch } from "../ingest.js";
import type { AccountCredentials } from "./credentials.js";
import type { AccountSecrets } from "./onepassword.js";
import { PostgresLedger } from "./ledger.js";
import { HostedBrokerClient } from "./broker.js";
import { PostgresEnvironmentStore } from "../environments.js";
import { ENVIRONMENT_KEY, hostedAdapters, observeInto, OWNER_KEY, providerSnapshots, SandboxRouter, toRouterConfig, type ProviderAdapter } from "./from-router.js";

export interface AccountRouterDeps {
  db: Db;
  plugins: ResolvedPlugins;
  credentials: AccountCredentials;
  /** The account's 1Password connection, for references in its keys and in sandbox env. */
  accountSecrets: AccountSecrets;
  /** The providers it runs. Default: the hosted catalog's. Tests pass fakes. */
  adapters?: () => ProviderAdapter[];
  /** Live sandboxes an account may have at once. */
  maxLive: number;
  /** The hosted broker's public URL. Without it, brokered secrets need a provider that injects them itself. */
  brokerUrl?: string;
  /** The router's version, recorded on the account's "hosted" install. */
  version: string;
  now?: () => number;
  /** How often a box's detached setup is polled while it comes up. Default the router's (2 s). Tests shorten it. */
  bringUpPollMs?: number;
  log: (msg: string, err?: unknown) => void;
}

/**
 * Sandbox metadata the hosted router reports to the dashboard's tables: who made each sandbox,
 * the environment it was made from (`name@version`), and the GitHub Actions run it belongs to.
 * Nothing else a caller puts in metadata leaves the ledger.
 */
export const HOSTED_METADATA_KEYS = [
  OWNER_KEY,
  ENVIRONMENT_KEY,
  "github.repository",
  "github.workflow_ref",
  "github.run_id",
  "github.run_attempt",
  "github.job",
  "github.job_instance",
  "github.ref",
  "github.sha",
] as const;

/**
 * Finished records stay in the ledger this long, then fold into monthly totals (which free
 * tiers and budgets still read). Their history lives on in the dashboard's tables, so the
 * ledger row a busy account rewrites on every write stays small.
 */
export const HOSTED_COMPACT_AFTER_DAYS = 3;

/**
 * Who the router acts for: a caller (its key is re-checked under the lock on every write), with
 * the 1Password token it sent for this request if any, or the sweep.
 */
export type Acting = { principal: Principal; onepasswordToken?: string } | { sweep: true; accountId: string };

export async function accountRouter(deps: AccountRouterDeps, acting: Acting): Promise<SandboxRouter> {
  const { db, plugins } = deps;
  const accountId = "principal" in acting ? acting.principal.accountId : acting.accountId;
  const { rows } = await db.query<{ config: Record<string, unknown> | string }>("SELECT config FROM account_router_config WHERE account_id = $1", [accountId]);
  const raw = rows[0]?.config;
  const config = toRouterConfig(typeof raw === "string" ? JSON.parse(raw) : (raw ?? {}));
  const env = await deps.credentials.env(db, accountId);
  const secrets = await deps.accountSecrets.for(db, accountId, config, "principal" in acting ? acting.onepasswordToken : undefined);
  const adapters = deps.adapters?.() ?? hostedAdapters();
  const now = deps.now ?? Date.now;
  const snapshots = providerSnapshots(adapters, config, env);

  const ledger = new PostgresLedger(db, accountId, {
    // The sweep only reconciles what already exists, so it goes on for a disabled account too.
    authorized:
      "principal" in acting ? async (q, account) => account.status === "active" && (await plugins.auth.stillAuthorized(acting.principal, q)) : undefined,
    afterWrite: async (q, data, report) => {
      observeInto(report, data, now(), HOSTED_METADATA_KEYS, snapshots);
      const events = report.pending;
      report.pending = [];
      if (!events.length) return;
      const out = await applyBatch(q, plugins, accountId, report.installId, deps.version, events);
      for (const r of out.results) if (r.outcome === "rejected") deps.log(`hosted: account ${accountId}: event ${r.id} was rejected: ${r.error ?? ""}`);
    },
  });

  const owner = "principal" in acting ? { owner: ownerFor(acting.principal) } : {};
  const broker = deps.brokerUrl
    ? new HostedBrokerClient({
        db,
        accountId,
        url: deps.brokerUrl,
        // Readable grants' tokens are sealed with the same KEK as the account's saved keys.
        box: deps.credentials.box,
        // The broker reads with the saved connection, never the request's header token.
        savedSecrets: () => deps.accountSecrets.for(db, accountId, config),
        ...("principal" in acting ? { principal: acting.principal, authorized: (q) => plugins.auth.stillAuthorized(acting.principal, q) } : {}),
      })
    : undefined;
  return new SandboxRouter({
    config,
    providers: adapters,
    ledger,
    env,
    maxLive: deps.maxLive,
    now,
    compactAfterDays: HOSTED_COMPACT_AFTER_DAYS,
    ...(deps.bringUpPollMs !== undefined ? { bringUp: { pollMs: deps.bringUpPollMs } } : {}),
    // A create from an environment with setup queues its build (config environments.prepare can say
    // "explicit"); the hosted sweep runs queued builds, a few per account per run (server.ts).
    prepare: "lazy",
    secrets,
    // Read from Postgres on every lookup, for this caller: its scope, sign-in and key allow list.
    environments: new PostgresEnvironmentStore(db, "principal" in acting ? { principal: acting.principal } : { accountId }),
    ...owner,
    ...(broker ? { broker } : {}),
    // Keys here are saved per account (the dashboard's Provider keys), not read from variables.
    unconfigured: (a) => `no key saved for ${a.info.name} (the dashboard's Provider keys page)`,
  });
}

/**
 * Each sandbox records the credential that made it. A router key reaches only the sandboxes it
 * made: a key leaked from a CI job or an agent can't read, run in or kill the account's other
 * boxes, and can't adopt one by its provider id. The account's admin keys and the dashboard's
 * sign-ins reach every sandbox in the account. Nothing reaches another account's: its router is
 * built from that account's ledger and keys alone. The sweep has no owner and sees everything.
 */
export function ownerFor(p: Principal): { tag: string; sees?: (owner: string | undefined) => boolean } {
  const tag = `${p.via}:${p.credentialId}`;
  return p.scope === "admin" ? { tag } : { tag, sees: (o) => o === tag };
}
