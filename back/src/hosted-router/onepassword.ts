// An account's 1Password connection, for one request of the hosted router: the Secrets its router
// resolves references (op://…) with, in its saved provider keys and in the env callers send.
//
// The token is the account's saved one (sealed in secret_sources, opened with the KMS key), or one
// the caller sends in the X-1Password-Token header for this request only, which is never stored.
// What it resolves is kept in memory for 15 minutes (a 1Password, Families or Teams token may read
// 1,000 times an hour; Business, 10,000), keyed by the account, the token's version (or hash) and
// the account's `allow`, `requireAllow` and `mask`, so a token replaced, removed or narrowed in
// the dashboard is used from the next request on.

import { createHash } from "node:crypto";
import type { Db } from "../db.js";
import { open, sourceAad, type SecretBox } from "../secrets.js";
import { checkOnePasswordToken, ONEPASSWORD_HEADER } from "../hosted.js";
import { OpSdkResolver, Secrets, type OpSdkOptions, type RouterConfig } from "./from-router.js";

export interface AccountSecretsOptions {
  /** The router's version, sent to 1Password as the integration's. */
  version: string;
  /** How long resolved values are kept. Default 15 minutes. */
  ttlMs?: number;
  /** Connections kept at most; the oldest goes first. Default 200. */
  max?: number;
  /** How the SDK is loaded; tests pass a fake. */
  load?: OpSdkOptions["load"];
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

interface Entry {
  secrets: Secrets;
  at: number;
}

export class HeaderTokenError extends Error {
  readonly status = 400;
}

const NOT_CONNECTED = `this account has no 1Password connection: add a service-account token on the Provider keys page, or send one in the ${ONEPASSWORD_HEADER} header`;

export class AccountSecrets {
  private readonly cache = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(
    private readonly box: SecretBox,
    private readonly opts: AccountSecretsOptions,
  ) {
    this.ttlMs = opts.ttlMs ?? 15 * 60_000;
    this.max = opts.max ?? 200;
    this.now = opts.now ?? Date.now;
  }

  private make(token: string | undefined, config: RouterConfig): Secrets {
    const warn = (message: string) => (this.opts.log ?? ((m: string) => console.error(m)))(`[sbr] ${message}`);
    const common = {
      ...(config.secrets.onepassword.allow ? { allow: config.secrets.onepassword.allow } : {}),
      ...(config.secrets.onepassword.requireAllow ? { requireAllow: true } : {}),
      mask: config.secrets.mask,
      cacheTtlMs: this.ttlMs,
      // The token reaches only the vaults its person chose: listing what it sees is the point.
      listWithoutAllow: true,
      now: this.now,
      warn,
    };
    if (!token) return new Secrets({ ...common, unavailableReason: NOT_CONNECTED });
    return new Secrets({ ...common, resolver: new OpSdkResolver({ auth: { token }, integrationVersion: this.opts.version, ...(this.opts.load ? { load: this.opts.load } : {}) }) });
  }

  private remember(key: string, secrets: Secrets): Secrets {
    this.cache.delete(key);
    this.cache.set(key, { secrets, at: this.now() });
    while (this.cache.size > this.max) this.cache.delete(this.cache.keys().next().value!);
    return secrets;
  }

  private hit(key: string): Secrets | undefined {
    const e = this.cache.get(key);
    if (e && this.now() - e.at < this.ttlMs) return e.secrets;
    if (e) this.cache.delete(key);
    return undefined;
  }

  /**
   * The Secrets for this account and request. `headerToken`: what the caller sent in
   * X-1Password-Token, which wins over a saved token. Throws HeaderTokenError (400) when it isn't
   * one; a saved token that can't be opened reads as no connection, and is logged.
   */
  async for(db: Db, accountId: string, config: RouterConfig, headerToken?: string): Promise<Secrets> {
    const shape = JSON.stringify([config.secrets.onepassword.allow ?? null, config.secrets.onepassword.requireAllow, config.secrets.mask]);
    if (headerToken !== undefined) {
      const checked = checkOnePasswordToken(headerToken);
      if (!checked.ok) throw new HeaderTokenError(`${ONEPASSWORD_HEADER}: ${checked.message}`);
      const key = `${accountId}|h:${createHash("sha256").update(checked.token).digest("hex")}|${shape}`;
      return this.hit(key) ?? this.remember(key, this.make(checked.token, config));
    }
    const { rows } = await db.query<{ version: number; ciphertext: Buffer | Uint8Array; wrapped_key: Buffer | Uint8Array; kek_id: string }>(
      "SELECT version, ciphertext, wrapped_key, kek_id FROM secret_sources WHERE account_id = $1 AND kind = 'onepassword' AND state = 'active'",
      [accountId],
    );
    const row = rows[0];
    if (!row) return this.make(undefined, config);
    const key = `${accountId}|s:${row.version}|${shape}`;
    const cached = this.hit(key);
    if (cached) return cached;
    let token: string;
    try {
      token = await open(this.box, { ciphertext: Buffer.from(row.ciphertext), wrapped: Buffer.from(row.wrapped_key), kekId: row.kek_id }, sourceAad(accountId, "onepassword", row.version));
    } catch (err) {
      // KMS may be unreachable for a moment: this request goes without, the next tries again.
      (this.opts.log ?? ((m, e) => console.error(m, e)))(`hosted: opening account ${accountId}'s 1Password token failed`, err);
      return new Secrets({ unavailableReason: "this account's 1Password token couldn't be opened just now; try again shortly" });
    }
    return this.remember(key, this.make(token, config));
  }
}

/**
 * Checks a token with 1Password before it is saved: it must sign in and see at least one vault.
 * Returns the vaults' titles, or throws with 1Password's reason.
 */
export async function verifyOnePasswordToken(token: string, opts: { version: string; load?: OpSdkOptions["load"] }): Promise<string[]> {
  const r = new OpSdkResolver({ auth: { token }, integrationVersion: opts.version, ...(opts.load ? { load: opts.load } : {}) });
  const listing = await r.list({});
  const vaults = (listing.vaults ?? []).map((v) => v.title);
  if (!vaults.length) throw new Error("this token signs in but can't see any vault: give its service account read access to the vault your keys are in");
  return vaults;
}
