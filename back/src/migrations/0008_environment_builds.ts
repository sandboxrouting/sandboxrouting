// Prepared builds on the hosted router: the router's build records (src/core/environments/builds.ts,
// BuildRecord) get their home here instead of inside the account's ledger JSON. PostgresLedger
// (back/src/hosted-router/ledger.ts) reads them with the ledger and writes what a ledger update
// changed in the same transaction, so a build moves under the same account lock as everything else.
//
// 0007's table was a placeholder nothing wrote: its columns didn't hold what a build record holds
// (the version it was queued for, the artifact's name, how it was made, the adapter's prepare
// version, the timings, the backoff), and its CHECKs disagreed with the lifecycle (a building build
// may already know its ref, after `snapshotted`; a retired one keeps its ref until the provider's
// artifact is deleted). So it is dropped and made again.
//
// The CHECKs are the lifecycle's invariants (transitionBuild): a building build has a lease and
// only a building one does; ready and retired builds have a ref, queued and failed ones don't; only
// a failed build has a backoff or is uncacheable; only a retired one has a retirement time.
//
// References only: `ref` is the provider's id for the artifact (a template, snapshot or image tag),
// never anything set up inside it. The record's key (`<env>@<hash>/<provider>`) is derived on read.

export const name = "environment_builds";

export const sql = /* sql */ `
DROP TABLE environment_builds;

CREATE TABLE environment_builds (
  account_id uuid NOT NULL,
  name text NOT NULL,
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{12}$'),
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  -- The environment version it was queued for: a number or a content hash.
  version text NOT NULL CHECK (version ~ '^([1-9][0-9]{0,9}|[0-9a-f]{12})$'),
  artifact text NOT NULL CHECK (length(artifact) BETWEEN 1 AND 200),
  state text NOT NULL CHECK (state IN ('queued', 'building', 'ready', 'failed', 'retired')),
  via text NOT NULL CHECK (via IN ('snapshot', 'recipe')),
  prepare_version text NOT NULL CHECK (length(prepare_version) <= 200),
  attempts integer NOT NULL CHECK (attempts >= 0),
  ref text CHECK (length(ref) BETWEEN 1 AND 1000),
  bytes bigint CHECK (bytes >= 0),
  expires_at timestamptz,
  build_ms integer CHECK (build_ms >= 0),
  setup_ms integer CHECK (setup_ms >= 0),
  last_error text CHECK (length(last_error) <= 4000),
  uncacheable text CHECK (length(uncacheable) <= 2000),
  lease_owner text,
  lease_until timestamptz,
  not_before timestamptz,
  sandbox_id text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  ready_at timestamptz,
  used_at timestamptz,
  retired_at timestamptz,
  PRIMARY KEY (account_id, name, hash, provider),
  FOREIGN KEY (account_id, name) REFERENCES environments (account_id, name),
  CHECK ((state = 'building') = (lease_until IS NOT NULL)),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CHECK (state NOT IN ('ready', 'retired') OR ref IS NOT NULL),
  CHECK (state NOT IN ('queued', 'failed') OR ref IS NULL),
  CHECK ((state = 'failed') = (not_before IS NOT NULL)),
  CHECK (uncacheable IS NULL OR state = 'failed'),
  CHECK ((state = 'retired') = (retired_at IS NOT NULL))
);
-- The hosted sweep looks for accounts with builds to run, retire or delete.
CREATE INDEX environment_builds_state ON environment_builds (state, account_id);
`;
