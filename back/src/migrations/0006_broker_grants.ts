// Grants on the hosted broker: which sandbox may have which brokered secrets added to its
// requests, until when. The hosted router writes them (grant at create, extend with the deadline,
// revoke at kill, back/src/grants.ts); the broker service only reads them.
//
// A grant holds references (op://…), never a value: the broker reads each one with the account's
// saved 1Password connection when a request needs it. The CHECK on `secrets` keeps a value out.
// The sandbox holds the token; only its hash is here.
//
// State: 'active' or 'revoked' (with revoked_at). Whether an active grant has expired is decided
// when it is read, against the database's clock, never stored. `via`, `credential_id` and `scope`
// are the credential that made it, so a grant stops working when that key is revoked.

export const name = "broker_grants";

export const sql = /* sql */ `
CREATE TABLE broker_grants (
  account_id uuid NOT NULL REFERENCES accounts (id),
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9._:-]{1,200}$'),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('active', 'revoked')),
  expires_at timestamptz NOT NULL,
  secrets jsonb NOT NULL CHECK (
    jsonb_typeof(secrets) = 'array'
    AND jsonb_array_length(secrets) > 0
    AND NOT jsonb_path_exists(secrets, '$[*] ? (!exists(@.ref) || exists(@.value))')
  ),
  via text NOT NULL CHECK (via IN ('key', 'session')),
  credential_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('router', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (account_id, id),
  CHECK ((state = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX broker_grants_active ON broker_grants (account_id) WHERE state = 'active';
`;
