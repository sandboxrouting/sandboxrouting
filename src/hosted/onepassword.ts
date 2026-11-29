// The hosted router's 1Password connection: what a person gives (a service-account token, made
// for a vault they choose) and how it is checked. Read by back (to validate a save), the dashboard
// (to draw the form) and the hosted router (to read references with it).

import type { CatalogEntry } from "./catalog-types.js";

export const ONEPASSWORD_ID = "1password";
export const ONEPASSWORD_TOKEN = "OP_SERVICE_ACCOUNT_TOKEN";
/** The header a client sends to use its own token for one request, instead of a saved one. */
export const ONEPASSWORD_HEADER = "x-1password-token";

export const ONEPASSWORD_ENTRY: CatalogEntry = {
  id: ONEPASSWORD_ID,
  name: "1Password",
  homepage: "https://developer.1password.com/docs/service-accounts/",
  fields: [
    {
      name: ONEPASSWORD_TOKEN,
      kind: "secret",
      label: "Service account token",
      required: true,
      help: "Starts with ops_. Make one for a vault you keep for this (Developer > Service accounts), read access is enough. Then a provider key, or a sandbox's env, can be a reference like op://Vault/Item/credential.",
    },
  ],
};

const TOKEN = /^ops_[A-Za-z0-9+/=_.-]{20,4000}$/;

export type TokenCheck = { ok: true; token: string } | { ok: false; message: string };

/** Checks a service-account token's shape (1Password itself is asked by the hosted router). */
export function checkOnePasswordToken(input: unknown): TokenCheck {
  const v = typeof input === "string" ? input.trim() : input;
  if (typeof v !== "string" || !v) return { ok: false, message: `${ONEPASSWORD_ENTRY.fields[0]!.label} (${ONEPASSWORD_TOKEN}) is required` };
  if (!TOKEN.test(v)) return { ok: false, message: "that isn't a 1Password service-account token: they start with ops_" };
  return { ok: true, token: v };
}

export const onePasswordHints = (token: string): Record<string, string> => ({ [ONEPASSWORD_TOKEN]: `…${token.slice(-4)}` });
