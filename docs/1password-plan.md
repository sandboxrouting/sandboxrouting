# 1Password integration: research and plan

Status: phases 0–3 are built (2026-11-29); phase 4 waits on 1Password. How to use it:
[docs/1password.md](1password.md). Where the build differs from this plan, it says so below
("Built:").

People already use 1Password to get secrets to agents running in sandboxes. This plan covers two
asks:

1. **Provider keys from 1Password.** The router reads `E2B_API_KEY`, `DAYTONA_API_KEY` and the
   rest from 1Password, and the hosted router no longer has to keep its own copy.
2. **Passing secrets into sandboxes.** `OPENAI_API_KEY`, GitHub tokens and other secrets go from
   1Password into the sandbox's environment, so an agent never pastes or sees the value.

Each ask applies to both places the router runs: on someone's own machine (the SDK, CLI, REST and
MCP server) and on the hosted router (Cloud Run and Postgres).

---

## 1. Where we are today

| | How it works now | Code |
|---|---|---|
| Local provider keys | Read from `process.env`, which `createRouter` passes to adapters as `ctx.env`. | `src/core/router.ts:693` |
| Hosted provider keys | Typed into the dashboard or `connect_provider`, checked against the catalog, sealed with envelope encryption (a data key per row, wrapped by Cloud KMS or `SBR_SECRETS_KEY`), stored in `provider_credentials`, and opened per request with a 5-minute in-memory cache. | `back/src/secrets.ts`, `back/src/vault.ts`, `back/src/hosted-router/credentials.ts`, `src/hosted/catalog.ts` |
| Secrets into a sandbox | `SandboxSpec.env` at create time (94 of 120 adapters pass it on), `ExecOptions.env` per command, and `JobSpec.env` / `StepSpec.env` for jobs. Every surface takes literal values: SDK, REST, CLI and MCP (`create_sandbox`, `run_command`, `run_job`). | `src/core/types.ts`, `src/core/jobs/types.ts`, `src/mcp/server.ts` |

Two problems exist today, with or without 1Password:

- **Job env is stored as given.** `JobSpec` is kept whole in the ledger
  (`~/.sandboxrouting/ledger.json`, written with mode 0600; the hosted router has no jobs), so a
  secret passed to a job stays on disk. *Correction:* an earlier draft said `GET /v1/jobs/{id}`
  and `job_status` return it. They don't: `JobView` has no spec.
- **Secrets pass through the model.** For an MCP agent to give a sandbox `OPENAI_API_KEY`, the
  value has to sit in the agent's context. 1Password's own guidance is the opposite: keep values
  out of the model's context and inject them at runtime.

## 2. What 1Password offers (research summary)

Sources: the published `@1password/sdk` 0.5.0 package and its type definitions, 1Password's GitHub
READMEs, and search excerpts of developer.1password.com / 1password.dev. This session's network
blocks 1Password's doc hosts, so items marked ⚠ could not be checked against the docs themselves.
Verify them before building.

### Ways in

| Mechanism | What it is | Fit for us |
|---|---|---|
| **Secret references** `op://vault/item[/section]/field` (`?attribute=otp`, `?ssh-format=openssh`) | A pointer that is safe to store and log in place of a value. | The core building block for both asks. |
| **`op run --env-file .env -- cmd`** | The CLI resolves `op://` values and hands them to one child process only. | Works with our CLI and MCP server **today**, with no code from us. |
| **Service accounts** (token `ops_…`) | A token scoped to vaults and Environments, read or write per vault, fixed at creation. Doesn't expire by default; can be rotated or revoked at once. Can't reach Personal, Private or Employee vaults. | What nearly every third-party integration uses (Terraform, Pulumi ESC, the k8s operator, GitHub Actions, Kernel). |
| **JS SDK `@1password/sdk`** 0.5.0 (pre-1.0, MIT) | `createClient({auth, integrationName, integrationVersion})`, `secrets.resolve` / `resolveAll`, `items`, `vaults`, `environments.getVariables(id)` (beta). Auth is a service-account token, the desktop app (`DesktopAuth`, biometric prompt), or OIDC workload identity (preview). | Node only. A Rust core compiled to WASM, about 14 MB, no native build. Too heavy to be a hard dependency. Fine as an optional peer, the way we treat `modal`. |
| **1Password Environments** (beta) | Named sets of env vars. The desktop app mounts a virtual `.env` (Mac/Linux). Readable with the SDK or CLI, and a service account can be given access. | A good fit for "this sandbox gets this Environment". |
| **Connect server** | Self-hosted containers with a REST API, caching, and no rate limits after the first fetch. | One deployment per 1Password account, so it doesn't work multi-tenant. Self-hosters could use it. Low priority. |
| **Credential Broker / workload identity** (public preview, **Business** only, GA "late 2026") | The workload trades an OIDC token for short-lived access under a trust policy the customer's admin sets, and every delivery is logged. Serves Environments only. | The ideal hosted design (no long-lived secret stored by us), but Business-only and in preview. |
| **OAuth "Connect 1Password"** (Agentic Autofill partner program; dev-preview SDK `createOAuthClient` → `credentialBroker.environmentVariables.read`) | User-approved, scoped, revocable access for a SaaS, with no token pasted. Live today only for website logins (1Password for Claude, Browserbase, Browser Use). Partners register through a Business account. | The best end state for the hosted router. Env-var bundles are in a dev preview only. **We should contact 1Password's partner team now.** |

### Constraints that shape the design

- **Rate limits per service-account token** (⚠ the Individual and Families numbers come from search
  excerpts only):

  | Plan | Reads/hour | Writes/hour | Account-wide limit |
  |---|---|---|---|
  | Individual, Families | 1,000 | 100 | ~1,000 requests/day |
  | Teams | 1,000 | 100 | 5,000 requests/day |
  | Business | 10,000 | 1,000 | 50,000 requests/day |

  Going over returns HTTP 429, and people report lockouts of 15 minutes or more. Failed calls
  reportedly count against the daily limit too. **We can't resolve on every request without a
  cache.**
- **Injected env is visible to the sandbox.** Code inside the sandbox, including the agent, can read
  any secret put there. 1Password's references keep secrets out of the model's context and out of
  our storage. They don't hide the value from the box itself. Only brokering does that (section 6).
- The SDK and service accounts are still changing month to month (Environments, workload identity
  and OAuth are all beta or preview). Pin versions and keep 1Password behind an interface of our
  own.

## 3. Design

One idea underlies every phase: **wherever we take a secret value, we also take a secret
reference, and we resolve it as late as possible.** Values exist only in memory, just before they
go to a provider API or into a sandbox. We store references, report references and return
references. We never return values.

### 3.1 `SecretResolver` (new, `src/core/secrets/`)

```ts
interface SecretResolver {
  /** Schemes it handles, e.g. ["op"]. */
  schemes: string[];
  /** Resolves many references at once; one failure doesn't sink the rest. */
  resolveAll(refs: string[], signal?: AbortSignal): Promise<Map<string, { value: string } | { error: SecretError }>>;
}
```

There are two 1Password implementations. Config picks one; by default we use the first that is
available:

1. **`op` CLI** (`op read` / `op inject`). It needs nothing from npm, and it reuses whatever the
   person has already set up: desktop-app biometric unlock or `OP_SERVICE_ACCOUNT_TOKEN`.
   This is the right default on laptops.
2. **`@1password/sdk`** as an *optional peer dependency*, loaded with a dynamic import and skipped
   with an install hint when it's missing (the same pattern as `modal`). It authenticates with
   `OP_SERVICE_ACCOUNT_TOKEN` or `DesktopAuth`. It is needed for servers, CI and the hosted router,
   where there is no CLI.

Shared behaviour:
- **Cache** resolved values in memory, keyed by reference, for a TTL (default 10 min locally,
  configurable). Batch with `resolveAll`. On a 429, back off and report the provider as "secret
  source rate-limited" instead of failing silently.
- **Errors** name the reference and the reason (not found, no access, rate-limited, not signed in)
  and never include a value.
- Other schemes can come later (Vault, Doppler, Bitwarden, `env://`). Phase 1 doesn't build them;
  the interface just shouldn't rule them out.

Config (`sandboxrouting.json`):

```jsonc
{
  "secrets": {
    "onepassword": {
      "via": "auto",            // "cli" | "sdk" | "auto"
      "account": "my.1password.com", // desktop-app auth only
      "cacheTtlSec": 600,
      "allow": ["op://Sandbox/*"] // optional: references callers may ask for
    }
  }
}
```

### 3.2 Provider keys from 1Password: local

- Any provider variable can hold a reference:
  `E2B_API_KEY=op://Sandbox/E2B/credential`, in the environment or under a new
  `providers.<id>.env` map in config. (A config file of references is safe to commit. A config
  file of keys isn't.)
- `SandboxRouter` resolves a provider's references when it builds that provider's `ctx`
  (`ctxFor`), so only providers that are about to be used cost a lookup.
- `isConfigured` treats a reference as present. If resolving fails, we set an `auth` mark on the
  provider with the reason, and routing fails over the way it does for a bad key today.
  *Built:* a 1Password rate limit marks `rate_limit` instead. `providers.<id>.env` in config was
  left out: on the hosted router it would be a way to set host variables, and env references
  already cover it.
  `sbr providers` / `list_providers` show "key from 1Password (op://…)" and any resolve error.
- **No code needed, from day one:** document
  `claude mcp add sandboxes -- op run --env-file ~/.sandboxrouting/.env -- npx -y sandboxrouting mcp`
  and the same for `sbr serve`. Ship that page in phase 0.

### 3.3 Provider keys from 1Password: hosted router

The hosted router needs a credential to reach 1Password. That gives three tiers, from available
now to ideal:

**H1: service-account token, which nothing else needs (phase 2).**
- On the Provider keys page the person adds one **1Password connection**: a service-account token
  scoped to a vault they create for this (e.g. "sandboxrouting"). Each catalog field
  (`kind: "secret"`) then takes either a value, as today, or a reference
  (`op://sandboxrouting/E2B/credential`).
- **What we store:** the `ops_` token, sealed exactly the way provider keys are today (envelope
  encryption, KMS, AAD bound to the account), plus the references, which are not secret.
  Provider keys themselves are never stored. Rotating a key is done in 1Password and takes effect
  on the next cache expiry. Revoking the token in 1Password cuts us off immediately.
- Be honest in the UI: this is still *one* stored secret, but it can only reach a vault the person
  chose, they can revoke it without us, and rotations never involve us.
- **Option H1b, nothing stored:** the client sends the token on each request
  (`X-1Password-Token` header on `/mcp` and `/v1`, set in the MCP client's config). The hosted
  router keeps it only in memory for the request and the cache. This suits people who don't want
  us holding anything; the cost is the token sitting in their MCP config.
- Schema: a new `secret_sources` table (account, kind `onepassword`, sealed token, `version`,
  hints such as the last 4 characters and the service account's name), plus a way for
  `provider_credentials` to hold references. *Built:* references sit in the sealed JSON like any
  value, and the hints show a reference in full. That needed no schema change to
  `provider_credentials`.
- `AccountCredentials.env()` resolves references through an `SdkResolver` per account. The cache
  key adds the source's version and a hash of the references. Cache resolved values for **15 min**
  to fit Teams' and Individual's daily limits. With N Cloud Run instances, multiply the cost: about
  96 reads per reference per instance per day. Show the account's 429s on the Health page.
- **Before shipping, the catalog audit** (`src/hosted/catalog.ts` header) applies to the SDK
  itself:
  - (a) Do its HTTP calls go through Node's `fetch` and so through our egress guard? 1Password's
    hosts are public, so the guard allows them, but nothing should bypass it.
  - (b) Can one process hold clients for many tokens with no state shared between them?
  - (c) What does its WASM core cost in memory per client?

  This is a spike, not an assumption. *Built:* (a) the SDK's WASM core calls the global `fetch`,
  so the egress guard applies; (b) each token gets its own client, and each account its own
  `Secrets` (cache and masking); (c) not measured, so at most 200 connections are kept in
  memory.

**H2: workload identity / Credential Broker (phase 4, Business customers, after GA).**
The customer's admin trusts our Cloud Run service's Google OIDC identity as a Generic OIDC
provider and gives us a workload id, an Environment and an integration key. We store no long-lived
token. Per-delivery audit logs live in the customer's 1Password. It serves Environments only, so it
fits "the account's provider keys = one Environment".

**H3: OAuth "Connect 1Password" button (phase 4+, needs 1Password).**
If the dev-preview `credentialBroker.environmentVariables.read` becomes a supported partner API,
this is the end state: the user clicks, approves in 1Password, and we hold short-lived tokens only.
**Action now: contact 1Password's partner team** to get on the env-var preview and learn the
timeline. Registering an OAuth client needs a 1Password Business account on our side.

### 3.4 Passing secrets into sandboxes

- `SandboxSpec.env`, `ExecOptions.env`, `JobSpec.env` and `StepSpec.env` accept references as
  values: `{ "OPENAI_API_KEY": "op://Sandbox/OpenAI/credential" }`. The router resolves them just
  before `adapter.create` / `adapter.exec`. The adapter sees values; everything else sees
  references.
- **MCP:** the `create_sandbox`, `run_command` and `run_job` tool descriptions say "pass
  `op://…` references, not values". The agent only ever handles the reference. We add a read-only
  tool, `list_secret_refs`, that lists names and references (never values) from the allowed vault
  or Environment, so the agent can find what to ask for. This matches 1Password's own Environments
  MCP server, which exposes names only.
- **Whole Environments:** `envFrom: [{ onepassword: { environment: "<id>" } }]` on a sandbox or
  job loads every variable in a 1Password Environment (`environments.getVariables`). This is
  simpler than listing references when a project already keeps an Environment.
- **Jobs store references, not values.** The job spec in the ledger keeps the reference. Each new
  box a job moves to resolves it again, which also picks up a key rotated mid-job. *Built:* literal
  values stay as they were (a 0600 file, needed to resume elsewhere; never returned by the API),
  and the docs recommend references.
- **Masking.** A resolved value that shows up in `stdout`, `stderr` or an error we return (REST,
  MCP, job history) is replaced with `***`, as GitHub Actions does. It is a seatbelt, not a
  boundary: base64 or a split string gets through. Say so in the docs.
- **Allowlist.** `secrets.onepassword.allow` (glob over references) limits what a caller,
  especially an agent that may be prompt-injected, can pull into a box. On the hosted router the
  service account's vault scope is the hard limit and `allow` narrows it further. Recommend a
  dedicated vault per use.
- Hosted: the same H1 connection serves both provider keys and sandbox secrets. Sandbox-secret
  lookups are per request, so the cache matters even more there.

### 3.5 What never changes

- Reporting sends no env. It doesn't today (`src/report/wire.ts`) and references aren't added.
- Resolved values never go to the ledger, the dashboard, logs, error messages or MCP results.
- Without a `secrets` config and without `op://` values, behaviour is exactly as today, with no new
  dependency loaded.

## 4. Phases

| Phase | Scope | Size |
|---|---|---|
| **0: Docs** | README section and `docs/1password.md`: `op run` wrappers for `sbr`, `sbr serve` and every MCP client snippet on sandboxrouting.com/mcp; a dedicated vault with a service account for servers and CI; why references beat pasting keys into an agent. | ~1 day, no code |
| **1: Local references** | `SecretResolver` with CLI and SDK implementations; references in provider env and in sandbox, exec and job env; cache; masking; `allow`; `list_secret_refs`; resolve errors as `auth` marks; job specs keep references; fix the literal job-env leak. Tests: a fake resolver, plus a fake `op` binary on PATH in the style of the existing local-server tests. | ~1–1.5 weeks |
| **2: Hosted H1** | SDK spike (egress, multi-tenant clients, memory) → `secret_sources` migration, token sealing, `refs` on `provider_credentials`, dashboard form ("value or 1Password reference"), MCP tools (`connect_1password`, references in `connect_provider`), H1b header mode, 15-min cache, 429 surfacing on Health. | ~2 weeks after the spike |
| **3: Environments** | `envFrom` with a 1Password Environment, locally and hosted. Depends on Environments leaving beta, or on accepting the beta label. | ~3–4 days |
| **4: No stored token** | Workload identity (H2) for Business accounts once GA; OAuth partner flow (H3) when 1Password offers env-var access to partners. | Depends on 1Password |

## 5. Open questions and decisions

1. **H1 stored token vs H1b header-only on the hosted router.** Recommendation: build both. Saved
   is what most people want; header-only is for those who want us to hold nothing. *Built: both.*
2. **SDK as an optional peer (14 MB WASM) vs CLI only.** Recommendation: both locally, SDK on the
   hosted router (no CLI on Cloud Run). *Built: as recommended. The SDK is a dependency of back.*
3. **Partner outreach.** Someone needs to contact 1Password about the OAuth / Credential Broker
   env-var preview, since H3 is the only way to stop holding any secret. Do we have, or want, a
   Business account for OAuth client registration?
4. **Plan limits.** Do we warn Individual and Families users about the ~1,000 requests/day account
   limit (⚠ unverified) when they connect, or just surface 429s?
5. **Job resume with literal env.** Is it acceptable that a job given literal values can't resume
   in a new process, or do we keep encrypting them locally?
6. Verify the ⚠ items against developer.1password.com: plan availability of service accounts,
   write limits, batching cost of `resolveAll`, and how many service accounts an account can have.

## 6. Out of scope, worth noting

**Brokering instead of injecting.** The only way to keep a secret from the agent inside the box is
to never put it there. For example, a proxy on the sandbox's egress adds the
`Authorization` header for `api.openai.com` from 1Password, and the box holds only a placeholder.
That is a much bigger feature (providers differ in egress control), but references from phase 1
are the same handle it would use.
