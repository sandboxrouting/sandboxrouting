// Grants on the hosted broker (migration 0006): the one place their rows are written and read.
// The hosted router grants, extends and revokes (broker.ts); the broker service looks a grant up
// by the token a sandbox sends (../hosted-broker/server.ts); the sweep reconciles.
//
// Every move is one statement whose WHERE is its precondition: an active grant is extended or
// revoked, a revoked one never comes back, and whether one has expired is decided by the
// database's clock when it is read.

import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db.js";
import type { Principal } from "../plugins.js";
import { open, type Sealed, type SecretBox } from "../secrets.js";
import type { GrantSecret, WireNetwork } from "./from-router.js";

/** What the table keeps of one secret: where it may go and how, and its reference. Never a value. */
export type StoredGrantSecret = Omit<GrantSecret, "value"> & { ref: string };

export const hashGrantToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What a sealed grant token is bound to (migration 0011): its account, its grant and its hash. */
export const grantTokenAad = (accountId: string, id: string, tokenHash: string) => Buffer.from(`sbr-grant-token|${accountId}|${id}|${tokenHash}`);

export interface NewGrant {
  accountId: string;
  /** The sandbox's router id. */
  id: string;
  tokenHash: string;
  /** In ms. */
  expiresAt: number;
  secrets: StoredGrantSecret[];
  /** What a forward proxy lets the sandbox reach (migration 0008); none for a gateway-only grant. */
  network?: WireNetwork;
  /** The credential that made it: the grant stops working when it is revoked. */
  principal: Principal;
  /** The token, sealed (`grantTokenAad`), for a grant made readable (migration 0011). */
  sealedToken?: Sealed;
}

/**
 * Records a grant, in the caller's transaction. Granting a sandbox again replaces its active grant
 * (a new token); a revoked one stays revoked. Returns false when the account isn't active or the
 * grant was revoked.
 */
export async function insertGrant(q: Queryable, g: NewGrant): Promise<boolean> {
  const { rowCount } = await q.query(
    `INSERT INTO broker_grants (account_id, id, token_hash, state, expires_at, secrets, network, via, credential_id, scope, token_ciphertext, token_wrapped_key, token_kek_id)
     SELECT a.id, $2, $3, 'active', to_timestamp($4::double precision / 1000), $5::jsonb, $9::jsonb, $6, $7, $8, $10, $11, $12
     FROM accounts a WHERE a.id = $1 AND a.status = 'active'
     ON CONFLICT (account_id, id) DO UPDATE
       SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, secrets = EXCLUDED.secrets, network = EXCLUDED.network,
           via = EXCLUDED.via, credential_id = EXCLUDED.credential_id, scope = EXCLUDED.scope,
           token_ciphertext = EXCLUDED.token_ciphertext, token_wrapped_key = EXCLUDED.token_wrapped_key, token_kek_id = EXCLUDED.token_kek_id, updated_at = now()
       WHERE broker_grants.state = 'active'`,
    [
      g.accountId,
      g.id,
      g.tokenHash,
      g.expiresAt,
      JSON.stringify(g.secrets),
      g.principal.via,
      g.principal.credentialId,
      g.principal.scope,
      g.network ? JSON.stringify(g.network) : null,
      g.sealedToken?.ciphertext ?? null,
      g.sealedToken?.wrapped ?? null,
      g.sealedToken?.kekId ?? null,
    ],
  );
  return rowCount === 1;
}

/** Moves an active grant's deadline. False when there is none (revoked, or never made). */
export async function extendGrant(q: Queryable, accountId: string, id: string, expiresAt: number): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE broker_grants SET expires_at = to_timestamp($3::double precision / 1000), updated_at = now()
     WHERE account_id = $1 AND id = $2 AND state = 'active'`,
    [accountId, id, expiresAt],
  );
  return rowCount === 1;
}

/** Revokes a grant. False when it was already revoked or never made: revoking is idempotent. */
export async function revokeGrant(q: Queryable, accountId: string, id: string): Promise<boolean> {
  const { rowCount } = await q.query(
    `UPDATE broker_grants SET state = 'revoked', revoked_at = now(), updated_at = now()
     WHERE account_id = $1 AND id = $2 AND state = 'active'`,
    [accountId, id],
  );
  return rowCount === 1;
}

export interface LiveGrant {
  accountId: string;
  id: string;
  secrets: StoredGrantSecret[];
  network?: WireNetwork;
  principal: Principal;
  /** The account's saved router config, as stored (its 1Password allow list applies to every read). */
  config: Record<string, unknown>;
}

/**
 * The grant a token opens, when it is active, not past its deadline (by the database's clock) and
 * its account is active. Whether the credential that made it still stands is the caller's check.
 */
export async function liveGrant(q: Queryable, tokenHash: string): Promise<LiveGrant | undefined> {
  const { rows } = await q.query<{
    account_id: string;
    id: string;
    secrets: StoredGrantSecret[] | string;
    network: WireNetwork | string | null;
    via: Principal["via"];
    credential_id: string;
    scope: Principal["scope"];
    config: Record<string, unknown> | string | null;
  }>(
    `SELECT g.account_id, g.id, g.secrets, g.network, g.via, g.credential_id, g.scope, c.config
     FROM broker_grants g
     JOIN accounts a ON a.id = g.account_id
     LEFT JOIN account_router_config c ON c.account_id = g.account_id
     WHERE g.token_hash = $1 AND g.state = 'active' AND g.expires_at > now() AND a.status = 'active'`,
    [tokenHash],
  );
  const r = rows[0];
  if (!r) return undefined;
  const json = <T>(v: T | string): T => (typeof v === "string" ? (JSON.parse(v) as T) : v);
  return {
    accountId: r.account_id,
    id: r.id,
    secrets: json(r.secrets),
    ...(r.network === null ? {} : { network: json(r.network) }),
    principal: { accountId: r.account_id, via: r.via, credentialId: r.credential_id, scope: r.scope },
    config: r.config === null ? {} : json(r.config),
  };
}

/**
 * A grant's token, read back by its id under its account: for a router that reconnects to a box
 * whose variables go with every command. Only an active grant, not past its deadline (by the
 * database's clock), of an active account, made readable; the reason otherwise. The token is
 * opened with the account's AAD and checked against the row's hash. Never a secret value: the row
 * holds references.
 */
export async function grantToken(q: Queryable, box: SecretBox, accountId: string, id: string): Promise<{ token: string } | { refused: string }> {
  const { rows } = await q.query<{ token_hash: string; state: string; live: boolean; active: boolean; ciphertext: Buffer | Uint8Array | null; wrapped: Buffer | Uint8Array | null; kek_id: string | null }>(
    `SELECT g.token_hash, g.state, g.expires_at > now() AS live, a.status = 'active' AS active,
            g.token_ciphertext AS ciphertext, g.token_wrapped_key AS wrapped, g.token_kek_id AS kek_id
     FROM broker_grants g JOIN accounts a ON a.id = g.account_id
     WHERE g.account_id = $1 AND g.id = $2`,
    [accountId, id],
  );
  const r = rows[0];
  if (!r || r.state !== "active") return { refused: `no grant ${id}: revoked, or never made` };
  if (!r.active) return { refused: "the account is disabled" };
  if (!r.live) return { refused: `grant ${id} has expired` };
  if (!r.ciphertext || !r.wrapped || !r.kek_id) return { refused: `grant ${id} wasn't made readable` };
  const token = await open(box, { ciphertext: Buffer.from(r.ciphertext), wrapped: Buffer.from(r.wrapped), kekId: r.kek_id }, grantTokenAad(accountId, id, r.token_hash));
  if (hashGrantToken(token) !== r.token_hash) return { refused: `grant ${id}'s sealed token doesn't match it` };
  return { token };
}

/** How long a revoked or expired grant is kept before it is deleted. */
export const KEEP_GRANTS_DAYS = 7;

/**
 * What the sweep does with grants. Revokes every active grant whose sandbox the account's ledger
 * no longer has as creating, running or paused: a kill whose revoke failed, a create that failed
 * after its grant, a process that died between the two, a sandbox stopped at its deadline. A grant
 * is only made after its sandbox's "creating" record is committed, so a create in progress is
 * never caught. Then deletes grants revoked or expired more than KEEP_GRANTS_DAYS ago. An expired
 * grant is kept until then so a paused sandbox that resumes (and is extended) still has it.
 */
export async function reconcileGrants(db: Db): Promise<{ revoked: number; forgotten: number }> {
  const revoked = await db.query(
    `UPDATE broker_grants g SET state = 'revoked', revoked_at = now(), updated_at = now()
     WHERE g.state = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM router_ledgers r
         WHERE r.account_id = g.account_id
           AND r.data->'sandboxes'->g.id->>'state' IN ('creating', 'running', 'paused'))`,
  );
  const forgotten = await db.query(
    `DELETE FROM broker_grants
     WHERE (state = 'revoked' AND revoked_at < now() - make_interval(days => $1))
        OR (state = 'active' AND expires_at < now() - make_interval(days => $1))`,
    [KEEP_GRANTS_DAYS],
  );
  return { revoked: revoked.rowCount, forgotten: forgotten.rowCount };
}
