// Where the hosted router reads secret references (op://…) from: one 1Password connection per
// account, a service-account token sealed like a provider key. Provider keys and sandbox env can
// then be references into a vault the person chose, instead of values we keep.
//
// The same shape as provider_credentials: "active" (sealed token present) or "removed" (only the
// version kept), each save a compare-and-set on the version, sealed with the version in its
// associated data.

export const name = "secret_sources";

export const sql = /* sql */ `
CREATE TABLE secret_sources (
  account_id uuid NOT NULL REFERENCES accounts (id),
  kind text NOT NULL CHECK (kind IN ('onepassword')),
  state text NOT NULL CHECK (state IN ('active', 'removed')),
  version integer NOT NULL CHECK (version >= 1),
  ciphertext bytea,
  wrapped_key bytea,
  kek_id text,
  hints jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(hints) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL,
  PRIMARY KEY (account_id, kind),
  CHECK ((state = 'active') = (ciphertext IS NOT NULL)),
  CHECK ((state = 'active') = (wrapped_key IS NOT NULL)),
  CHECK ((state = 'active') = (kek_id IS NOT NULL)),
  CHECK (state = 'active' OR hints = '{}'::jsonb)
);
`;
