// Environments on the hosted router (docs/environments-plan.md, section 9.2): a named, versioned
// description of the box a piece of work needs, saved per account.
//
// environments: one row per name, its scope and which version is current. 'account' scope is for
// every member and the router keys the account allows; 'member' scope is one person's own
// (owner_user), seen and used only by their sign-ins. A deleted environment keeps its row and
// every version, so a box or job made from `name@7` can still find what it was made from.
//
// environment_versions: immutable. A save is a compare-and-set on environments.current_version
// under the account's lock (back/src/environments.ts) that adds a version numbered one past the
// highest, with the content hash the router uses (sha256 of the canonical JSON, 12 hex). 'draft'
// versions are proposals nobody can use until a person promotes one (its status becomes
// 'published' and current_version moves to it); a status never goes back. References only: the
// CHECK refuses a secret binding with a value, as broker_grants does.
//
// environment_builds: prepared artifacts per provider (plan section 7.4), the hosted form of the
// ledger's environmentBuilds. TODO(environments phase 4 integration): the router-side build
// lifecycle (src/core/environments/builds.ts) is written separately; mapping it onto this table
// (PostgresLedger, back/src/hosted-router/ledger.ts) and running builds from the hosted sweep is
// integration work. Nothing writes it yet.
//
// environment_events: who did what to an environment and when, with the JSON diff and what the
// new version allows that the old one didn't, for the dashboard's history.
//
// api_keys.environments: the environment names (globs) a router key may read and use. Existing
// keys get every one ('*'), as before; other scopes ignore it.

export const name = "environments";

export const sql = /* sql */ `
CREATE TABLE environments (
  account_id uuid NOT NULL REFERENCES accounts (id),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  scope text NOT NULL CHECK (scope IN ('account', 'member')),
  owner_user uuid REFERENCES users (id),
  state text NOT NULL CHECK (state IN ('active', 'deleted')),
  current_version integer NOT NULL CHECK (current_version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- "session:<id>" or "key:<id>": who last changed it.
  updated_by text NOT NULL,
  PRIMARY KEY (account_id, name),
  CHECK ((scope = 'member') = (owner_user IS NOT NULL))
);

CREATE TABLE environment_versions (
  account_id uuid NOT NULL,
  name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object' AND spec->>'name' = name),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{12}$'),
  note text CHECK (length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'published')),
  PRIMARY KEY (account_id, name, version),
  FOREIGN KEY (account_id, name) REFERENCES environments (account_id, name),
  CHECK (NOT jsonb_path_exists(spec, '$.secrets.*.value'))
);
CREATE INDEX environment_versions_hash ON environment_versions (account_id, name, hash);

CREATE TABLE environment_builds (
  account_id uuid NOT NULL,
  name text NOT NULL,
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{12}$'),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  state text NOT NULL CHECK (state IN ('queued', 'building', 'ready', 'failed', 'retired')),
  ref text,
  bytes bigint CHECK (bytes >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  lease_owner text,
  lease_until timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  PRIMARY KEY (account_id, name, hash, provider),
  FOREIGN KEY (account_id, name) REFERENCES environments (account_id, name),
  CHECK ((state = 'ready') = (ref IS NOT NULL)),
  CHECK ((state = 'building') = (lease_until IS NOT NULL)),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

CREATE TABLE environment_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL,
  name text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'update', 'draft', 'promote', 'delete')),
  version integer CHECK (version >= 1),
  -- {changes: [{path, before?, after?}], widens: [text]}
  diff jsonb NOT NULL CHECK (jsonb_typeof(diff) = 'object'),
  FOREIGN KEY (account_id, name) REFERENCES environments (account_id, name),
  CHECK ((action = 'delete') = (version IS NULL))
);
CREATE INDEX environment_events_name ON environment_events (account_id, name, id);

ALTER TABLE api_keys ADD COLUMN environments text[] NOT NULL DEFAULT '{*}' CHECK (
  cardinality(environments) <= 100
  AND array_position(environments, NULL) IS NULL
  AND (cardinality(environments) = 0 OR array_to_string(environments, ',') ~ '^[a-z0-9*?-]{1,64}(,[a-z0-9*?-]{1,64})*$')
);
`;
