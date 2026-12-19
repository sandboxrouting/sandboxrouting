// The hosted router's side of the hosted broker: grants written straight to the database it shares
// with the broker service (grants.ts), so there is no admin API between them.
//
// A grant holds references only, and the broker reads them with the account's *saved* 1Password
// connection. So the grant is checked against that connection here, not against a token the caller
// sent in X-1Password-Token for this request, which is never kept and which the broker could never
// use. A reference the saved connection can't read fails the create, instead of every request the
// sandbox later makes.

import { randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db.js";
import type { Principal } from "../plugins.js";
import { seal, type SecretBox } from "../secrets.js";
import { BrokerError, checkGrant, SandboxRouterError, type BrokerClient, type GrantRequest, type Secrets } from "./from-router.js";
import { extendGrant, grantToken, grantTokenAad, hashGrantToken, insertGrant, revokeGrant, type StoredGrantSecret } from "./grants.js";

/** One line per credential read, refused or answered: never the token. */
export type GrantCredentialAudit = { type: "credential"; account: string; grant: string } | { type: "refused"; account: string; grant: string; reason: string };

export interface HostedBrokerOptions {
  db: Db;
  accountId: string;
  /** The broker's public URL, as sandboxes reach it. */
  url: string;
  /** Who is acting. Without one (the sweep) the client revokes and extends but never grants. */
  principal?: Principal;
  /** Re-checks the principal in the grant's transaction. */
  authorized?: (q: Queryable) => Promise<boolean>;
  /** The account's saved 1Password connection: what the broker will read references with. */
  savedSecrets: () => Promise<Secrets>;
  /**
   * Seals a readable grant's token (migration 0011) and opens it again for `credential`: the same
   * KEK as saved provider keys. Without it no grant is readable.
   */
  box?: SecretBox;
  /** Credential reads. Default: a JSON line on stdout, as the broker service writes its own. */
  audit?: (e: GrantCredentialAudit) => void;
}

const NOT_SAVED =
  "brokered secrets on the hosted router are read by its broker with the 1Password connection saved on the account: add one on the Provider keys page (a token sent in X-1Password-Token is used for one request and isn't kept)";

/**
 * Why the hosted broker can't be the router's forward proxy: Cloud Run's front end takes HTTP
 * requests only, so a CONNECT tunnel, a SOCKS5 handshake or TLS to the proxy itself never reaches
 * the service. Network limits there come from providers that enforce them, never the router's proxy.
 */
export const HOSTED_NO_PROXY =
  "the hosted broker runs on Cloud Run, whose front end passes neither CONNECT nor raw TCP, so it has no forward proxy: the router's proxy path is for a self-hosted broker (sbr broker)";

export class HostedBrokerClient implements BrokerClient {
  readonly resolves = true;
  readonly proxy = { unavailable: HOSTED_NO_PROXY };

  constructor(private readonly o: HostedBrokerOptions) {}

  get url(): string {
    return this.o.url.replace(/\/+$/, "");
  }

  async grant(req: GrantRequest): Promise<{ token: string }> {
    try {
      checkGrant(req);
    } catch (err) {
      if (err instanceof BrokerError) throw new SandboxRouterError("invalid", `broker: ${err.message}`);
      throw err;
    }
    if (req.proxy || req.network) throw new SandboxRouterError("invalid", `broker: ${HOSTED_NO_PROXY}`);
    const { principal } = this.o;
    if (!principal) throw new SandboxRouterError("invalid", "broker: only a caller's request makes a grant");
    const stored: StoredGrantSecret[] = [];
    for (const s of req.secrets) {
      if (s.ref === undefined) throw new SandboxRouterError("invalid", `${s.name}: the hosted broker reads references (op://…) with the account's 1Password connection; it takes no values`);
      stored.push({ name: s.name, ref: s.ref, hosts: s.hosts, header: s.header, format: s.format, placeholder: s.placeholder });
    }

    const secrets = await this.o.savedSecrets();
    if (!secrets.configured) throw new SandboxRouterError("invalid", NOT_SAVED);
    for (const s of stored) secrets.checkRef(s.name, s.ref);
    const got = await secrets.resolve(stored.map((s) => s.ref));
    for (const s of stored) {
      const r = got.get(s.ref)!;
      if ("error" in r) {
        const kind = r.error.kind === "rate_limit" ? "rate_limit" : r.error.kind === "unavailable" ? "transient" : "invalid";
        throw new SandboxRouterError(kind, `${s.name} from 1Password (${s.ref}), with the account's saved connection: ${r.error.message}`);
      }
    }

    const token = `sbr_gt_${randomBytes(24).toString("base64url")}`;
    const tokenHash = hashGrantToken(token);
    // Readable: sealed beside its hash, for a later request's router to read back (credential).
    const sealedToken = req.readable && this.o.box ? await seal(this.o.box, token, grantTokenAad(this.o.accountId, req.id, tokenHash)) : undefined;
    await this.o.db.tx(async (q) => {
      if (this.o.authorized && !(await this.o.authorized(q))) throw new SandboxRouterError("auth", "this key was revoked");
      const ok = await insertGrant(q, { accountId: this.o.accountId, id: req.id, tokenHash, expiresAt: req.expiresAt, secrets: stored, principal, ...(sealedToken ? { sealedToken } : {}) });
      if (!ok) throw new SandboxRouterError("invalid", `broker: no grant for ${req.id}: it was revoked, or the account is disabled`);
    });
    return { token };
  }

  async extend(id: string, expiresAt: number): Promise<void> {
    if (!(await extendGrant(this.o.db, this.o.accountId, id, expiresAt))) throw new SandboxRouterError("not_found", `broker: no active grant for ${id}`);
  }

  async revoke(id: string): Promise<void> {
    await revokeGrant(this.o.db, this.o.accountId, id);
  }

  /**
   * A readable grant's token, by the sandbox's id, within this account only: what a router built
   * for a later request fills its stored variable templates with (the gateway base URLs). The
   * router asks only for a sandbox its caller may see (`connect` checks the owner first).
   */
  async credential(id: string): Promise<{ token: string }> {
    const audit = this.o.audit ?? ((e: GrantCredentialAudit) => console.log(JSON.stringify({ severity: e.type === "refused" ? "WARNING" : "INFO", message: `broker ${e.type}`, ...e })));
    if (!this.o.box) {
      audit({ type: "refused", account: this.o.accountId, grant: id, reason: "no key to open sealed tokens" });
      throw new SandboxRouterError("invalid", "broker: this router can't open a grant's sealed token");
    }
    const got = await grantToken(this.o.db, this.o.box, this.o.accountId, id);
    if ("refused" in got) {
      audit({ type: "refused", account: this.o.accountId, grant: id, reason: got.refused });
      throw new SandboxRouterError("invalid", `broker: ${got.refused}`);
    }
    audit({ type: "credential", account: this.o.accountId, grant: id });
    return got;
  }
}
