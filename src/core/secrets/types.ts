// Secret references: a pointer such as `op://Sandbox/OpenAI/credential` given wherever the router
// takes a secret value (a provider key, a sandbox's or a command's env). A resolver turns
// references into values at the last moment; nothing stores, reports or returns the values.

/** Why a reference couldn't be read. The router maps these to its own error kinds. */
export type SecretErrorKind =
  | "invalid" // the reference itself is malformed
  | "not_found" // no such vault, item or field (or the token can't see it)
  | "denied" // not signed in, token revoked or expired, or refused by `allow`
  | "rate_limit" // 1Password said too many requests
  | "unavailable"; // no CLI or SDK, a timeout, or anything else

export class SecretError extends Error {
  constructor(
    readonly kind: SecretErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SecretError";
  }
}

export type Resolved = { value: string } | { error: SecretError };

/** What a list shows: names and references, never a value. */
export interface SecretListing {
  vaults?: { id: string; title: string }[];
  items?: { id: string; title: string; vault: string; category?: string; ref: string }[];
  fields?: { title: string; type?: string; section?: string; ref: string }[];
}

export interface SecretResolver {
  /** Human name for messages, e.g. "1Password CLI". */
  readonly name: string;
  /** Resolves many references at once; one failure doesn't sink the rest. */
  resolveAll(refs: string[]): Promise<Map<string, Resolved>>;
  /** A 1Password Environment's variables. */
  environment?(id: string): Promise<Record<string, string>>;
  /**
   * Vaults, a vault's items, or an item's fields: titles and references only. Values are dropped
   * as soon as they arrive.
   */
  list?(where: { vault?: string; item?: string }): Promise<SecretListing>;
}

/** A reference the router resolves: `op://vault/item[/section]/field`, with optional `?query`. */
export const isSecretRef = (v: unknown): v is string => typeof v === "string" && /^op:\/\/[^/\r\n]+\/[^/\r\n]+\/[^\r\n]*[^/\r\n]$/.test(v);

/** True when any value is a reference. */
export const hasSecretRefs = (env: Record<string, string | undefined> | undefined): boolean =>
  !!env && Object.values(env).some((v) => isSecretRef(v));
