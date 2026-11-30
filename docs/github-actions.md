# The router from GitHub Actions

Status (2026-11-29): **Phase 1 built** on branch `claude/github-actions` (see §0). Phases 2 to 4 are plans. This file
says what we build, in what order, and why.

The goal: someone adds a few lines to a workflow, and steps in their GitHub Actions jobs run on sandboxes the router
picks for them (free usage first, failover, deadlines, cleanup). They store no long-lived secret in GitHub, and the
router's accounting holds across every job, matrix leg and re-run.

```yaml
permissions:
  id-token: write # lets the job prove to sandboxrouting which repository and workflow it is
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: sandboxrouting/action@v1
        with:
          account: 3f0c…            # the account id the dashboard shows; not a secret
          image: node:22
          run: npm ci && npm test   # runs in a sandbox, logs stream here, exit code passes through
```

---

## 0. Status and decisions taken

**Built (Phase 1):**

| Piece | Where |
| --- | --- |
| Idempotent create (`Idempotency-Key`, per owner, 24 h), sandbox owners (`sandboxrouting.owner`, optional `sees`), server-set metadata (`stamp`), caller metadata kept out of `sandboxrouting.*`, `compactAfterDays` | `src/core/router.ts`, `test/callers.test.ts` |
| Streamed exec (NDJSON: out/err/heartbeat, then exactly one exit or error line) | `src/server/http.ts` |
| `RouterApi`/`SandboxHandle`, and `connectRouter()` implementing them over REST (retries, safe create retries, lost-stream detection, 401 refresh hook) | `src/core/api.ts`, `src/client/remote.ts`, `test/remote.test.ts` |
| `pushDir`/`pullPaths`: tar.gz in ≤24 MiB parts, sha256-checked, scratch removed on every outcome | `src/client/transfer.ts`, `test/transfer.test.ts` |
| `sbr` remote mode (`SBR_ROUTER_URL`), `sbr push`, `sbr pull`, `sbr cleanup`; run metadata recorded inside Actions | `src/cli.ts`, `src/client/github.ts`, `test/cli-remote.test.ts` |
| Hosted router: each sandbox records the credential that made it, and a router key reaches only its own (G4); `github.*` and owner reported to the dashboard; compaction after 3 days | `back/src/hosted-router/account.ts`, `back/test/hosted-router.test.ts` |
| `sandboxrouting/action` (run) and `sandboxrouting/action/setup`, no runtime dependencies, committed bundles with a freshness check | `action/` |
| Release workflow publishing `action/` to `github.com/sandboxrouting/action` on `action-v*` tags | `.github/workflows/release-action.yml` |

**Decisions (2026-11-29):**

- **Naming: one repository for both actions.** `sandboxrouting/action@v1` and `sandboxrouting/action/setup@v1`, built
  from `action/` here and copied there by the release workflow.
- **No default limits on trust rules.** It's the person's own provider account and money. A rule may set caps (live
  sandboxes, lifetime, providers, paid off) when its owner wants them, and none are set by default. The exchange gets
  no rate limit of its own either; the private `entitlements` hook stays the place for abuse controls if they're ever
  needed. The sandbox's own `timeout` remains the backstop for a runner that dies.
- **Images: `image` means any OCI image on every provider that can be made to run it** (W10). Where a provider runs
  images natively it is used as is. Where a provider has native templates built from a Dockerfile (E2B templates,
  Runloop blueprints; Daytona already builds from a one-line Dockerfile), the router builds `FROM <image>` into one and
  caches it per account, provider and image digest. The hosted catalog grows with image-capable providers as each
  passes the catalog audit. People write `image: node:22` once, and the candidate set widens over time without their
  workflow changing.
- **Only `sandboxrouting.*` metadata is reserved.** A caller may set `github.*` keys (a router key's runs still group
  on the dashboard); the server's `stamp` overrides them when a verified credential (Phase 2) says otherwise.
- **The action sends a fresh idempotency key per create** (connectRouter does by default). A re-run of a step is a new
  attempt and should get a new box, so keys aren't derived from the run.

- **A router key reaches only the sandboxes it made** (decided 2026-11-29, Q2). Another key of the same account
  gets `404` for them on every call (read, exec, files, timeout, pause, move, kill), doesn't list them, and can't
  adopt any box by its provider id (`400`). The account's admin keys and the dashboard's sign-ins reach every
  sandbox in the account. No credential reaches another account's: each request's router is built from its own
  account's ledger, config and provider keys. Sandboxes made before owners were recorded carry none, so only admin
  keys and the dashboard see them; their own timeouts end them.

---

## 1. Who wants this, and for what

| Use | What they do today | What the router adds |
| --- | --- | --- |
| **Test suites that create sandboxes** (agent evals, code-interpreter tests, MCP servers that run code) | Hard-code one provider's SDK and key in CI secrets; flaky when that provider is down or out of credit | One `connectRouter()` call in the suite; failover; one budget across all matrix legs |
| **Running untrusted code away from the runner** (LLM-written code, PR code, fuzzers) | Run it on the runner, next to `GITHUB_TOKEN` and other secrets | A microVM elsewhere (`minIsolation: microvm`), with only the env they choose to send |
| **Heavy or wide jobs on free tiers** (big matrices, long builds) | Pay for larger runners | Free credit first across providers, then paid only if `allowPaid` |
| **Preview environments** | A separate deploy pipeline | `sbr url <id> 3000` and a link in the job summary |

Two things this plan is **not** (see §11):

- **`runs-on:` runners on sandboxes.** That means GitHub runner processes running inside routed sandboxes, picked up
  by `runs-on: sandboxrouting`. It is a separate product and needs a GitHub App plus a runner image per provider. It
  goes in Phase 4 as its own design.
- **Teams.** Hosted accounts are one GitHub user each (`account_members.role IN ('owner')`). An org's CI runs on its
  owner's personal account until teams exist.

---

## 2. What exists today, and what's missing

What we can build on:

- **Hosted router** (`back/src/hosted-router/`): REST (`/v1/…`, the same handler as `sbr serve`) and stateless MCP. It
  runs on each account's saved provider keys, and its ledger lives in Postgres (`router_ledgers`, one row per
  account, `lockAccount` on every write). A Cloud Scheduler sweep reaps leftovers every 5 minutes.
  `maxLive` defaults to 10. **Nobody can call it from GitHub Actions today except with `curl` and a `sbrk_` router key.**
- **Auth model** (`back/src/plugins.ts`, `keys.ts`, `sessions.ts`): a `Principal` with `via`/`credentialId`/`scope`,
  plus `stillAuthorized` re-checked under the account lock in every write. A new kind of credential slots in there.
- **Sandbox lifecycle** (`src/core/state.ts`), reservations under lock (`router.create`), deadlines, the remote sweep.
- **Job checkpoint code** (`src/core/jobs/checkpoint.ts`) that tars a workdir in a box and restores it on another.
  That is half of "upload the checkout".
- **The reporter wire format** (`src/report/wire.ts`), with metadata allowlisted by key.

What's missing, in the order it blocks:

| # | Gap | Where | Why it blocks |
| --- | --- | --- | --- |
| G1 | No remote client. `createRouter()` and `sbr` always build a local router with local keys and a file ledger. | `src/core/router.ts`, `src/cli.ts` | An action, a CLI step or a test suite can't use the hosted router except through raw HTTP. |
| G2 | `exec` answers once the command ends. | `src/server/http.ts` `POST …/exec` | A 20-minute test run prints nothing until it ends. Cloud Run's 3600 s request timeout caps it. |
| G3 | `POST /v1/sandboxes` isn't idempotent. | `router.create` | When the action retries after a dropped connection it makes a second box. |
| G4 | A router key sees and controls **every** sandbox in the account. | `handleRequest`, `router.get/list/connect/kill` | A workflow in repo A could exec into repo B's sandboxes, or into the owner's agent boxes, and read their env. |
| G5 | The only credential is a long-lived `sbrk_` key. | `api_keys` | It sits in GitHub secrets forever, works from anywhere, and can't be limited to a repository, branch or event. |
| G6 | One JSON row per account, rewritten on every write, keeping 62 days of finished records. | `PostgresLedger`, `compactIfDue` | CI volume (hundreds of boxes a day) makes every write rewrite and re-diff tens of thousands of records. |
| G7 | Uploads and downloads go through one request body. Cloud Run caps HTTP/1 requests at 32 MiB. | `PUT/GET …/files` | A checkout or an artifact over 32 MiB fails. |
| G8 | Jobs are off on hosted (`jobs: false`): no process lives on, and no checkpoint store works on Cloud Run. | `hosted-router/server.ts` | "Continue on another box" isn't available from CI. |
| G9 | The hosted reporter sends no metadata (`observeInto(…, [], …)`). | `hosted-router/account.ts` | The dashboard can't group sandboxes by repository or run. |

---

## 3. Decisions

### D1. CI uses the hosted router; the local router in a runner is a fallback with stated limits

A GitHub runner starts empty. A local router there gets a fresh `~/.sandboxrouting/ledger.json` in every job, so:

- **Free-tier enforcement breaks.** Every job thinks the whole free credit is left. A provider that bills past its free
  credit without refusing (most do) then charges the card, even with `allowPaid: false`. The router's central
  guarantee ("with `allowPaid: false` a sandbox can't run past its free tier", docs/routing.md) doesn't hold.
- **Concurrency caps break.** Twenty matrix legs each see zero live sandboxes.
- **Nothing reaps a leak.** When a runner dies, its sandbox lives on until the provider's own timeout. Some providers
  have no timeout (`enforcesTimeout: false`).

Persisting the ledger with `actions/cache` doesn't fix this. A cache isn't a lock, parallel jobs overwrite each
other, and the state ends up with two homes. The hosted router already has what CI needs: one ledger per account in
Postgres, writes under a row lock, a sweep that runs whether or not anyone calls, and keys that never touch the
runner. So **the action and the docs lead with the hosted router**. Local mode (§5 W7) stays for self-hosters and
people who won't share keys. It runs only with `ledger: ephemeral` set explicitly, and the action prints what that
gives up.

### D2. GitHub OIDC is the default credential; a router key is the fallback

A workflow with `permissions: id-token: write` can mint a JWT signed by GitHub. The JWT names the repository (by
immutable id), its owner, the workflow, ref, event, environment and run. npm trusted publishing works this way, and
this repo already uses it in `release.yml`. We add **trust rules**: "workflows in `acme/app` on `refs/heads/main`
or pull requests from the same repo may use my account, at most 5 live sandboxes, never paid, 1 hour each". The action
exchanges GitHub's JWT for a short-lived `sbrc_` token bound to that rule.

- Nothing to leak in GitHub secrets, and nothing to rotate.
- **Fork PRs get nothing by default.** GitHub doesn't give `pull_request` runs from forks an id-token, so a stranger's
  PR can't spend the owner's credit. `pull_request_target` is excluded unless a rule names it, and the dashboard warns
  when one does.
- A rule can be narrowed, disabled or removed, and that applies from the next write on, including writes in flight
  (§4).

A router key (`router-key: ${{ secrets.SBR_ROUTER_KEY }}`) still works. Phase 1 ships with it, so CI works before OIDC
lands. It also works on GitHub Enterprise Server, whose issuer we won't accept at first.

### D3. The account is named in the token's audience, never inferred

The JWT doesn't say which sandboxrouting account the workflow means. If the exchange searched every account for a
rule matching `acme/app`, an attacker could add a rule for `acme/app` to **their own** account. acme's workflows would
then land on the attacker's providers, and the attacker would see acme's code and the env it sends in their provider
console. So the workflow names the account: the action asks GitHub for a token with audience
`sandboxrouting:<account uuid>`, and the exchange looks only in that account. A token minted for one account can't be
exchanged for another. The account id isn't a secret, and the dashboard shows it in the snippet.

### D4. A JavaScript action with a post step, bundled, in its own public repository, built from this repo

- **JavaScript (`runs.using: node24`), not composite:** it needs a `post:` step that kills what it made even when the
  job fails or is cancelled. It also needs `core.getIDToken`, `core.setSecret` for masking, and `core.summary`.
- **Bundled** with esbuild into `dist/`, with the router client from this repo inside. No `npm install` at run time,
  and the action is pinned to one client version.
- **Source in this monorepo** (`action/` workspace, checked by hushrun like the others). **Published to
  `sandboxrouting/action`**, because Marketplace wants one action per public repository with `action.yml` at the root,
  and the release workflow copies `action.yml` + `dist/` there. Two entry points:
  - `sandboxrouting/action@v1`: create, upload the checkout, run, stream, collect artifacts, kill.
  - `sandboxrouting/action/setup@v1`: sets up auth and puts `sbr` on `PATH`. Later steps use the CLI or SDK freely.
    Its post step kills what the job left behind.

### D5. The remote client is a peer of the local router, chosen explicitly

`createRouter()` keeps meaning "local router". A new `connectRouter({ url, auth })` returns a client with the same
operations over REST, and the `Sandbox` handle has the same shape. Both implement one `Router` interface, extracted
from `SandboxRouter`'s public methods. `sbr` picks remote when `SBR_ROUTER_URL` is set, and everything else (flags,
output, exit codes) stays as it is. The SDK doesn't switch silently, because the two differ in where keys live and who
holds state. People write `process.env.SBR_ROUTER_URL ? connectRouter() : createRouter()` themselves. The docs show
that line.

---

## 4. State machines

Per this repo's rules: each lifecycle has one home and one place that decides its moves.

### 4.1 Trust rule (`github_trust_rules`, back)

```
            create
              │
              ▼
   ┌──────► active ◄──────┐
   │          │ disable   │ enable
   │          ▼           │
   │       disabled ──────┘
   │          │
   └── remove (from either) ──► removed   (terminal; row kept for audit)
```

- `state text CHECK (state IN ('active','disabled','removed'))`, `removed_at` tied by CHECK.
- **Binding**: `binding text CHECK (binding IN ('owner','repo-pinned','repo-unpinned'))`.
  - `owner`: any repository of `owner_id`, so `repository_id IS NULL AND repo_name IS NULL`.
  - `repo-pinned`: `repository_id IS NOT NULL`. Public repos are pinned at save time (GitHub's public API gives the id).
  - `repo-unpinned`: a private repo saved by name. The first exchange whose claims match `owner_id` and `repo_name`
    pins it with `UPDATE … SET repository_id = $1, binding = 'repo-pinned' WHERE id = $2 AND binding = 'repo-unpinned'`.
    The guard sits in the write, so two first runs can't pin two different ids. The dashboard shows "pins on first
    run". Owner id is always pinned at save time (users and orgs are public), so only a repo recreated **inside the
    same owner** could take the pin.
- Edits send `expectedVersion`. A stale save gets 409 and the row as it is, the same pattern as
  `PUT /v1/credentials/:provider`.
- **An edit or disable re-checks every active token of that rule in the same transaction.** It re-matches each token's
  stored claims against the new rule and revokes the tokens that no longer match. Limits (max live, paid, providers,
  timeout) aren't copied onto tokens. The router reads them fresh from the rule on every request.
- Remove revokes all the rule's tokens in the same transaction.

### 4.2 CI token (`ci_tokens`, back)

```
 exchange ──► active ──revoke (rule edit / disable / remove / account disabled)──► revoked
                │
                └── (expired is never stored: expires_at <= now() reads as expired)
```

- `state CHECK (state IN ('active','revoked'))`, `(state = 'revoked') = (revoked_at IS NOT NULL)`,
  `expires_at > created_at`, `hash bytea UNIQUE` (SHA-256 of `sbrc_…`, as with keys and sessions).
- `jti text UNIQUE`: GitHub's token id. Exchanging the same GitHub JWT twice gets a 409. On a retry the client mints a
  fresh id-token, which it can do as often as it likes during the job.
- `claims jsonb` keeps what was verified: repository, repository_id, owner_id, ref, sha, event_name, environment,
  workflow_ref, job_workflow_ref, run_id, run_attempt, actor, runner_environment.
- Lifetime is `least(rule.max_token_minutes, 60)` minutes from the database's `now()`. The client exchanges again when
  it gets `401 token_expired`, or at 80% of the lifetime.
- `Principal.via` gains `"ci"`. `stillAuthorized` for `ci` checks, under the account lock: token active,
  `expires_at > now()`, rule `active`, account `active`. A disabled rule therefore stops a create in flight from
  recording its box, and the router then deletes the box it couldn't record. That is today's behaviour for revoked
  keys (`PostgresLedger.authorized`).

### 4.3 A CI sandbox

It uses the same lifecycle as every sandbox (`state.ts`), with nothing new added. CI adds two immutable facts at
create, set **by the server from the verified principal, never by the client**:

- `metadata["sandboxrouting.owner"]`: `ci:<rule id>:<repository_id>`, `key:<key id>` or `session:<id>`. This
  decides visibility (G4). Built: keys and sessions are recorded today.
- `metadata["github.repository"]`, `["github.run_id"]`, `["github.run_attempt"]`, `["github.workflow_ref"]`,
  `["github.sha"]`, `["github.ref"]`: for the dashboard and for "kill this run". With a CI token the server stamps
  them from the verified claims, over anything the request says. Request keys under `sandboxrouting.` are refused
  with 400 (built).

Deadlines are the backstop for every exit path. A rule may cap `timeoutSec` (`max_timeout_sec`, unset by default);
a `setTimeout` past a set cap is refused.

### 4.4 Idempotent create

Built. The `Idempotency-Key` header (connectRouter sends a fresh one per create, so its own retries are safe) becomes
`metadata["sandboxrouting.idempotency"]` on the record, and matches only records with the same owner. **The record is the only home: there is no separate map to drift.** Under
the reservation lock, `router.create`:

1. finds a record with that key, created in the last 24 h and still `running`/`paused`, and returns it (`200`, not
   `201`);
2. finds one in `creating` (the first request is still trying candidates) and answers `409 in_progress` with
   `retry-after: 2`;
3. finds only `failed`/`stopped` records, or none, and creates. The first attempt ended without a box, so a new one
   can't duplicate it.

### 4.5 The action's own state (in the runner)

- Every sandbox id goes into `core.saveState("sandboxes", …)` **before** anything else is done with it. The post step
  kills each one; a kill is safe twice and "not found" counts as done.
- The post step clears what it handled on every outcome, not just success, and logs leftovers it couldn't kill.
  Their deadlines and the hosted sweep take them.
- The OIDC token cache is one file under `$RUNNER_TEMP`, written whole (temp file + rename, mode 0600). It is keyed by
  account, run, attempt and job.

### 4.6 Streamed exec

```
request ──► started ──► output* ──► exit {code}       (the only success)
                          │
                          ├──► error {kind, message}  (provider or router failure mid-run)
                          └──► (stream ends with no exit line) = lost
```

The client never treats a stream that ended without an `exit` line as success. On `lost` the action fails the step
and says the command's outcome is unknown. The box is still killed in the post step.

### 4.7 Workspace transfer (upload and artifacts)

```
parts written (/tmp/sbr-xfer/<uuid>/part-N) ──► assembled + sha256 checked ──► extracted ──► parts removed
                       └──────────────── any failure ──► parts removed, step fails ─────────────┘
```

---

## 5. Workstreams

Sizes are rough: S ≈ a day, M ≈ 2–4 days, L ≈ a week or more.

### W1. Remote client in the package (L): closes G1, and the client side of G2, G3 and G7

New `src/client/`:

- `remote-router.ts`: `connectRouter({ url, auth, fetch? })` implements `Router` over REST: `create`, `connect`,
  `get`, `list`, `kill`, `move`, `plan`, `status`, `strategies`, `sweep`. `RemoteSandbox` implements the `Sandbox`
  shape: `commands.run` (streamed, with `onStdout`/`onStderr`), `files.read/readBytes/write/list`, `getUrl`,
  `setTimeout`, `pause`, `resume`, `kill`, `info`.
- `auth.ts` has three providers, picked in this order:
  1. `{ token }`, or `SBR_TOKEN`: a router key or a CI token.
  2. **GitHub Actions OIDC**: when `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are present
     (GitHub sets them in every step of a job with `id-token: write`) and `SBR_ACCOUNT` is set. It mints an id-token
     with audience `sandboxrouting:<account>`, exchanges it at `POST /v1/auth/github-actions`, caches the result
     (§4.5), and exchanges again on `401 token_expired`.
  3. Otherwise an error that names the variables to set.
- Errors map back to the existing classes: `SandboxRouterError` with the server's `kind`, and `NoProviderAvailableError`
  with `attempts` from the 503. Callers' `catch` blocks stay the same.
- Retries: a request with no side effect is retried on network errors and 502/503 with backoff. `create` is retried
  only with its `Idempotency-Key`. `exec` is never retried, since a command may not be safe to run twice.
- Transfers: `files.write` over 8 MiB splits into parts (§4.7); `files.readBytes` over 8 MiB reads in parts too
  (`split` in the box, then each part).
- Workspace helpers: `pushDir(sbx, localDir, remoteDir, { exclude })` tars `git ls-files -co --exclude-standard`
  (falling back to a plain walk outside git), uploads it in parts and extracts it. `pullGlob(sbx, patterns, localDir)`
  is the reverse. Both reuse the box-side tar and untar of `jobs/checkpoint.ts`, moved to a shared helper.

`src/cli.ts`:

- With `SBR_ROUTER_URL` set, `main()` gets a `connectRouter()` instead of `createRouter()`, and every existing command
  works unchanged. `sbr serve`, `sbr mcp`, `sbr reset` and `sbr check` say they're local-only.
- New commands (local and remote):
  - `sbr push <id> <dir> [--to <path>]` and `sbr pull <id> <path|glob>… [--out <dir>]`
  - `sbr cleanup [--run <run_id>] [--attempt <n>]`: kill every live sandbox this credential can see with matching
    `github.run_id` (defaults from `GITHUB_RUN_ID`/`GITHUB_RUN_ATTEMPT`)
  - `sbr whoami`: account, credential kind, rule and limits (from `GET /v1/me` on the hosted router)

`src/index.ts` exports `connectRouter`, `RemoteSandbox` and the `Router` type.

Tests: run the existing surface tests (`test/surfaces*.test.ts`) **twice**, once against the local router and once
against `connectRouter` → `createServer(router)` on an ephemeral port. Any behaviour the two disagree on then fails a
test. Separate tests cover: token refresh on 401, the idempotent create retry after an injected connection drop, a
stream lost without an exit line read as failure, and parts transfer with an injected corrupt part caught by sha256.

### W2. Router and REST additions (M): closes G2, G3 and G4 on the server

`src/server/http.ts` (used by `sbr serve` and the hosted router alike):

- **Streamed exec.** `POST /v1/sandboxes/{id}/exec` with `accept: application/x-ndjson` answers `200` at once and
  writes one JSON object per line: `{"t":"out","d":"…"}`, `{"t":"err","d":"…"}`, `{"t":"hb"}` every 15 s,
  then exactly one of `{"t":"exit","code":0}` or `{"t":"error","kind":"…","message":"…"}`. Without that accept header
  the old JSON answer stays, so existing callers don't break. Adapters whose `exec` only calls back at the end still
  work; they just stream everything at once. When the client disconnects, the handler stops writing and the command
  runs on. The docs say so.
- **Idempotency-Key** on `POST /v1/sandboxes`, passed to `router.create(spec, { idempotencyKey })` (§4.4).
- **Visibility.** `RouterOptions` gains `owner?: { tag: string; sees: (rec) => boolean }`. `create` stamps
  `metadata["sandboxrouting.owner"] = tag`. `get`, `list`, `connect`, `kill`, `move` and `setTimeout` act only on records that
  `sees` accepts, and answer `404` for the rest (not 403, so ids don't leak). `sweep` ignores it. The default (no
  owner) sees everything, so local use doesn't change. The hosted router passes, for:
  - an admin key or session: sees everything (the owner managing their account);
  - a router key: sees only what it made (`sandboxrouting.owner` = `key:<key id>`), decided in Q2;
  - a CI token: sees only `sandboxrouting.owner` starting with `ci:<rule id>:<repository_id>`.
- **Server-set metadata.** `RouterOptions.stamp?: Record<string,string>` is merged over the request's metadata at
  create. A request may not set `sandboxrouting.*` keys (400).
- **Spec limits.** `RouterOptions.limits?: { maxTimeoutSec?, providers?, allowPaid?: false, maxLive?: { tag, max } }`
  is applied in `resolve()` and in the reservation write. Per-rule `maxLive` counts live records with the same
  `sandboxrouting.owner` prefix **under the same lock** as the account-wide `maxLive` (`router.ts` line ~225).
- **Compaction age.** `RouterOptions.compactAfterDays` (default 62, unchanged locally). See W6.

Tests (each written to fail on today's code first): two parallel creates with one `Idempotency-Key` make one box; a CI
principal's `get`/`exec`/`kill` on another repo's sandbox answer 404; `maxLive` per rule holds under 10 parallel
creates; a request with `metadata: {"github.run_id": "x"}` gets 400; the NDJSON stream ends in exactly one terminal
line when the adapter throws mid-command.

### W3. GitHub OIDC trust (L): closes G5

**Migration `0005_github_actions.ts`** (back):

```sql
CREATE TABLE github_trust_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts (id),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled', 'removed')),
  removed_at timestamptz,
  owner_login text NOT NULL,                -- for display; owner_id is what matches
  owner_id bigint NOT NULL CHECK (owner_id > 0),
  binding text NOT NULL CHECK (binding IN ('owner', 'repo-pinned', 'repo-unpinned')),
  repo_name text,                           -- 'app' in acme/app
  repository_id bigint CHECK (repository_id > 0),
  -- What runs may use it. Empty array = any (except events, which always has a value).
  events text[] NOT NULL DEFAULT '{push,pull_request,workflow_dispatch,schedule,merge_group}',
  ref_patterns text[] NOT NULL DEFAULT '{}',          -- globs: refs/heads/main, refs/tags/v*
  environments text[] NOT NULL DEFAULT '{}',
  workflow_patterns text[] NOT NULL DEFAULT '{}',     -- matched against job_workflow_ref
  runner_environments text[] NOT NULL DEFAULT '{}',   -- github-hosted, self-hosted
  -- What they may do. Read by the router on every request; never copied onto tokens.
  -- Optional caps. NULL / empty: none (the account's own config decides).
  max_live integer CHECK (max_live >= 1),
  max_timeout_sec integer CHECK (max_timeout_sec >= 60),
  allow_paid boolean,                      -- false turns paid usage off for this rule; NULL follows the config
  providers text[] NOT NULL DEFAULT '{}',
  max_token_minutes integer NOT NULL DEFAULT 60 CHECK (max_token_minutes BETWEEN 5 AND 60),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL,
  CHECK ((state = 'removed') = (removed_at IS NOT NULL)),
  CHECK (binding <> 'owner' OR (repo_name IS NULL AND repository_id IS NULL)),
  CHECK (binding <> 'repo-pinned' OR (repo_name IS NOT NULL AND repository_id IS NOT NULL)),
  CHECK (binding <> 'repo-unpinned' OR (repo_name IS NOT NULL AND repository_id IS NULL)),
  CHECK (events <@ '{push,pull_request,pull_request_target,workflow_dispatch,schedule,merge_group,release,workflow_run,workflow_call}')
);
CREATE INDEX github_trust_rules_match ON github_trust_rules (account_id, owner_id) WHERE state = 'active';

CREATE TABLE ci_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts (id),
  rule_id uuid NOT NULL REFERENCES github_trust_rules (id),
  hash bytea NOT NULL UNIQUE,
  jti text NOT NULL UNIQUE,
  claims jsonb NOT NULL CHECK (jsonb_typeof(claims) = 'object'),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('rule-edited', 'rule-disabled', 'rule-removed', 'account-disabled', 'manual')),
  last_used_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((state = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK ((state = 'revoked') = (revoked_reason IS NOT NULL))
);
CREATE INDEX ci_tokens_rule_active ON ci_tokens (rule_id) WHERE state = 'active';
```

Before merging, try the migration on a PGlite at schema 4 with realistic rows. It only adds tables, but
`schema.test.ts` should cover it.

**Verifier** (`back/src/github-oidc.ts`), using Node's `crypto` only, with no JWT library:

- Fetch JWKS from `https://token.actions.githubusercontent.com/.well-known/jwks` (allowed by the egress guard, being a
  public host). Cache it for 1 h. On an unknown `kid`, refetch at most once a minute.
- Accept `RS256` only. Check `iss === "https://token.actions.githubusercontent.com"`,
  `aud === "sandboxrouting:" + accountId` with that account existing and active, `exp`/`nbf`/`iat` against the
  server clock with 60 s skew, and `repository_id`, `repository_owner_id`, `jti`, `run_id` and `event_name` present.
- github.com only at first. GHES and enterprise-specific issuers (`…/<enterprise>`) come later, as a per-rule
  `issuer` column.

**Exchange** `POST /v1/auth/github-actions` on the hosted router, `{ token }` → `201 { token, expiresAt, rule: {id,
label}, limits }`:

1. Verify the JWT (401 `bad_token` with a specific reason: `expired`, `wrong_audience`, `bad_signature`…).
2. In one transaction: `lockAccount`, load the account's `active` rules for `owner_id`, pick the most specific match
   (`repo-pinned` > `repo-unpinned` > `owner`, then oldest), pin an unpinned rule in the same write (§4.1), and insert
   the token. `jti` conflict → 409.
3. No match → `403 no_matching_rule` with **what we saw**: repository, ref, event, environment, workflow, and for
   each of the account's rules on that owner, which field didn't match. This is shown only to the caller, who already
   holds a valid JWT for that account's audience. Most setup failures are a mistyped ref or event, so this is what
   makes the feature usable.
4. No rate limit of its own (decided): the existing `entitlements` hook sees the exchange as action `"ci.exchange"`,
   so a private plugin can add one if abuse ever calls for it.

**Auth plumbing**: `defaultAuth.authenticate` routes `sbrc_` to `ciTokenAuth`, and `stillAuthorized` follows §4.2.
`accountRouter` reads the token's rule and passes `owner`, `stamp` and `limits` (W2) to `SandboxRouter`. It also
passes `config.allowPaid && rule.allow_paid !== false`, so a rule can only take paid usage away, never add it.

**`GET /v1/me` on the hosted router** gives `{ account, via, rule?, limits?, claims? }` for `sbr whoami` and the
action's log.

Tests (PGlite, an in-process JWKS and an RSA key made in the test): a good token exchanges; expired, wrong audience
(another account's id), wrong issuer, `alg: none`, HS256 and an unknown kid are refused; a reused jti gets 409; a fork
event (`pull_request` with `head.repo` ≠ base) has no token, so there is nothing to test beyond the docs; a
`pull_request_target` token is refused unless the rule lists it; two concurrent first exchanges with different
`repository_id` pin one; a rule disabled between authenticate and the create's write makes the write fail and the box
get deleted; a narrowing edit revokes non-matching tokens in the same transaction, and a widening one revokes none.

### W4. The action (M)

`action/` workspace: `src/main.ts`, `src/post.ts`, `src/setup/main.ts`, `src/setup/post.ts`, `action.yml`,
`setup/action.yml`, esbuild to `dist/`. Its only dependency is `@actions/core`, bundled.

`sandboxrouting/action@v1` inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `run` | required | Shell script, run with `sh -e -c` in `working-directory` inside the box |
| `account` | — | Account id for OIDC (required unless `router-key` is set) |
| `router-key` | — | `sbrk_…` fallback; masked |
| `router-url` | `https://mcp.sandboxrouting.com` | Self-hosters point it at their own |
| `image` | — | OCI image (only providers with `customImage`, see §9 R1) |
| `template` | — | `provider=name` lines |
| `cpu`, `memory`, `timeout` | router defaults | Size and lifetime (`timeout` capped by the rule) |
| `providers`, `exclude`, `prefer`, `avoid`, `strategy`, `needs`, `min-isolation`, `exec-timeout` | — | The spec flags `sbr` already has |
| `env` | — | `KEY=VALUE` lines sent to the box. Every value is masked with `core.setSecret`, since it may be a secret |
| `workspace` | `upload` | `upload` (tar of the checkout), `clone` (box clones the public repo at `github.sha`, no upload), `none` |
| `workspace-max-mb` | `200` | Fail early instead of uploading a huge tree |
| `working-directory` | `work` | Under `$HOME` in the box, as for jobs |
| `artifacts` | — | Globs inside the box, pulled into `artifacts-path` after `run` (even when it fails) |
| `artifacts-path` | `sbr-artifacts` | Local directory, ready for `actions/upload-artifact` |
| `keep` | `false` | Leave the box running (the id is in outputs); the deadline still applies |
| `ledger` | — | `ephemeral` turns on local mode (W7); anything else is refused |

Outputs: `sandbox-id`, `provider`, `exit-code`, `cost-usd`, `duration-sec`, `route` (JSON of `RouteAttempt[]`).

What `main` does:

1. Resolve auth and log `sbr whoami` (account, rule, limits).
2. Create with `Idempotency-Key = <run_id>-<run_attempt>-<GITHUB_ACTION>`, then `saveState` the id at once.
3. Transfer the workspace (§4.7). For `clone`, the box runs `git clone --filter=blob:none` + `git checkout <sha>`;
   no GitHub token goes to the provider unless the user adds one to `env` themselves.
4. Stream `run`: stdout and stderr to the log, with `::group::` around setup output. The exit code becomes the step's
   result (`core.setFailed` on non-zero, with the code in the message).
5. Pull artifacts.
6. Write the job summary: the route table (each provider tried or skipped and why, which lane, free left), the
   provider, duration, cost, and a link to the sandbox in the dashboard.
7. Kill (unless `keep`), and clear it from state.

`post`: kills whatever is still in state, on success, failure and cancellation alike. `post-if: always()` is the
default for JS actions.

`sandboxrouting/action/setup@v1`: same auth inputs plus `version` (of `sbr`). It installs the bundled `sbr` into
`$RUNNER_TOOL_CACHE` and exports `SBR_ROUTER_URL` and `SBR_ACCOUNT` (or `SBR_TOKEN` masked, for a router key). OIDC
itself happens inside `sbr` (W1 auth). Its `post` runs `sbr cleanup --run $GITHUB_RUN_ID --attempt $GITHUB_RUN_ATTEMPT`,
scoped to what this credential can see.

Tests: unit tests with `@actions/core` mocked (inputs → spec, masking of every `env` value, state written before use,
post kills on each outcome); `dist/` freshness as a hushrun check (build, then `git diff --exit-code action/dist`); and
an end-to-end workflow (W8).

### W5. Dashboard and back API (M)

Back (`back/src/app.ts`, admin scope; sessions included):

- `GET /v1/github/rules`, `POST /v1/github/rules`, `PUT /v1/github/rules/:id` `{…, expectedVersion}` → saved or 409,
  `POST /v1/github/rules/:id/disable|enable`, `DELETE /v1/github/rules/:id?expectedVersion=n`.
- Save-time resolution through GitHub's public API, authenticated with the OAuth app's client id and secret for the
  5000/h limit: `GET /users/{owner}` for `owner_id` (works for orgs); `GET /repos/{owner}/{repo}` for `repository_id`
  when it is public (→ `repo-pinned`), else `repo-unpinned`. The signed-in user's own login uses
  `users.github_id`, with no call.
- `GET /v1/github/tokens?rule=` lists active CI tokens (claims, expiry, last used); `POST /v1/github/tokens/:id/revoke`.
- `GET /v1/runs?days=` groups sandboxes by `github.run_id` + `run_attempt` (repo, workflow, sha, sandboxes, providers,
  duration, cost), read from `sandboxes.metadata`. It needs G9 closed (W6).

Dashboard: a new page, **GitHub Actions** (`app/(app)/github/`):

- The account id with a copy button, and ready workflow snippets (§7) with the account filled in.
- Rules: list, create and edit form. Defaults: same-repo events, no `pull_request_target`, no caps. Caps are optional
  fields. A red notice appears when a rule allows `pull_request_target` or covers a whole org. Edit
  conflicts re-read and show the row as it now is.
- Recent runs, each linking to `https://github.com/{repo}/actions/runs/{run_id}/attempts/{attempt}`, with a "Kill
  this run's sandboxes" button.
- The "last exchange refused" reason per rule. The hosted router logs a refusal summary per rule (no token, just
  claims). This tells people why their workflow can't get in without reading the job log.

The page follows the UI rules: a generation guard on polled lists, `busy` kept until a navigation leaves, rollback of
only what failed, and success shown only when the server says so.

The keys page gets a line under Router keys: "For GitHub Actions, prefer a trust rule: no secret to store."

### W6. Ledger, reporting and infrastructure (M): closes G6 and G9

- **Measure first.** Add a bench scenario (`bench/`) that writes 5k, 20k and 50k finished records to a
  `PostgresLedger` on PGlite and times `create` + `kill`. Record the numbers in this file.
- **Shorter retention on hosted.** Pass `compactAfterDays: 3` from `accountRouter`. That is safe for metering:
  compaction folds spend into `archivedUsd` by month, which `freeStatus` and `paidSpendThisMonth` already read.
  History stays in back's `sandboxes` table, so the dashboard keeps it. This cuts the row by ~20×.
- **If the bench still shows trouble at CI volume**, move the hosted ledger to one row per sandbox (`router_sandboxes`)
  behind the same `Ledger` interface. That is a separate design and only needed if the numbers say so.
- **Hosted metadata reporting.** `observeInto(report, data, now, HOSTED_METADATA_KEYS, snapshots)` with the
  `github.*` keys and `sandboxrouting.owner`. `toWireSandbox` already allowlists by key.
- **Database connections.** The router shares Cloud SQL `instance-1` (db-f1-micro, 25 connections) with three other
  apps. A long exec holds no transaction (checked: `ledger.update` runs only for lifecycle writes), but CI bursts open
  many short ones. Set `router_max_instances × DATABASE_POOL_MAX` ≤ 8 explicitly in `sandboxrouting-cloud`, and plan
  a move to a dedicated instance before announcing (§9 R4).
- **Cloud Run.** The request timeout is already 3600 s. Request bodies are capped at 32 MiB on HTTP/1, which W1's 8 MiB
  parts stay under. Lower the hosted handler's own body limit from 64 MiB to 32 MiB so it fails with our message, not
  Cloud Run's.
- **Held streams.** Watch instance concurrency (40) in Cloud Run metrics once CI traffic arrives; a held stream
  occupies a slot for up to an hour. Add a cap only if the numbers call for it.
- **Abuse.** The existing `route` entitlement hook, for the private plan limits.

### W7. Local mode in a runner (S)

For self-hosters and people who won't save keys with us: `ledger: ephemeral` on the action, provider keys from GitHub
secrets as env, and the action running the bundled local router.

- `SBR_HOME=$RUNNER_TEMP/sbr`; `selfHosted: "after-free"`, so **the runner's own Docker is the fallback when no free
  cloud credit is left**. That's useful, and it's free.
- The action prints, every time: "Free-tier limits aren't enforced across jobs in this mode: each job starts with an
  empty ledger. A provider may bill you after its free credit runs out."
- `allowPaid` is forced off unless `allow-paid: true` is also set.
- Post step: kill everything in the ephemeral ledger, then run `sbr sweep`.
- Optional reporting to back (`SBR_REPORT_URL`/`SBR_REPORT_TOKEN`) so runs still appear on the dashboard.

### W8. Docs, site, release and end-to-end (M)

- `docs/github-actions.md` becomes the user guide once built (this plan moves to the end or goes away). It is listed
  in `web/src/lib/docs.ts`, so it shows on the site.
- A short section in README and in `/quickstart`. A `/github-actions` landing page with the snippets and a diagram
  of the token exchange (web's diagram components).
- `action/README.md` with every input and output, the permissions block, the fork-PR behaviour, and what goes to
  the provider (the code, the env you send).
- **Release** (`.github/workflows/release-action.yml`, on `action-v*` tags): build, check `dist/` is fresh, attest
  provenance (`actions/attest-build-provenance`), push `action.yml`, `setup/`, `dist/`, `README.md` and `LICENSE` to
  `sandboxrouting/action` with a GitHub App or deploy-key token, tag `v1.x.y`, and move `v1`. Re-running it skips what
  already exists, like `release.yml`.
- **End-to-end** (`.github/workflows/action-e2e.yml` in this repo, not the action repo): on changes to `action/`,
  `src/client/` or `back/src/hosted-router/`, and nightly. `uses: ./action` against the hosted router with OIDC, on a
  dedicated `sandboxrouting-e2e` account with one free-tier provider key. Steps: run a command and check the exit code
  passes through; upload a 40 MiB workspace (more than one part); pull an artifact; cancel a job mid-run and check
  the post step killed the box (a second job polls `GET /v1/sandboxes`); exchange from a ref the rule doesn't allow
  and check the 403 says why. Skipped on fork PRs (no id-token, and that is the point).
- Add an `action` scope in `hushrun.yaml` (lint, typecheck, test, build, dist freshness), and add the same steps to
  `ci.yml`.

### W9. Security review (S, before Phase 2 ships)

A checklist, each item with a test or a written reason:

- No route from one account's audience to another account's rules (D3).
- A CI token can't see, exec in, read files of, extend or kill a sandbox outside its `sandboxrouting.owner` (G4).
- A client can't set `sandboxrouting.*` metadata, override stamped `github.*` keys, raise `timeoutSec` past the rule, name a provider outside
  `rule.providers`, or turn on paid usage.
- Revocation takes effect inside a write in flight (§4.2).
- JWT: RS256 only, `kid` required, JWKS from a fixed host, no `jku`/`x5u` followed.
- Logs never contain `sbrc_`/`sbrk_` values or JWTs. The refusal summary holds claims only.
- The action masks `env` values, the router key and the CI token. It never echoes the spec's env.
- Docs warn that the code and env you send go to a third-party provider, and recommend `min-isolation: microvm` for
  untrusted code.

### W10. Images everywhere (L, Phase 3)

`image: node:22` should work on as many providers as possible, without the person learning each one's template
system.

- **A provider capability per route to an image:** `customImage` (runs any image as is), or a new
  `imageBuild` adapter method that turns an OCI reference into the provider's native template (E2B: template from
  `FROM <image>`; Runloop: blueprint; others as their APIs allow). The planner treats a provider with `imageBuild`
  as eligible for `image`.
- **A build cache, one state machine:** `image_templates (account, provider, image, digest, state, template_id,
  error, built_at)` with `state CHECK (state IN ('building','ready','failed'))` and CHECKs tying `template_id` to
  `ready`. A create needing a build claims it (`INSERT … ON CONFLICT DO NOTHING`; the loser waits or routes
  elsewhere), so two jobs don't build the same template twice. A digest change (the tag moved) makes a new row; a
  failed build is retried after a backoff, decided on read.
- **Routing knows builds cost time:** a provider whose template is `ready` ranks as usual; one that would need a
  build ranks after providers that can start now, unless nothing else can take the request.
- **The hosted catalog grows** with image-capable providers (Fly, Vercel, Northflank, Blaxel, Namespace, Together,
  Docker Cloud, …) as each passes the audit in `src/hosted/catalog.ts`.

---

## 6. Phases

Each phase ships on its own and is usable when it lands.

| Phase | Contents | Ships as | Exit criteria |
| --- | --- | --- | --- |
| **0: works today** (S) | A docs section: hosted router + router key in a secret + `curl` for create/exec/kill, with a `post`-style `if: always()` cleanup step. | Docs only | A test repo runs a command on the hosted router from Actions. |
| **1: client + action, router key** (L) | W1, W2, W4 (key auth only), W6 retention + metadata, W8 docs/e2e with a key | `sandboxrouting` 0.4.0, `sandboxrouting/action@v1.0.0` | The e2e workflow passes; streamed logs show up live; cancelling a job kills its box; surface tests pass against local and remote. |
| **2: OIDC** (L) | W3, W5, W9, action OIDC as the default, W6 stream limits | back deploy + action v1.1.0 | A new user goes from sign-in to a green workflow with no secret in under 5 minutes; every W9 item has its test. |
| **3: bigger work** (L) | `workspace: upload` past 32 MiB, artifacts, detached long commands (past 60 min: `nohup` + log polling over exec), hosted jobs driven by a held request (`POST /v1/jobs?wait=1` with a GCS or Postgres checkpoint store, and the action re-attaching with `resume` after a dropped connection), local mode (W7) | action v1.2.0 | A 2-hour job finishes; a job survives its box being killed mid-step. |
| **4: GitHub App** (design first) | Webhooks (`workflow_job.completed` → kill that job's leftovers at once instead of at the deadline), a repo picker that pins private repo ids at save time, check runs with the route summary, team accounts, then `runs-on:` runners on sandboxes | separate plans | — |

---

## 7. Workflow examples (the docs will carry these)

**Run tests in a sandbox (OIDC):**

```yaml
permissions: { id-token: write, contents: read }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: sandboxrouting/action@v1
        with:
          account: ${{ vars.SBR_ACCOUNT }}
          image: node:22
          cpu: 2
          memory: 4096
          run: npm ci && npm test
          artifacts: coverage/**
      - uses: actions/upload-artifact@v7
        with: { name: coverage, path: sbr-artifacts }
```

**A test suite that makes its own sandboxes (SDK):**

```yaml
      - uses: sandboxrouting/action/setup@v1
        with: { account: "${{ vars.SBR_ACCOUNT }}" }
      - run: npm test   # the suite calls connectRouter(); SBR_ROUTER_URL and OIDC come from the environment
```

```ts
import { connectRouter, createRouter } from "sandboxrouting";
const router = process.env.SBR_ROUTER_URL ? await connectRouter() : await createRouter();
```

**Several steps on one box with the CLI (a preview URL in the summary):**

```yaml
      - uses: sandboxrouting/action/setup@v1
        with: { account: "${{ vars.SBR_ACCOUNT }}" }
      - id: box
        run: echo "id=$(sbr create --image node:22 --needs ports --timeout 1800)" >> "$GITHUB_OUTPUT"
      - run: sbr push ${{ steps.box.outputs.id }} . --to work
      - run: sbr exec ${{ steps.box.outputs.id }} -- 'cd ~/work && npm ci && (npm start &) && sleep 5'
      - run: echo "Preview: $(sbr url ${{ steps.box.outputs.id }} 3000)" >> "$GITHUB_STEP_SUMMARY"
      # setup's post step kills the box when the job ends
```

**Untrusted code in a microVM:**

```yaml
      - uses: sandboxrouting/action@v1
        with:
          account: ${{ vars.SBR_ACCOUNT }}
          min-isolation: microvm
          workspace: upload
          run: python run_generated_code.py
          # no env: nothing secret goes to the box
```

**Router key fallback (GHES, or before OIDC):** `router-key: ${{ secrets.SBR_ROUTER_KEY }}` in place of `account`.

**Local mode:** `ledger: ephemeral` plus provider keys in `env:` of the step (from secrets).

---

## 8. File-by-file

| File | Change |
| --- | --- |
| `src/core/router.ts` | `Router` interface extracted; `owner`, `stamp`, `limits`, `compactAfterDays` options; `create(spec, { idempotencyKey })` |
| `src/core/types.ts` | `CreateOptions`; reserved metadata prefixes |
| `src/server/http.ts` | NDJSON exec, `Idempotency-Key`, 400 on reserved metadata, body limit option |
| `src/client/remote-router.ts`, `remote-sandbox.ts`, `auth.ts`, `transfer.ts` | New (W1) |
| `src/core/jobs/checkpoint.ts` | Box-side tar/untar moved to `src/core/archive.ts`, shared with transfer |
| `src/cli.ts` | Remote mode; `push`, `pull`, `cleanup`, `whoami` |
| `src/index.ts` | Exports |
| `back/src/migrations/0005_github_actions.ts` | New (W3) |
| `back/src/github-oidc.ts`, `back/src/ci-tokens.ts`, `back/src/trust-rules.ts` | New: verifier, exchange + `ciTokenAuth`, rule CRUD + re-check on edit |
| `back/src/plugins.ts` | `Principal.via: "ci"`, `Action: "ci.exchange"` |
| `back/src/sessions.ts` | `defaultAuth` routes `sbrc_` |
| `back/src/app.ts`, `back/src/api.ts` | `/v1/github/*`, `/v1/runs` and their types |
| `back/src/hosted-router/server.ts` | `POST /v1/auth/github-actions`, `GET /v1/me`, stream limits |
| `back/src/hosted-router/account.ts` | Owner, stamp and limits from the principal; hosted metadata keys; `compactAfterDays: 3` |
| `dashboard/app/(app)/github/*`, `dashboard/lib/api.ts`, shell nav | New page (W5) |
| `action/**` | New workspace (W4) |
| `hushrun.yaml`, `.github/workflows/ci.yml`, `release-action.yml`, `action-e2e.yml` | Checks, release, e2e |
| `docs/github-actions.md`, `README.md`, `web/src/lib/docs.ts`, `web/src/app/github-actions/` | Docs and site |
| `sandboxrouting-cloud` (private) | Pool and instance caps; e2e account; action-repo push credential |

---

## 9. Risks and open questions

- **R1. The hosted catalog is thin for CI images today.** Of the 10 hosted providers, only Daytona and Koyeb have
  `customImage`, and Koyeb has no free tier. Until W10 lands, `image: node:22` routes to Daytona; the README says so
  next to the `image` input.
- **R2. `exec` streaming depends on the adapter.** Some call `onStdout` only at the end. List which of the 10 really
  stream, and say so in the provider pages.
- **R3. Personal accounts only.** An org's CI bills its owner's account, and a teammate can't see or manage the rules.
  Acceptable for launch; teams are a separate plan.
- **R4. Shared database.** CI bursts on db-f1-micro with 25 connections shared across four apps. Cap the pool now;
  move to a dedicated instance before the launch post.
- **R5. Our cost.** A held stream occupies Cloud Run for up to an hour. At concurrency 40 per 1 vCPU/512 MiB instance
  that's cents per stream-hour, but an abuser could hold many. Hence the stream caps (W6) and the entitlement hook.
- **R6. Things to verify against GitHub's current docs** before building on them: Marketplace's requirements for the
  action repository (one root `action.yml`; reportedly no workflow files, which is why e2e lives here); that `post:`
  runs on cancellation with the default `post-if`; the `node24` runtime; OIDC claim names
  (`runner_environment`, `job_workflow_ref`); the id-token's lifetime.
- ~~Q1~~ (one repository), ~~Q2~~ (a router key reaches only what it made), ~~Q3~~ (no default limits) and ~~R1~~
  (W10) are decided; see §0.
