// How a remote router client authenticates. A credential is a bearer token: a router key
// (sbrk_…) or `sbr serve`'s server token today. Short-lived tokens (GitHub Actions' OIDC exchange)
// implement `refresh`, which the client calls once when the server says the token lapsed.

export interface Auth {
  /** The bearer token to send, or undefined to send none (a local `sbr serve` without a token). */
  token(): Promise<string | undefined>;
  /** Gets a new token after a 401. Absent: a 401 is final. */
  refresh?(): Promise<void>;
}

export const staticToken = (token: string | undefined): Auth => ({ token: async () => token });

/**
 * The credential the environment provides: `token` if given, else SBR_TOKEN, else none. A missing
 * token isn't an error here: the server answers 401 and says what to send.
 */
export function authFromEnv(env: Record<string, string | undefined>, opts: { token?: string; url?: string; fetch?: typeof fetch } = {}): Auth {
  return staticToken(opts.token ?? (env["SBR_TOKEN"] || undefined));
}
