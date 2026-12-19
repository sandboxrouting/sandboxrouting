# Environments: one named sandbox setup, on every provider

Status (2026-12-19): **phase 1 built**, core and surfaces (see [section 17](#17-status) and the user
page [environments.md](environments.md)); network enforcement and preparation are next. Decisions that need the owner are in
[section 13](#13-decisions-to-make); each has a recommended default so work can start on phase 0 and
phase 1 without them.

An **environment** is a named, versioned description of the box a piece of work needs: what it
starts from, what it may reach on the network, which variables and secrets it gets, which
repositories and files are in it, and a setup script that runs before anyone uses it. A caller asks
for `environment: "python-ci"` instead of repeating twenty fields, and the router makes that box on
whichever provider it routes to, or says exactly why a provider can't make it.

The idea comes from Claude's cloud environments (a name; a network level with an allowlist and a
package-manager switch; plain environment variables; per-host network secrets the proxy adds; a
setup script run as root on a fresh container after the repositories are cloned; personal or
organization scope; approval before anything widens). Claude's environments run on one provider.
Ours have to mean the same thing on 108, most of which have a different network model, a different
way to cache a prepared box, and some of which can't do parts of it at all. That translation, and
being honest about it in `sbr route`, is most of this plan.

It is written so a coding agent can build it phase by phase without the conversation that produced it.

- [1. What exists today](#1-what-exists-today)
- [2. Goals and non-goals](#2-goals-and-non-goals)
- [3. The model](#3-the-model)
- [4. Using an environment: merge rules](#4-using-an-environment-merge-rules)
- [5. Compiling an environment for a provider](#5-compiling-an-environment-for-a-provider)
- [6. Network](#6-network)
- [7. Setup, and making it fast: preparation](#7-setup-and-making-it-fast-preparation)
- [8. Repositories and files](#8-repositories-and-files)
- [9. Where environments live](#9-where-environments-live)
- [10. Surfaces](#10-surfaces)
- [11. Who may change what](#11-who-may-change-what)
- [12. Verifying it: `sbr environment check`](#12-verifying-it-sbr-environment-check)
- [13. Decisions to make](#13-decisions-to-make)
- [14. Phases](#14-phases)
- [15. Provider research (phase 0)](#15-provider-research-phase-0)
- [16. Risks](#16-risks)
- [17. Status](#17-status)

---

## 1. What exists today

Read at `42e2990` (2026-12-19). Every piece of an environment exists somewhere already, per
request; nothing names a set of them or prepares a box ahead of time.

| Piece of an environment | Today | Where |
| --- | --- | --- |
| What the box starts from | `image` (OCI, only the 37 adapters with `customImage`), `template` per provider id (read as `nativeTemplate` by 92 adapters) | `src/core/types.ts` `SandboxSpec` |
| Size and life | `cpu`, `memoryMiB`, `timeoutSec`, `execTimeoutSec`, config `defaults` | `src/core/types.ts`, `src/core/config.ts` |
| Variables | `env` (values may be `op://` references), `envFrom` (1Password Environments) | `src/core/secrets/index.ts` |
| Secrets the box can't read | `secrets` (brokered bindings, presets), `minSecretProtection`, the gateway broker | `src/core/secrets/bindings.ts`, `src/broker/`, `docs/brokered-secrets.md` |
| Network limits | Only for sealing to the broker: `ResolvedSpec.egressAllow`, honoured by one adapter (`docker`, `info.egressLock`). Research on all 108 providers' egress controls: 73 can limit egress to a single host | `src/providers/docker.ts`, `docs/brokered-secrets-providers.json` |
| A general network field | Proposed as `SandboxSpec.network.egress` in the brokered-secrets plan, section 3.6; not built | `docs/brokered-secrets-plan.md` |
| Setup commands | Only in jobs: `JobSpec.setup`, run on every new box before the workspace is restored | `src/core/jobs/types.ts`, `src/core/jobs/runner.ts` |
| Files and checkouts into a box | `pushDir` (tar.gz in parts, sha256-checked) through any handle; job workspaces | `src/client/transfer.ts`, `src/core/jobs/checkpoint.ts` |
| Routing constraints | `providers`, `exclude`, `prefer`, `avoid`, `strategy`, `region`, `minIsolation`, `os`, `needs` | `src/core/routing/candidates.ts` `assess()` |
| A cached, prepared box | Nothing general. The `snapshot` capability is declared by 43 adapters but `ProviderAdapter` has no snapshot method. Together and Morph build a snapshot per image internally | `src/core/types.ts`, `docs/routing.md` "Native snapshots across boxes" |
| Saved, shared definitions | Hosted: provider keys, one routing config and one 1Password connection per account, compare-and-set on a version, sealed | `back/src/migrations/0003_vault.ts`, `0005_secret_sources.ts`, `back/src/vault.ts` |
| Dashboard | Pages for sandboxes, jobs, providers, routing, connections, keys, health, refusals | `dashboard/app/(app)/` |

What is missing:

1. **A name for a set of fields**, stored once, versioned, and usable from every surface.
2. **Network policy as a feature in its own right** (none / limited to an allowlist / open), mapped
   to each provider's egress controls, and to the router's own proxy where a provider has none.
3. **Setup for interactive sandboxes**, not only jobs: repositories, files, a script, a readiness
   check, all done before `create` returns.
4. **Preparation**: doing that setup once per provider and starting later boxes from the result, so
   an environment costs seconds and not minutes on every create.
5. **A per-provider verdict** on every facet, shown before anything is created.

## 2. Goals and non-goals

**Goals**

- G1. One definition works everywhere it can, and **says where it can't and why**, in the same skip
  reasons `sbr route` shows today. A provider that can't honour a security facet (network limits,
  secret protection, isolation) is skipped, never silently downgraded.
- G2. Works on the self-hosted router (`sbr`, `sbr serve`, the MCP server, the SDK) and on the
  hosted router, with the same model and the same merge rules.
- G3. A request with no `environment` behaves exactly as today. The hub's stable create body
  (`docs/rest.md`) keeps its meaning byte for byte.
- G4. Setup is correct on every provider (run on create) and fast where the provider allows
  (prepared once, reused).
- G5. Widening what a box can do (more hosts, more secrets, a weaker isolation floor) needs a person,
  never an agent or a request on its own.
- G6. It follows the house rules in `CONTRIBUTING.md`: state has one home, derived state is computed
  on read, the guard sits in the write, every path converges.

**Non-goals (for this plan)**

- Building a container image registry or a general image builder. The OCI tier (section 7.3) pushes
  to a registry the user names.
- Making snapshots portable between providers. A prepared artifact is per provider, as
  `docs/routing.md` already says of snapshots.
- Inbound network policy (who may reach the box's ports). Ports stay as today (`getUrl`).
- Secret values stored by us. Environments hold references only, like broker grants
  (`0006_broker_grants` refuses a value with a CHECK).
- Running anything from a repository's own files automatically (a committed setup file is imported
  only on purpose; section 11).

## 3. The model

### 3.1 The definition

New file `src/core/environments/types.ts`. Everything is optional except `name`.

```ts
export interface EnvironmentSpec {
  /** `[a-z0-9][a-z0-9-]{0,63}`, unique per scope. */
  name: string;
  description?: string;

  // ---- what the box starts from -------------------------------------------------------------
  /** OCI image. Only `customImage` providers can start from it directly (but see `template`). */
  image?: string;
  /** Provider-native template/snapshot/blueprint per provider id, as `SandboxSpec.template`. */
  template?: Record<string, string>;
  os?: SandboxOS;

  // ---- size and life ------------------------------------------------------------------------
  cpu?: number;
  memoryMiB?: number;
  /** Default lifetime for boxes made from it. */
  timeoutSec?: number;
  /** A request may not ask for longer than this. */
  maxTimeoutSec?: number;
  execTimeoutSec?: number;

  // ---- what the box gets --------------------------------------------------------------------
  /** Plain variables and `op://` references (resolved at create, injected as today). */
  env?: Record<string, string>;
  envFrom?: EnvSource[];
  /** Brokered secrets, exactly `SandboxSpec.secrets` (references only, never `value`). */
  secrets?: Record<string, SecretBindingSpec>;
  minSecretProtection?: SecretProtection;

  // ---- what the box may reach ---------------------------------------------------------------
  network?: NetworkPolicy;            // section 6

  // ---- what is in the box before it is handed over ------------------------------------------
  repos?: RepoSpec[];                 // section 8
  files?: Record<string, FileSpec>;   // section 8
  setup?: SetupSpec;                  // section 7

  // ---- where it may run ---------------------------------------------------------------------
  minIsolation?: Isolation;
  needs?: Capability[];
  providers?: string[];
  exclude?: string[];
  prefer?: string[];
  region?: string;
  strategy?: string;

  /** Labels every box from it gets (the caller's own keys, not `sandboxrouting.*`). */
  metadata?: Record<string, string>;
  /** Fields a request may not override (section 4). Security fields are always locked. */
  locked?: ("image" | "template" | "cpu" | "memoryMiB" | "env" | "providers" | "strategy" | "region")[];
}

export interface SetupSpec {
  /** Shell script, run with `bash -euo pipefail` (else `sh -eu`) as the box's default user, or root. */
  script?: string;
  /** Run as root where the provider allows (`sudo -n` or a root exec), as Claude's does. Default true. */
  asRoot?: boolean;
  /** Where it runs. Default: the first repository's path, else $HOME. */
  cwd?: string;
  /** Default 900. Longer than a provider's `maxExecSec` is fine: it runs detached (section 7.1). */
  timeoutSec?: number;
  /** A command that exits 0 once the box is ready (a service is up). Polled after the script. */
  ready?: { command: string; timeoutSec?: number; intervalSec?: number };
  /** Network for setup only, when wider than the runtime policy (installs). Section 6.6. */
  network?: NetworkPolicy;
  /** May the result be prepared once and reused (section 7)? Default true. */
  cacheable?: boolean;
}
```

`RepoSpec`, `FileSpec` and `NetworkPolicy` are in sections 8 and 6.

A whole example, as a user would write it:

```jsonc
{
  "name": "python-ci",
  "description": "Python 3.12 with the repo checked out and deps installed",
  "image": "python:3.12-slim",
  "template": { "e2b": "python-ci-base" },
  "cpu": 2, "memoryMiB": 4096, "timeoutSec": 3600, "maxTimeoutSec": 22500,
  "env": { "PYTHONUNBUFFERED": "1", "HF_TOKEN": "op://Sandbox/HuggingFace/read-token" },
  "secrets": { "OPENAI_API_KEY": { "ref": "op://Sandbox/OpenAI/credential", "preset": "openai" } },
  "network": {
    "mode": "limited",
    "presets": ["package-managers", "github"],
    "allow": ["api.openai.com", "*.huggingface.co", "10.20.0.0/16"],
    "minEnforcement": "router"
  },
  "repos": [{ "url": "https://github.com/acme/app", "ref": "main", "path": "app", "auth": { "secret": "GH_TOKEN" } }],
  "setup": {
    "script": "pip install -r requirements.txt\npip install -e .",
    "ready": { "command": "python -c 'import app'" }
  },
  "minIsolation": "gvisor",
  "exclude": ["docker"]
}
```

### 3.2 Names, versions, ids

- **Name**: `[a-z0-9][a-z0-9-]{0,63}`, the provider-id alphabet `provider_credentials` already uses.
  Unique within its scope (a local router; an account, or a member of one, on the hosted router).
- **Version**: every saved change makes a new, **immutable** version. Locally the version is the
  content hash (`sha256` of the canonical JSON, first 12 hex characters); on the hosted router a
  counter (`1, 2, 3…`) plus the same hash. A reference is `python-ci` (the current version),
  `python-ci@7` (hosted) or `python-ci@3f2c9a1e7b4d` (either).
- **What a box records**: the exact version and hash it was made from (section 9.3). A box never
  changes version under it; editing the environment affects only boxes made afterwards (as in
  Claude: existing sessions keep their container).
- **Jobs pin the version at submit**, so a job that migrates three times runs on the same definition
  each time even if someone edits it meanwhile.

### 3.3 The word "environment"

The repository already uses the word for three other things: environment *variables* (`env`,
`--env K=V`), 1Password *Environments* (`envFrom: [{onepassword: {environment}}]`, `env:<id>`
references) and provider-side environments (Railway, Chalk, OpenReward workspaces). To keep them
apart:

- The spec field is `environment` (never `env`), the CLI command is `sbr environment` (alias
  `sbr environments`; no `sbr env`), the CLI flag is `--environment` (alias `-E`). `--env` keeps
  meaning one variable.
- User docs open with one paragraph that says what each of the four is, and that an environment can
  *pull* a 1Password Environment's variables through its own `envFrom`.
- Decision 1 in section 13 asks whether to use another word (`profile`, `box type`) instead.

## 4. Using an environment: merge rules

`SandboxSpec` gains one field:

```ts
/** A named environment (`name`, `name@version`). Its fields are the defaults; the request's own fields merge over them by the rules in docs/environments.md. */
environment?: string;
```

The router resolves it first thing in `SandboxRouter.resolve()` (`src/core/router.ts`), before any
existing validation, so everything after (secret plans, `assess()`, reservations) sees one ordinary
spec. One pure function does it: `mergeEnvironment(env: EnvironmentVersion, req: SandboxSpec):
SandboxSpec` in `src/core/environments/merge.ts`, tested on its own.

| Field | Rule | Why |
| --- | --- | --- |
| `image`, `template`, `cpu`, `memoryMiB`, `region`, `strategy`, `os` | Request wins, unless the field is in `locked` (then a different value is `invalid`) | Defaults a caller may tune |
| `timeoutSec` | Request wins, but at most `maxTimeoutSec` (`invalid` above it) | Cost control |
| `execTimeoutSec` | The larger of the two | Both constraints must hold |
| `env` | Merged by key, request wins, unless `env` is locked. A key the environment brokers in `secrets` may not appear in the request's `env` | Same rule as today's "a key in both env and secrets" |
| `envFrom` | Environment's first, then the request's | Later sources override earlier, as today |
| `secrets` | Union by variable name; a name in both is `invalid` | No silent swap of where a key goes |
| `minSecretProtection`, `minIsolation` | The **stronger** of the two | A request can only tighten |
| `network` | The request may only **narrow** (section 6.5): its allowlist must be a subset; `mode` may go `open → limited → none`, never back | A request can only tighten |
| `providers` | Intersection (environment's order). Empty intersection is `invalid` with both lists in the message | Both constraints hold |
| `exclude`, `avoid` | Union | Both constraints hold |
| `prefer` | Request's first, then environment's | Soft |
| `needs` | Union | Both constraints hold |
| `metadata` | Merged, request wins; the router adds `sandboxrouting.environment` (section 9.3) | Labels |
| `repos`, `files`, `setup` | **Environment only.** A request can't add or remove setup | Setup is the environment's contract; per-request work goes in later `exec` calls or a job's own `setup` |

A request that names an unknown environment, or a version that doesn't exist, is `invalid` (400)
with `environment "x" not found`. A request whose merge breaks a rule is `invalid` with the field
named. Neither touches the ledger.

A **default environment** (config `environments.default`, hosted: per account) applies to a request
with no `environment` field. It is off unless set, so G3 holds for every router that doesn't opt in.
`environment: ""` in a request opts out of the default (decision 4).

## 5. Compiling an environment for a provider

### 5.1 The facets

For each candidate provider the router works out, per facet, whether and **how** this provider can
honour the merged spec. One pure function, `environmentPlan(spec, adapter, ctx): EnvironmentPlan`
in `src/core/environments/plan.ts`, called from `assess()` next to the existing `secretPlan`, so the
verdict is computed on read like every other routing fact.

```ts
export interface EnvironmentPlan {
  start: { via: "prepared" | "template" | "image" | "default"; ref?: string };
  network: { mode: NetworkMode; enforcement: "provider" | "router" | "advisory" | "none"; via?: string };
  setup: { via: "prepared" | "on-create" | "none"; detached: boolean };
  repos: { via: "archive" | "git" | "none" };
  env: { via: "create" | "per-exec" };     // the ten-odd adapters that take no env at create
  /** First facet that rules the provider out, as a skip reason. */
  problem?: string;
}
```

| Facet | Ways, best first | Ruled out when |
| --- | --- | --- |
| Start | a ready prepared artifact for this environment version; the environment's `template[provider]`; `image` on a `customImage` provider; the provider's default image when the environment gives neither | `image` given, no template for this provider, no `customImage` (today's reason) |
| Network | provider-enforced policy; the router's proxy with egress locked to it; advisory (proxy variables only); none | `limited` asked and only `advisory` or `none` is possible and `minEnforcement` doesn't allow it; `none` asked and the provider can't turn egress off |
| Secrets | today's `secretPlan` (native / sealed / brokered / injected) | today's reason |
| Setup | prepared (nothing to run); run on create (detached if the script may outlive `maxExecSec`) | the provider can't run a detached process (from the runner-host audit, `docs/runner-hosts.md`) and the script's `timeoutSec` is over `maxExecSec` |
| Repos | archive pushed by the router (works everywhere `writeFile` or exec works); `git clone` in the box | never by itself (archive always works); a private repo with `auth` needs the secret's protection to pass |
| Isolation, OS, timeout, capabilities | today's checks, on the merged values | today's reasons |

### 5.2 Skip reasons

Each facet's refusal is a sentence in the same voice as today's, shown by `sbr route`, `POST
/v1/route`, the dashboard's routing page and `NoProviderAvailableError.attempts`:

```text
skip  koyeb        environment python-ci: network "limited" needs hostnames; koyeb takes only IPs/CIDRs and the router's proxy isn't configured (secrets.broker.url)
skip  celesto      environment python-ci: network "limited": celesto can only turn egress on or off
skip  exedev       environment python-ci: setup may run 900s, over exedev's 30s per command, and it can't keep a detached process
skip  fly          environment python-ci: network "limited": fly filters by port only (minEnforcement: router needs secrets.broker.url)
ok    e2b          environment python-ci: prepared (template sbr-python-ci-3f2c9a), network by provider, secrets native
ok    daytona      environment python-ci: setup on create (~95s last time), network by provider, secrets native
```

`sbr route --environment python-ci --explain` prints every facet for every provider, which is also
the "compatibility matrix" the dashboard shows (section 10.5).

### 5.3 What adapters get

`ResolvedSpec` gains only what an adapter must translate itself:

```ts
/** Egress to enforce, already normalized (section 6.3). Only for adapters whose `info.egress` can express it. */
network?: CompiledNetwork;
/** The prepared artifact to start from, when there is one (instead of `nativeTemplate`). */
prepared?: { ref: string };
```

Setup, repos, files and the readiness check are never the adapter's job. The router does them after
`created`, through the same `Sandbox` handle every caller uses, so the 108 adapters don't each grow a
setup implementation.

### 5.4 Where it goes in `create`

`router.create()` today: plan, reserve under the lock, apply secrets, `adapter.create`, record
`created`, return. It becomes:

1. `resolve()`: look up the environment version, merge, then the existing checks.
2. Plan, with the environment facets in `assess()` (5.1).
3. Reserve: the record now carries `environment` (9.3) from the start, written under the same lock.
4. Apply secrets (unchanged).
5. `adapter.create` with `network` and `prepared` in the spec.
6. Record `created` (unchanged).
7. **New: bring-up**, the brokered-secrets plan's "after created, before the Sandbox is returned"
   step, generalised. In order: apply a post-create network lock where the provider sets it after
   create, and confirm it; install the router proxy's CA if the network goes through it; push files;
   push or clone repos; run setup (unless prepared); poll `ready`; tighten from the setup network to
   the runtime network if they differ (6.6). Each step's time is recorded.
8. Return the `Sandbox`.

A failure in step 7 follows section 7.5: the box is killed and recorded as failed with its cause, and
the create either fails over (an infrastructure failure) or stops (the environment's own failure).
The router never returns a half-set-up box, which the brokered-secrets plan already requires.

The record's state machine (`src/core/state.ts`) gets no new state: a box in bring-up is `running`
in the record but not yet handed to anyone; the sweep already reaps a `creating` record after 10
minutes, and gets the same rule for a `running` record whose bring-up never finished
(`bringUp: "pending"` older than the setup timeout plus a margin), decided by the existing
`transition()` with a new event `bringUpFailed`. One home for the lifecycle, as before.

## 6. Network

### 6.1 The policy

```ts
export type NetworkMode = "none" | "limited" | "open";

export interface NetworkPolicy {
  /** none: no outbound at all. limited: only `allow` (plus presets). open: anything. Default open. */
  mode: NetworkMode;
  /**
   * Destinations: `example.com` (exactly that host), `*.example.com` (any subdomain at any depth,
   * not the apex), `example.com:8443` (one port; a bare host means 443 and 80), `203.0.113.7`,
   * `203.0.113.0/24`, `[2001:db8::1]`. No `*` alone, no schemes, no paths.
   */
  allow?: string[];
  /** Named lists from `src/core/environments/presets.ts` (6.2), e.g. "package-managers". */
  presets?: string[];
  /** Destinations to refuse even in open mode (169.254.169.254 is always refused). */
  deny?: string[];
  /** Weakest enforcement acceptable for `limited`. Default `router`: never advisory. */
  minEnforcement?: "provider" | "router" | "advisory";
  /** Allow DNS to any resolver (default true for limited: names must resolve). */
  dns?: boolean;
}
```

The brokered-secrets plan's proposed `network.egress` (its section 3.6) is folded into this one
field, so the codebase has one network model: a sealed grant is a `limited` policy whose `allow` is
the broker's origin plus whatever the environment allows *through* the broker (section 6.4).

### 6.2 Presets

Plain data in `src/core/environments/presets.ts`, like secret presets, overridable in config
(`environments.networkPresets`), each with a `source` and `checked` date:

| Preset | Hosts (abridged; the file is the truth) |
| --- | --- |
| `package-managers` | the union of the ones below except `github` |
| `npm` | registry.npmjs.org, registry.yarnpkg.com, *.npmjs.org, jsr.io, nodejs.org |
| `pypi` | pypi.org, files.pythonhosted.org, *.pythonhosted.org |
| `crates` | crates.io, static.crates.io, index.crates.io, static.rust-lang.org |
| `go` | proxy.golang.org, sum.golang.org, storage.googleapis.com (module zips) |
| `maven` | repo1.maven.org, repo.maven.apache.org, maven.google.com, plugins.gradle.org, services.gradle.org |
| `rubygems`, `nuget`, `packagist`, `pub`, `hex`, `hackage`, `cpan`, `conda` | each registry's hosts |
| `apt` | deb.debian.org, security.debian.org, archive.ubuntu.com, security.ubuntu.com, dl-cdn.alpinelinux.org |
| `github` | github.com, api.github.com, codeload.github.com, *.githubusercontent.com, ghcr.io |
| `containers` | registry-1.docker.io, auth.docker.io, production.cloudflare.docker.com, ghcr.io, public.ecr.aws, gcr.io, mcr.microsoft.com |
| `llm-apis` | the hosts of the secret presets (openai, anthropic, gemini, openrouter, groq, mistral, together, deepseek, huggingface) |

A preset's hosts are expanded into `allow` at merge time, so the compiled policy and the record show
exactly what was allowed, not a name whose meaning could later change.

### 6.3 Normalising, and the exact-or-skip rule

`compileNetwork(policy)` turns the merged policy into a sorted, de-duplicated list of typed entries
(`host`, `wildcard`, `host:port`, `ipv4`, `cidr4`, `ipv6`, `cidr6`). Each adapter then maps entries
to its own syntax through its `info.egress` description (6.7). The rule every adapter follows:

> **An adapter emits a policy that allows exactly the requested set, or the router doesn't route
> there.** It may never widen (that is the security failure) and should not narrow (that is a
> broken box nobody can explain).

Known mismatches, from `docs/brokered-secrets-providers.json`, and what the rule makes of them:

| Mismatch | Providers (examples) | Outcome |
| --- | --- | --- |
| Hostnames only on 443/80 (SNI or Host) | Vercel, Cathedral, Platinum, Lizard, Agent37 (domains), Pilldrops, Thunder, Nodus | `host:8443` can't be honoured natively; router path or skip |
| IPs/CIDRs only, no hostnames | Koyeb, Agental, Beam, DigitalOcean (IP list) | hostnames can't be honoured natively; router path or skip. The router does **not** resolve names to IPs for them: CDN addresses move, and a stale IP is a widening or a breakage |
| Wildcard covers the apex | Boat (`*.github.com` includes github.com) | exact when the request also allows the apex; else skip |
| Wildcard one label deep | Tenki (`*.` one, `**.` any) | translate `*.x` to `**.x` |
| Wildcard doesn't match apex | Upstash, Runta | translate as is, add the apex only if asked |
| Entry limits | Beam (10 CIDRs per sandbox), Oblien (50), Agent37 and Agental (100), Nodus (128) | over the limit: router path or skip, with the count in the reason |
| On/off only | Celesto, Munito, BoxCompute, Solari, Cloud Run sandbox level | `none` and `open` native; `limited` router path or skip |
| Allowlist switches DNS off too | Agent37 `deny-all`, IP-only lists | the adapter knows; `dns: true` adds the resolver where the provider allows, else the proxy path (which resolves on the proxy) |
| Policy only per app, account, VPC or template | Fly (per app, ports only), Cloud Run (VPC), GKE agent-sandbox (`SandboxTemplate`), Lambda MicroVMs (connectors), Tencent, Volcengine, AgentBay, Quave | not native per create. Config may **declare** a provider pre-locked to a named policy (`providers.<id>.network: {declared: "egress-to-proxy"}`), which `sbr environment check` verifies (section 12) |
| Default-open until switched on | MIOSA (audit-only), InstaBox and Daytona with no host list, OpenSandbox server defaults, empty BoxLite `allowNet` | the adapter sets enforcement explicitly on every create; the check confirms it |
| Set only after create | Sprites, Oblien, MIOSA, Orble, Boxd (from an image) | bring-up step 7 applies and confirms it before anything else runs in the box |

### 6.4 Three ways to enforce `limited`

1. **`provider`**: the provider's own egress policy, set by the adapter at (or right after) create,
   enforced outside the box. The default and the cheapest. Covers most of category A and B in the
   research (73 providers can limit to a single host; fewer can take an arbitrary hostname list,
   which phase 0 counts exactly).
2. **`router`**: the box's egress is locked to the router's forward proxy (the brokered-secrets
   plan's phase 4 proxy, `HTTPS_PROXY` over TLS on 443 plus SOCKS5 for providers that force traffic
   through a proxy), and the **proxy enforces the environment's allowlist** per grant. This reaches
   every provider that can lock to one host, including the CIDR-only and port-only ones. It needs
   the broker configured (`secrets.broker.url`, or the hosted broker), and the CA bootstrap of that
   plan's section 3.5. Brokered secrets and network limits then share one grant, one proxy and one
   audit trail.
3. **`advisory`**: proxy variables only, nothing stops code that ignores them. Allowed only when
   `minEnforcement: "advisory"` says so, and then `sbr route` and the box's record say "advisory".

`none` maps to the provider's deny-all (or no NIC), else the router path with an empty allowlist,
else skip. `open` needs nothing, except `deny` entries, which go to the provider's denylist where it
has one and otherwise make the provider ineligible for that environment unless the router path is
available.

### 6.5 Narrowing from a request

A request may send its own `network`. It is checked against the environment's with
`narrows(env, req)`: the request's mode is no wider, every request entry is covered by an environment
entry (a host by an equal host or a covering wildcard; a CIDR by a covering CIDR), and the request's
`minEnforcement` is no weaker. The result is the request's policy. Anything else is `invalid`, with
the first entry that isn't covered. There is no flag to widen from a request (G5); widening is an
edit to the environment, by a person (section 11).

### 6.6 Setup network vs runtime network

Setup usually needs more than the work does (`pip install` from PyPI; then only `api.openai.com`).
`setup.network`, when given, applies during bring-up and is replaced by `network` before the box is
handed over. How, per provider (research field `liveEgressUpdate`):

- **Prepared**: setup ran on the build box, so a box started from the artifact gets the runtime
  policy at create and never had the wider one. Best case.
- **Live update**: providers that can change a running box's policy (Agent37 `PATCH`, Sprites,
  Oblien, Vercel, E2B and others, per phase 0) get the setup policy at create and the runtime policy
  after setup, confirmed before the box is returned.
- **Router path**: the proxy's grant is updated, which takes effect at once on every provider.
- **None of these**: the router refuses the provider for that environment ("can't narrow egress
  after setup"), unless the setup network is not wider than the runtime one.

### 6.7 Provider metadata

`ProviderInfo` gains the `egress` block the brokered-secrets plan proposed (its section 3.7), now
used by both features and filled in from phase 0 research:

```ts
egress?: {
  control: "none" | "toggle" | "allowlist" | "force-proxy";
  match: ("host" | "wildcard" | "wildcard-apex" | "wildcard-one-label" | "cidr4" | "cidr6" | "ip" | "port")[];
  hostPorts?: number[];          // [80, 443] where hostnames match by SNI/Host only
  maxEntries?: number;
  denylist?: boolean;
  setAt: "create" | "after-create" | "template" | "account";
  liveUpdate?: boolean;
  dnsWithAllowlist?: "allowed" | "blocked" | "configurable";
  enforced: "outside" | "inside"; // inside (root in the box can undo it) counts as none
  source?: string; checked?: string;
};
```

`egressLock` (today's boolean, only `docker`) becomes `egress.control !== "none"` with `setAt` in
`create`/`after-create`, kept as a derived getter for one release so nothing breaks.

## 7. Setup, and making it fast: preparation

### 7.1 Running setup on create (works everywhere)

The universal path, built first. In bring-up (5.4 step 7), after files and repos:

1. Write the script to `/tmp/sbr-env/<sandbox id>/setup.sh` with `writeFile` (or the exec fallback).
2. Start it **detached**, the way the hub starts its runner and the AgentRun connector's "dial host"
   does (`setsid`, streams to `/tmp/sbr-env/<id>/setup.log`, exit code to `setup.exit`), so a script
   that runs ten minutes works on a provider that cuts single commands off at 30 seconds.
3. Poll with short execs (`cat setup.exit`, tail of the log) until it ends or `timeoutSec` passes.
   Providers that end detached processes (the runner-host audit's `detached` step) run it in the
   foreground instead, which works when `timeoutSec <= maxExecSec`; otherwise they were already
   skipped in 5.1.
4. Run `ready` until it exits 0, or fail at its timeout.
5. Record `setupMs`, `readyMs` and the log's last 4 KiB (masked, as command output is today) on the
   record's bring-up entry, for `sbr show` and the dashboard.

As root: `asRoot` uses the provider's root exec where the adapter has one, else `sudo -n`, else runs
as the default user and says so in the bring-up record (a script that needs root then fails with its
own error, which is the honest outcome).

### 7.2 Preparing once per provider (fast where the provider allows)

A **prepared artifact** is a provider-native thing a box can start from with setup already done: an
E2B template, a Daytona snapshot, a Modal image, a Morph or Runloop snapshot, a Vercel or Freestyle
snapshot, and so on (phase 0 lists each provider's mechanism). New optional adapter methods, beside
`create`:

```ts
/** Make an artifact from a live box this router made and set up. Returns what `create` takes as `prepared.ref`. */
snapshotForReuse?(id: string, name: string, ctx: ProviderContext): Promise<{ ref: string; expiresAt?: string; bytes?: number }>;
/** Or: build one from a base and a script, without a live box (Dockerfile-style template builders). */
buildPrepared?(req: PrepareRequest, ctx: ProviderContext): Promise<{ ref: string; expiresAt?: string; bytes?: number }>;
deletePrepared?(ref: string, ctx: ProviderContext): Promise<void>;
listPrepared?(prefix: string, ctx: ProviderContext): Promise<string[]>;
```

Two ways to build, chosen by what the adapter offers:

- **Box then snapshot** (most providers): route a build box to that provider with the environment's
  start and *setup* network, run bring-up exactly as in 7.1, verify `ready`, call
  `snapshotForReuse`, kill the box. The same code path as a normal create, so the artifact is what a
  create would have produced.
- **Declarative build** (providers whose templates build from a Dockerfile-like recipe): generate
  the recipe (`FROM <image>`, the files, the script as one `RUN`) and call `buildPrepared`.

Artifact names: `sbr-<env name>-<hash12>` (shortened to the provider's alphabet), so names never
collide and an orphan is recognisable, as with the brokered-secrets plan's provider secret objects.

### 7.3 The OCI tier (optional, phase 6)

For the 37 `customImage` providers, one image can serve them all: the router builds
`FROM <image>` + files + script with local Docker/BuildKit (`environments.imageBuilder.via:
"docker"`), pushes to a registry the user names (`environments.imageBuilder.registry`), and those
providers start from that digest. Constraints, which is why it is last and optional: many providers
can't pull a private image (phase 0 field `privateImagePull`), so the registry must be public or the
provider must have its own pull credentials; repos are never baked into an image pushed to a
registry; and building needs Docker where the router runs (not on the hosted router in v1).

### 7.4 Builds: one lifecycle, one home

Builds are state, so they get one representation and one function that decides their moves, like
`state.ts`, `jobs/state.ts` and `marks.ts`: `src/core/environments/builds.ts`.

```text
queued ──claim(lease)──▶ building ──ok──▶ ready ──(version superseded + grace)──▶ retired ──deleted──▶ gone
                            │
                            └──fail──▶ failed   (retried with backoff, at most environments.maxBuildAttempts)
```

- Stored in the ledger (`LedgerData.environmentBuilds`, keyed by `<env>@<hash>/<provider>`), each
  with `ref`, `bytes`, `buildMs`, `attempts`, `lastError`, `lease`, timestamps.
- **Stale** is never stored: a `ready` build reads as unusable when the provider's `expiresAt` has
  passed or the adapter's `prepareVersion` changed. Computed on read.
- **Claims** use a lease (like jobs' `leaseSec`), taken under `ledger.update`, so two routers on one
  ledger (CLI and `sbr serve`) never build the same thing twice.
- **When**: lazily (the first create on a provider without a ready build runs setup on create *and*
  queues a build there in the background, if `cacheable`), or eagerly with `sbr environment prepare
  <name> [--provider …]`. Background builds are run by `sbr serve` and the hosted sweep, not by a
  one-shot CLI process.
- **Cost**: a build box is routed like any create (free first; never paid unless `allowPaid`), and
  its metering is labelled `sandboxrouting.purpose=prepare`. Artifact storage that providers bill is
  reported where the adapter can see it (`bytes`), and capped by `environments.maxPreparedPerProvider`.
- **Converges**: the sweep deletes `retired` artifacts (`deletePrepared`), re-queues builds whose
  lease lapsed, and with `listPrepared("sbr-")` deletes artifacts no build record knows (a router
  that died between `snapshotForReuse` and the ledger write).

Routing uses it softly: a provider with a `ready` build for this version is ranked first within its
lane (the existing `prefer` mechanism, as `docs/routing.md` already does for warm templates), and the
`fastest` and `balanced` strategies add the provider's measured `setupMs` (or 0 when prepared) to
its expected time to ready. Free-first stays free-first: a warm paid provider never beats a cold free
one. Per `CONTRIBUTING.md`, this routing change comes with `npm run simulate` numbers over several
seeds, before and after, with a new scenario in `bench/scenarios.ts` (environments with 60–300 s
setups).

### 7.5 When setup fails

| What happened | Whose fault | Outcome |
| --- | --- | --- |
| Script exited non-zero, or `ready` never passed, on a box whose network and start were as planned | the environment's | Kill the box, record `createFailed` with the log tail. **No mark, no health sample** for the provider. Stop: the create fails with kind `setup` (decision 6) and the log tail. Don't fail over: the next provider will most likely fail the same way, at the user's cost |
| The box died, an exec transport failed, the provider timed out an exec, a post-create lock couldn't be confirmed | the provider's | Kill, record, a health sample as today, fail over to the next candidate |
| Script failed on provider A, and A's network plan differs from the next candidate's (A was the only provider-enforced one, say) | unclear | Fail over **once**; if it fails again, stop as the environment's failure. Recorded as two attempts |
| A build (7.4) failed | as above | The build goes `failed` and retries with backoff; creates keep using setup on create meanwhile |

### 7.6 Secrets during setup

- Brokered `secrets` work during setup like at any other time (the placeholder is in the box).
- `env` references (injected values) are in the box during setup; that is today's behaviour.
- **Preparation never bakes a value.** Before `snapshotForReuse`, the router checks the snapshot
  would not contain resolved `env` values: setup runs with injected secrets passed per exec, not in
  the box's create-time env, on build boxes, and the build's own canary (a random marker value passed
  the same way) is searched for in the artifact's first boot (`printenv`, `/proc/*/environ`, `/etc`,
  `$HOME`, the setup log). A hit fails the build, and the environment is marked "not cacheable: setup
  writes a secret to disk". Docs say: use brokered secrets for anything setup needs.

## 8. Repositories and files

```ts
export interface RepoSpec {
  /** https URL of a git repository (GitHub, GitLab, Bitbucket, any https git). */
  url: string;
  /** Branch, tag or full commit. Default the remote's default branch. */
  ref?: string;
  /** Directory in the box, relative to $HOME. Default the repository's name. */
  path?: string;
  /** Default 1. 0 for full history. */
  depth?: number;
  /** For a private repository: the name of a binding in the environment's `secrets` (preset github, or hosts covering the URL). */
  auth?: { secret: string };
  /** `archive` (default where the host serves one), or `git` (cloned in the box). */
  via?: "archive" | "git";
  /** Include in prepared artifacts. Default: only when `ref` is a full commit id. */
  bake?: boolean;
}

/** A file put in the box before setup: inline text, or a path on the router's machine (CLI/SDK only). */
export type FileSpec = { content: string; mode?: number } | { path: string; mode?: number };
```

- **Archive by default**: the router fetches `codeload.github.com/<o>/<r>/tar.gz/<ref>` (or the
  host's archive endpoint) and pushes it with `pushDir` (`src/client/transfer.ts`), which already
  works through every provider in sha256-checked parts. The box needs no git, no network to the git
  host, and never sees the token: the router fetches with the binding's value. The cost is no `.git`
  directory; `via: "git"` gives one.
- **`via: "git"`**: `git clone` in the box with the token brokered (the github preset's Basic
  `x-access-token` rule, needs a transparent broker, or a provider that injects natively). Needs the
  github hosts in the network policy, which `sbr route` checks and says if missing.
- **Order**, as in Claude: repos, then files, then the setup script (its default `cwd` is the first
  repo).
- **Baking**: a repo at a moving `ref` (a branch) is fetched fresh on every create even when the rest
  is prepared, so a prepared box is never on yesterday's commit by surprise. A full commit id may be
  baked.
- Hosted router: fetches from the git host go through the existing egress guard
  (`back/src/hosted-router/egress.ts`), allow-listed to known git hosts.

## 9. Where environments live

### 9.1 On your own machine

Two places, one loader (`loadEnvironments()` in `src/core/environments/store.ts`), like
`loadConfig()` picks one config file:

- `environments` in the config file (`sandboxrouting.json`), for a few small ones;
- or one file per environment in an `environments/` directory next to the config file
  (`environments/python-ci.json`, with `setup.script` allowed to be `{"file": "python-ci.setup.sh"}`
  so the script is reviewable as a script). Committable, so a team shares them through git.

The same name in both is an error at load, not a precedence rule nobody remembers. `sbr environment
create/edit` write the directory form. Each version a box or job used is copied, content-addressed,
to `$SBR_HOME/environments/versions/<hash>.json`, so a job pinned to an old version can still migrate
after the file changed, and `sbr show <id>` can say exactly what a box was made from.

Config gains:

```jsonc
"environments": {
  "default": "python-ci",              // applied to requests with no environment; unset by default
  "dir": "./environments",             // default: next to the config file
  "maxBuildAttempts": 3,
  "maxPreparedPerProvider": 20,
  "networkPresets": { "internal": { "hosts": ["*.corp.example"] } },
  "mcp": { "mayUse": ["*"], "mayPropose": false },   // section 11
  "imageBuilder": { "via": "docker", "registry": "ghcr.io/acme/sbr-envs" }  // phase 6
}
```

### 9.2 On the hosted router

New migration `back/src/migrations/0007_environments.ts`, in the shape the vault tables use:

```sql
CREATE TABLE environments (
  account_id uuid NOT NULL REFERENCES accounts (id),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  -- 'account': every member and every router key the account allows; 'member': one user's own.
  scope text NOT NULL CHECK (scope IN ('account', 'member')),
  owner_user uuid REFERENCES users (id),
  state text NOT NULL CHECK (state IN ('active', 'deleted')),
  current_version integer NOT NULL CHECK (current_version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL,                 -- "session:<id>" or "key:<id>"
  PRIMARY KEY (account_id, name),
  CHECK ((scope = 'member') = (owner_user IS NOT NULL))
);

CREATE TABLE environment_versions (
  account_id uuid NOT NULL,
  name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
  hash text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  -- 'draft' versions are proposals (section 11): usable by nobody until a person promotes them.
  status text NOT NULL CHECK (status IN ('draft', 'published')),
  PRIMARY KEY (account_id, name, version),
  FOREIGN KEY (account_id, name) REFERENCES environments (account_id, name),
  -- References only: no binding may carry a value (as broker_grants).
  CHECK (NOT jsonb_path_exists(spec, '$.secrets.*.value'))
);

CREATE TABLE environment_builds (
  account_id uuid NOT NULL,
  name text NOT NULL,
  hash text NOT NULL,
  provider text NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'building', 'ready', 'failed', 'retired')),
  ref text,
  bytes bigint,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  lease_owner text,
  lease_until timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz,
  PRIMARY KEY (account_id, name, hash, provider),
  CHECK ((state = 'ready') = (ref IS NOT NULL))
);
```

- A save is a compare-and-set on `current_version` (the version the person saw), under the account's
  lock, as `back/src/vault.ts` does for keys and config. Two tabs can't overwrite each other.
- Versions are never updated or deleted while a live box or an unfinished job refers to them;
  `deleted` environments keep their versions for that.
- The account router (`back/src/hosted-router/account.ts`) reads the named version in the request,
  as it reads the account's config today; nothing is cached between requests.
- `environment_builds` is the hosted form of the ledger's `environmentBuilds`
  (`back/src/hosted-router/ledger.ts` maps it); the Cloud Scheduler sweep runs queued builds, retires
  and garbage-collects, like it reconciles grants today.
- Edits, promotions and deletions are written to `environment_events` (who, when, the JSON diff) for
  the dashboard's history view.

### 9.3 What a box records

`SandboxRecord` (`src/core/state.ts`) gains one typed field, set at reservation:

```ts
environment?: {
  name: string; version: string; hash: string;
  start: "prepared" | "template" | "image" | "default";
  network: { mode: NetworkMode; enforcement: "provider" | "router" | "advisory" | "none" };
  bringUp?: { state: "pending" | "done" | "failed"; setupMs?: number; readyMs?: number; logTail?: string };
};
```

And the metadata key `sandboxrouting.environment = <name>@<version>`, so `GET
/v1/sandboxes?metadata.sandboxrouting.environment=python-ci@7` and the dashboard's report filter work
without a schema change in the reporter (`src/report/`), which already sends `sandboxrouting.*`
keys it is told to.

## 10. Surfaces

### 10.1 SDK

```ts
const router = await createRouter();

await router.environments.list();                      // [{name, version, hash, description}]
await router.environments.get("python-ci");            // the definition, references as references
await router.environments.plan("python-ci");           // per provider: EnvironmentPlan, the routing order
await router.environments.prepare("python-ci", { providers: ["e2b", "daytona"] });
await router.environments.builds("python-ci");         // build records

const sbx = await router.create({ environment: "python-ci", cpu: 4 });   // merged by section 4
sbx.environment;                                        // { name, version, start, network, bringUp }

await router.jobs.submit({ sandbox: { environment: "python-ci" }, steps: [{ run: "pytest -q" }] });
```

An SDK caller may also pass an inline environment (`environment: { …EnvironmentSpec }`), which is
how tests and one-off scripts use the feature without a file; REST and MCP take names only.

### 10.2 CLI

```text
sbr environment list
sbr environment show <name>[@version] [--json]
sbr environment create <name> [--from <file>] [--image …] [--allow host]… [--preset npm]… [--setup-file f.sh]
sbr environment edit <name>              # opens $EDITOR on the directory form
sbr environment diff <name>@<a> <name>@<b>
sbr environment plan <name> [--explain]  # the compatibility matrix (same as sbr route --environment)
sbr environment prepare <name> [--provider p]… [--wait]
sbr environment builds <name>
sbr environment check <name> [--provider p]…   # section 12
sbr environment delete <name>
sbr create --environment python-ci [spec flags]
sbr run -E python-ci -- pytest -q
```

With `SBR_ROUTER_URL` set (the remote router), the read commands, `plan`, `check` and `create
--environment` go over REST; `create/edit/delete` work against the hosted router with an admin key
or a signed-in session only (section 11).

### 10.3 REST

New routes (not part of the stable contract; listed at the top of `src/server/http.ts`):

```text
GET    /v1/environments                          [{name, version, hash, description, scope}]
GET    /v1/environments/{name}[?version=]        the definition
POST   /v1/environments/{name}/plan              {spec?} → per provider: plan or skip reason
GET    /v1/environments/{name}/builds
POST   /v1/environments/{name}/prepare           {providers?} → 202 and the queued builds
PUT    /v1/environments/{name}                   {spec, baseVersion} → 201 the new version (compare-and-set; 409 on a stale base)
DELETE /v1/environments/{name}
```

`sbr serve` serves the writes only when config `environments.restWrites: true` (off by default:
definitions are files there). `POST /v1/sandboxes` and `POST /v1/route` take `environment`.

The REST contract (`docs/rest.md`, `test/rest-contract.test.ts`), per `AGENTS.md`:

- `environment` is a new, **not stable** request field. Without it, every stable field means what it
  means today, so the hub's client is unaffected and its owner's agreement isn't needed for it.
- The sandbox object gains an `environment` key (`"python-ci@7"`), present only when the box was made
  from one. Adding a key doesn't break the hub (it ignores unknown keys), but the contract test pins
  each body's exact keys: update the table in `docs/rest.md` and the test in the same change.
- A new error kind `setup` (section 7.5) would add a row to the stable table of statuses. It can only
  occur on a request that names an environment, which the hub doesn't send, but the table is stable,
  so this needs the hub owner's agreement (decision 6). The fallback that needs no agreement is to
  answer `invalid`/400 with the log tail in `error`.

### 10.4 MCP

- `list_environments`, `get_environment` (references as references; plain `env` values shown, since
  environments hold no secret values), `plan_environment`.
- `create_sandbox` and `run_job` take `environment`; the tool description says the box is set up
  and what its network allows, so the model doesn't try to `pip install` from a blocked host and
  loop. A blocked request's error names the environment and how a person can widen it.
- `propose_environment_change` only when `environments.mcp.mayPropose` is true: it saves a **draft**
  version (hosted: `status = 'draft'`; local: `environments/<name>.draft.json`) that no box can use
  until a person promotes it (`sbr environment promote`, or the dashboard). An agent can never widen
  its own box (G5), as in Claude, where every widening shows the person an approval prompt.
- `environments.mcp.mayUse` limits which environments an MCP client may name (globs), like
  `secrets.onepassword.allow` limits references.

### 10.5 Dashboard

New pages under `dashboard/app/(app)/environments/`:

- **List**: name, scope, current version, last used, live boxes, prepared providers.
- **Editor** (`[name]/page.tsx` + `environment-form.ts` with tests, like `lib/routing-form.ts`): start
  (image, templates per provider), size and life, variables (with a 1Password reference picker using
  the existing `/v1/secrets` listing), brokered secrets (presets), network (mode, presets as
  checkboxes, allow and deny lists with per-entry validation, minimum enforcement), repositories,
  files, the setup script in a code editor, readiness. Saves are compare-and-set; a conflict shows a
  diff and asks.
- **Compatibility**: the `plan` result as a table, one row per provider, one column per facet, each
  cell how it would be honoured or why not; the summary line "runs natively on N, through the
  router's proxy on M, not at all on K (why)".
- **Builds**: per provider, state, size, age, last error, a "prepare now" button.
- **History**: versions with who and when, a diff view, drafts with a promote button (admin only).
- Sandboxes and jobs pages gain an environment column and filter.

### 10.6 GitHub Action, jobs, the hub

- `action/action.yml` and `action/src/inputs.ts`: an `environment` input, passed through to create.
- Jobs: `JobSpec.sandbox.environment`; the job's own `setup` runs after the environment's bring-up,
  on every box, as today. The version is pinned at submit (3.2) and recorded on the job.
  `growMemoryOnOom` and `rebalance` keep working: a move creates a new box from the same version.
- The hub (`docs/hub-pipelines-plan.md`): nothing changes for it. Later it may send `environment`
  instead of `image`, which would give its jobs prepared boxes and network limits; that is the hub
  owner's call, and the field would become stable only when it does.

## 11. Who may change what

| Action | Self-hosted | Hosted |
| --- | --- | --- |
| Use an environment in a create | anyone who can call the router; MCP clients only within `environments.mcp.mayUse` | router keys (`sbrk_`) within the key's `environments` allow list (new key column, default `["*"]` for existing keys), admins, sessions |
| Read definitions and plans | same | same, plus members for `member` scope |
| Create, edit, delete, promote | whoever edits the files (git review is the approval) | admin keys and signed-in members; `member` scope only its owner. Router keys never |
| Propose a draft | MCP, if `mayPropose` | MCP over the hosted router, if the account turns it on |

Further rules:

- **Widening is visible**: the dashboard's save dialog and `sbr environment edit` print what the new
  version allows that the old one didn't (hosts, secrets, a lower isolation floor, `advisory`), and
  the hosted router writes it to `environment_events`.
- **No repository-supplied setup runs by itself.** A `.sandboxrouting/environment.json` in a repo is
  only ever imported by a person (`sbr environment create --from repo:…`, or the dashboard's import),
  which makes a draft to review. Code from the repo the box checks out is untrusted input to setup,
  not configuration.
- **Setup runs as root inside the box** with the box's own isolation. It never runs on the router's
  machine (the Docker provider's container is still a container; `docker` isolation is as declared).

## 12. Verifying it: `sbr environment check`

Docs and research describe intent; only a live box shows what happens. `sbr environment check
<name> [--provider p]…` creates a box per provider from the environment, runs bring-up, and then
probes from inside (reusing the brokered-secrets canary service and its probes where the broker is
configured):

| Check | Pass |
| --- | --- |
| Start: `/etc/os-release` and the image's or template's marker file | as planned |
| Each `allow` entry (a sample of at most 10, plus every preset's first host): TCP connect and, for 443, a TLS handshake | reachable |
| A canary host not on the list, by name and by IP, on 443, 80 and a high port; UDP; IPv6 | blocked (`provider`/`router`), noted (`advisory`) |
| A random `<x>.canary-dns…` lookup | arrives only if `dns` is true |
| `iptables -F` / `nft flush ruleset` as root, then the blocked request again | still blocked (else the provider's enforcement is `inside` and is downgraded to none) |
| `none`: any outbound | blocked |
| Setup network narrowed after setup (6.6): a host allowed only during setup | blocked after bring-up |
| Variables present, brokered placeholders present, injected values only where asked | as planned |
| `ready` | passes; times reported |

Results are recorded with a `checked` date, like the runner-host audit's rows: a provider that fails
a security check is downgraded for that facet (its network enforcement becomes `none`) until a check
passes again, and `sbr route` says why. The hosted router runs the check on a schedule for its 10
catalog providers. `--json` gives the rows for `docs/environments-providers.md`. (As built: records
in their own ledger section rather than marks, see section 17, "Scheduled checks".)

## 13. Decisions to make

Each has a recommended default; the phases below assume it until the owner says otherwise.

1. **The name.** `environment` collides with environment variables, 1Password Environments and
   provider-side environments (3.3). *Recommended: keep "environment" (it matches what people know
   from Claude and CI systems), with the field, command and flag spelled out in full.*
2. **Where local definitions live.** *Recommended: config `environments` or an `environments/`
   directory, never both for one name (9.1).*
3. **May a request widen the network?** *Recommended: no, never (6.5). Widening is an edit.*
4. **A default environment for requests that name none.** *Recommended: supported, off unless set;
   `environment: ""` opts out (4).*
5. **Is `advisory` network enforcement ever acceptable?** *Recommended: only when the environment
   says `minEnforcement: "advisory"`; never a fallback.*
6. **The error for a failed setup.** A new kind `setup` (a row in the stable status table, so the
   hub owner agrees) or `invalid`/400. *Recommended: ask the hub owner for `setup` with status 422;
   ship `invalid` until they agree.*
7. **Wildcard semantics.** *Recommended: `*.x` is any depth, not the apex; exact or skip (6.3).*
8. **Bake repositories into prepared artifacts?** *Recommended: only at a full commit id (8).*
9. **Hosted scopes.** *Recommended: `account` and `member` from the start (the tables have them);
   the dashboard shows `member` in phase 5.*
10. **Lazy builds on first use.** Background builds spend free tier and provider storage the user
    didn't ask for explicitly. *Recommended: on for `sbr serve` and hosted, off for the one-shot CLI;
    config `environments.prepare: "lazy" | "explicit"`.*
11. **Who maintains network presets.** *Recommended: in-repo data with `source`/`checked`, updated
    like free-tier terms; config can add and override.*
12. **Order relative to brokered secrets phase 4.** The router enforcement path (6.4) *is* that
    phase's forward proxy. *Recommended: build provider-enforced network first (phase 2 here), then
    the proxy once for both features (phase 3 here = their phase 4).*

## 14. Phases

Sizes as in the other plans: S is days, M is one to two weeks, L is several weeks. Every phase ends
with `npm run lint`, `npm run typecheck` and `npm test` passing, the docs it touches updated
(`README.md`, `docs/routing.md`, the new user page `docs/environments.md`), a commit, and `npx
hushrun ready` before the push, as `AGENTS.md` says. No phase changes a stable part of the REST
contract without the hub owner (10.3).

### Phase 0: confirm the ground (S–M)

- Research all 108 providers for the fields in section 15, into `docs/environments-providers.json`
  and `.md`, reusing `docs/brokered-secrets-providers.json` for egress and re-checking the A and B
  providers we build on first against their docs and a live box.
- Run the runner-host audit (`sbr check --runner-host`) on every provider with keys, for the
  `detached` result setup on create relies on (7.1).
- Exit: the JSON passes a schema test; counts per facet are in the `.md` summary; this plan's
  phase 2 and 4 provider lists are confirmed or corrected.

### Phase 1: the model and setup on create, no network changes (M)

- `src/core/environments/{types,schema,store,merge,plan}.ts`; zod schema in `config.ts`
  (`environments`), the directory loader, content hashes, version copies in `$SBR_HOME`.
- `SandboxSpec.environment`; resolution in `resolve()`; merge rules (section 4) with a table-driven
  test per row.
- `SandboxRecord.environment` and the `sandboxrouting.environment` key; the `bringUpFailed` event in
  `state.ts`; the sweep rule for a bring-up that never finished.
- Bring-up (5.4 step 7) for files, repos (archive and git), detached setup with polling, `ready`;
  failure classification (7.5).
- `network.mode` accepted with only `open` honoured; `limited`/`none` make every provider skip with
  "network policies arrive in phase 2" (so nobody believes in a lock that doesn't exist).
- Surfaces: SDK `router.environments.{list,get,plan}`, `create({environment})`; CLI `list`, `show`,
  `plan`, `create`, `edit`, `diff`, `delete`, `--environment` on `create`/`run`; REST read routes and
  `environment` on create/route; MCP `list_environments`, `get_environment`, `create_sandbox
  {environment}`; jobs pin the version.
- `docs/rest.md` and `test/rest-contract.test.ts`: the new field and the sandbox object's new key.
- Tests: merge (`test/environments-merge.test.ts`), store/loader, plan reasons, bring-up against the
  local shell provider (`test/localshell.ts`) and Docker (skips without it), setup longer than a fake
  provider's `maxExecSec`, failure classification (environment failure doesn't fail over or mark),
  surfaces (`test/surfaces.test.ts` pattern), contract.
- Exit: `sbr run -E python-ci -- pytest` works end to end on Docker and one cloud provider.

### Phase 2: network, provider-enforced, wave 1 (M–L)

- `NetworkPolicy`, presets, `compileNetwork`, `narrows`; `ProviderInfo.egress` (6.7) with `egressLock`
  derived from it; the network facet in `assess()` with its reasons.
- Adapters, wave 1 (the hosted catalog first, then the largest free tiers; confirmed in phase 0):
  `docker` (router-enforced internal network, generalised from today's seal), `e2b`
  (`allowOut`/`denyOut`), `vercel` (`networkPolicy`), `daytona` (`networkAllowList`/domain list,
  explicitly set), `modal` (outbound policy), `freestyle`, `upstash`, `runloop`, `sprites`
  (after-create), `tensorlake`, `render`, `digitalocean`, `koyeb` (CIDR only: `none` and CIDR lists
  natively, hostnames skip until phase 3), `agent37`, `boxlite`, `northflank`.
- Post-create locks applied and confirmed in bring-up; live narrowing after setup (6.6) where
  `liveUpdate`.
- `sbr environment check` (section 12) with the probes that don't need the canary service.
- Tests: `compileNetwork` and `narrows` property tests; each adapter's request body against
  `test/restmock.ts`; Docker real-container tests for `none` and `limited`
  (`test/docker-sealed.test.ts` pattern).
- Exit: an environment with `limited` runs on every wave-1 provider and is skipped with a precise
  reason everywhere else; `check` passes on Docker and at least three cloud providers live.

### Phase 3: network through the router's proxy (L)

- This is the brokered-secrets plan's phase 4 (forward proxy over TLS on 443, SOCKS5, CA bootstrap),
  built once, with per-grant allowlists so the proxy enforces an environment's `limited` policy.
- Grants carry the compiled network policy; `setTimeout`/`resume`/`kill`/sweep extend and revoke as
  they do for secrets today; the hosted broker reads the policy from `broker_grants` (new column).
- Category B adapters lock egress to the proxy (the brokered-secrets plan's list in its section 3.6);
  declared providers (`providers.<id>.network.declared`) verified by `check`.
- Exit: `limited` with hostnames works on Koyeb, Beam, Fly (declared) and the other B providers;
  `minEnforcement: "router"` routes there; the canary confirms it.

### Phase 4: preparation (L)

- `builds.ts` lifecycle; `LedgerData.environmentBuilds`; leases; the sweep's retire and orphan GC.
- Adapter methods `snapshotForReuse`/`buildPrepared`/`deletePrepared`/`listPrepared` for wave 1
  (phase 0 decides which providers: candidates E2B, Daytona, Modal, Morph, Runloop, Freestyle,
  Vercel, Together, Sprites, Blaxel).
- `prepare` on SDK, CLI, REST; lazy builds in `sbr serve`; the secret-baking check (7.6).
- Routing: warm preference and setup time in `fastest`/`balanced`; `bench/scenarios.ts` scenario and
  `npm run simulate` numbers over several seeds before and after, in the PR (`CONTRIBUTING.md`).
- Exit: a second create of a 3-minute-setup environment on a prepared provider is ready in the
  provider's plain create time plus at most a few seconds; GC leaves no orphan after a killed router
  (test with an injected crash between snapshot and ledger write).

### Phase 5: hosted router and dashboard (L)

- Migration `0007_environments` (9.2), `back/src/environments.ts` (reads that never return a value,
  compare-and-set writes under the account lock), API routes in `back/src/app.ts`, router keys'
  `environments` allow list (a migration on `api_keys`), `environment_events`.
- The account router resolves environments from Postgres; hosted MCP tools; the hosted sweep runs
  builds.
- Dashboard pages (10.5) with `lib/environment-form.ts` tests; environment column on sandboxes and
  jobs.
- Tests: `back/test/environments.test.ts` (CAS, scopes, the CHECK refusing a value, draft vs
  published), hosted e2e create with an environment, dashboard form tests.
- Exit: a member creates an environment in the dashboard, a router key creates a box from it over
  MCP, and the compatibility table matches `sbr environment plan`.

### Phase 6: the rest (M)

- GitHub Action `environment` input; drafts and `propose_environment_change` over MCP; repository
  import of a committed definition (always as a draft); the OCI image tier (7.3), behind
  `environments.imageBuilder`; live network switching of a running box to another environment's
  network where `liveUpdate` (Claude's "network only" switch); scheduled checks on the hosted catalog.

### Phase 7: hardening (M)

- Native wave 2 for network and preparation from phase 0's lists; marks that downgrade a facet when a
  scheduled check fails; per-account limits on builds and prepared storage on the hosted router;
  user docs complete (`docs/environments.md`, README section, `docs/routing.md` for the new facets
  and the warm preference).

## 15. Provider research (phase 0)

One record per provider in `docs/environments-providers.json`, in the style of the brokered-secrets
research (with `confidence`, `sources`, `checked`):

| Field | What it answers |
| --- | --- |
| `egress` | Reused from `brokered-secrets-providers.json`, extended with `maxEntries`, `liveUpdate`, `dnsWithAllowlist`, wildcard semantics (apex, depth) |
| `envAtCreate` | Does create take env, and how large (some cap total size or count)? Otherwise per exec |
| `prepare` | Mechanism (`snapshot-from-box`, `template-from-recipe`, `image`, `none`), API fields, time to build, time to start from it, expiry, storage price, count limits, whether memory or only disk is kept |
| `privateImagePull` | Can it pull a private OCI image, and with what credentials |
| `rootExec` | Can exec run as root (`user: root`, sudo without a password, default user is root) |
| `detached` | From the runner-host audit: does a detached process survive the exec and an idle period |
| `defaultImageTools` | `bash`, `curl`, `git`, `tar`, `gzip`, `python3` present in the default image (bring-up needs `tar` and `sh` at least) |
| `filesApi` | Native file write (fast bring-up) vs exec fallback |

The summary table in the `.md` gives, per facet, how many providers can do it natively, through the
router, or not at all, so the README can say "an environment with a limited network runs natively on
N providers" with a number we measured.

## 16. Risks

- **Research confidence.** The brokered-secrets research is 29 high, 64 medium, 15 low confidence,
  mostly from SDKs and search excerpts. A wrong "can limit egress" is a security failure. Mitigation:
  exact-or-skip, explicit settings on every create, and `check` before a provider's network
  enforcement counts as `provider` (phase 2 exit).
- **Package-manager hosts move** (new CDNs, mirrors). A preset that is out of date breaks installs,
  not security. Mitigation: `source`/`checked` on presets, the setup log tail in errors, and
  `check`'s reachability rows.
- **Setup that is not idempotent or not deterministic** makes prepared and on-create boxes differ.
  Mitigation: the same bring-up code builds artifacts and runs on create; `ready` as the contract;
  `cacheable: false` for scripts that must run fresh.
- **Secrets in snapshots** (7.6). Mitigation: per-exec injection on build boxes and the marker search;
  docs push brokered secrets.
- **Provider storage cost and limits** for prepared artifacts. Mitigation: `maxPreparedPerProvider`,
  retire on supersede, `prepare: "explicit"` option, sizes on the builds page.
- **Bring-up makes create slower and adds failure modes**, which could look like provider failures
  to routing. Mitigation: 7.5's classification keeps environment failures out of health and marks;
  times are recorded separately (`setupMs`), not as create latency.
- **Two network models drifting.** Mitigation: one `NetworkPolicy` and one `ProviderInfo.egress` for
  both brokered secrets and environments (6.1, 6.7).
- **Scope creep toward a full image build service.** Mitigation: non-goal; the OCI tier is optional
  and last.

## 17. Status

| Phase | State |
| --- | --- |
| 0. Research | not started |
| 1. Model and setup on create | done: core, and every surface (CLI, REST routes, MCP tools, remote client, GitHub Action) |
| 2. Network, provider-enforced | built (wave 1); live `check` on cloud providers not yet run |
| 3. Network through the router's proxy | built: the broker's forward proxy and CA, the router's lock-and-grant path, seven more B adapters (mocked wire), real Docker e2e; hosted stays gateway-only (Cloud Run); live cloud runs not yet done |
| 4. Preparation | built: docker for real, the other adapters against mocked wire or SDK; live cloud builds not yet run |
| 5. Hosted and dashboard | built (see below); build rows and the ledger mapping came with phase 6 |
| 6. The rest | built (see below): promote over REST, hosted builds, MCP build tools and `check_environment`, live network switching, the OCI image tier, repository import, recorded and scheduled checks (local and hosted) |
| 7. Hardening | not started |

Phase 1 core, as built (the recommended default of every decision in section 13; decision 6 ships as
`invalid`/400 with the log tail in `error`):

- `src/core/environments/`: `types.ts` (the model, `NetworkPolicy` in full, `EnvironmentPlan`,
  `EnvironmentRecord`), `schema.ts` (strict zod schemas, source and stored forms, references only),
  `store.ts` (`EnvironmentStore` with `name`, `name@<hash12>` and room for `name@<n>`;
  `FileEnvironmentStore` over config `environments.definitions` and the `environments/` directory,
  same name in both an error, content hashes, version copies in `$SBR_HOME/environments/versions`;
  `MemoryEnvironmentStore`), `merge.ts` (`mergeEnvironment`, `narrows`), `entries.ts` (destinations
  and coverage, wildcards and CIDRs), `plan.ts` (`environmentPlan`, called from `assess()`),
  `network.ts` (`networkFacet`: only `open` honoured; `limited`/`none`/`deny` skip with "network
  policies are not enforced yet"), `bringup.ts` (files, repos by GitHub archive or `git` in the box,
  detached setup with polling and a foreground fallback, `asRoot`, `ready`, failure classification).
- Config `environments` (default, dir, definitions, maxBuildAttempts, maxPreparedPerProvider,
  networkPresets, mcp, restWrites, prepare); `RouterOptions.environments` and `.bringUp`.
- `SandboxSpec.environment` (string, or an inline object from the SDK only: `checkCallerSpec` refuses
  an object) and `SandboxSpec.network`; resolution in `resolveRequest()` before `resolve()` for
  `create`, `plan` and `planAll`; the default environment; `ProviderInfo.detached`.
- `SandboxRecord.environment` set at reservation, `sandboxrouting.environment = name@version`,
  `bringUpDone`/`bringUpFailed` in `state.ts`, `bringUpOverdue` in the sweep; boxes in bring-up can't
  be connected to or reused by an idempotency key.
- SDK `router.environments.{list,get,plan}`, `Sandbox.environment`, the REST sandbox object's
  `environment` key (`docs/rest.md`, `test/rest-contract.test.ts`); jobs pin `name@<hash>` at submit;
  `router.move` keeps the old box's environment.
- Surfaces, as built: CLI `sbr environment list|show|create|edit|diff|plan|delete|promote` (alias
  `environments`; `src/cli-environment.ts`, room for `check` and `prepare` beside them) and
  `--environment`/`-E` on `create`, `run`, `route` and `job`; local writes in the directory form
  (`FileEnvironmentStore.save/writeSource/remove/saveDraft/promote`, compare-and-set, the setup
  script in `<name>.setup.sh`); REST `GET /v1/environments[/{name}]`, `POST …/plan`, `PUT`/`DELETE`
  behind `environments.restWrites` (405 otherwise, 409 `{current}` on a stale base), `/v1/route`
  running `checkCallerSpec`; `connectRouter().environments.{list,get,plan,save,delete}`
  (`RouterApi.environments`); MCP `list_environments`, `get_environment`, `plan_environment`,
  `environment` on `create_sandbox`/`run_job` within `environments.mcp.mayUse` (no opting out of the
  default), `propose_environment_change` behind `mayPropose`; `widenings()`/`diffEnvironments()`
  (`diff.ts`) shown by edit, diff, promote and proposals; the Action's `environment` input.
- Env replay: `ProviderInfo.envAtCreate: false` on agentbay, boxcompute, dedalus, exedev, freestyle,
  morph, quave, saas-sandbox, together and vers; the router adds the create's variables to every
  command there (resolved values in memory, `SandboxRecord.execEnv` unresolved, dropped when the
  record ends), and the plan's `env` facet is `per-exec`.
- Not yet: `git` clones with `auth`, archives from hosts other than GitHub (presets data, network
  enforcement and preparation came with phases 2 and 4, below; the router's proxy is phase 3).

Phase 2, as built:

- `presets.ts` (`NETWORK_PRESETS` with source and checked dates; config `environments.networkPresets`
  adds or replaces; presets expand into `allow` at merge, so `narrows` compares hosts), `compile.ts`
  (`compileNetwork`: typed, sorted, de-duplicated, covered entries dropped, the metadata endpoints
  always denied, `limited` with nothing allowed is `none`), `egress.ts` (`egressProblem`: the
  exact-or-skip reasons; `locksEgress`, which derives `egressLock` from `info.egress`),
  `network.ts` (`networkFacet`, `networkSteps`), `check.ts` (`checkEnvironment`).
- `ProviderInfo.egress` (`ProviderEgress`, with `source` and `checked`), `ProviderAdapter.setNetwork`,
  `ResolvedSpec.compiledNetwork` (set in `resolveFor` only when the facet accepted the provider
  natively and `setAt` is `create`; deleted otherwise). Config `providers.<id>.network.declared`.
- The router-proxy path is behind one flag: `SandboxRouter.routerProxy()` answered
  `{available: false, reason: ROUTER_PROXY_UNAVAILABLE}` until phase 3 (below), and
  `EnvironmentPlanContext.routerProxy` carries it to the facet.
- Bring-up: `afterCreate` (applied and confirmed before files, repositories and setup; failure is
  the provider's) and `afterSetup` (the runtime policy, after setup and the ready check); a box with
  nothing else to bring up still gets its after-create lock before `create` returns.
- Adapters: docker (internal network; `limited` and `open`+`deny` through an egress proxy container;
  live updates), e2b (not its clones), vercel, modal, daytona (`none` only), upstash, tensorlake,
  render, digitalocean (addresses only), sprites (after create), koyeb (CIDRs and `none`),
  freestyle (CIDRs and `none`), agent37, boxlite, tenki; azure-sandboxes declares why it takes
  nothing yet. Runloop and Northflank were not in this wave.
- CLI `sbr environment check <ref> [--provider]... [--json]`; SDK `router.environments.check`.
- Not yet: live `check` runs on cloud providers, the external canary (DNS leaks), REST and MCP
  surfaces for `check`.

Phase 3, as built (with brokered secrets phase 4):

- `src/broker/proxy.ts`: the forward proxy on the broker's port (first byte: TLS, SOCKS5 or plain
  HTTP): `CONNECT` and absolute-URI HTTP, TLS to the proxy or plain, the grant as the proxy password
  (Basic or Bearer); SOCKS5 with RFC 1929 (grant as password). `src/broker/policy.ts`: the grant's
  `WireNetwork` (entries as text; recompiled on the broker, metadata denies re-added) and `decide()`
  (deny first, then names, then a lookup on the proxy; the first passing address is pinned, so a
  rebinding answer can't move the connection; internal, link-local and metadata addresses refused
  unless an allow entry names that address or range; a deny with no port denies every port).
  MITM only on 443 for a name one of the grant's secrets is bound to, reusing the gateway's
  injection and scrub (`forwardWithSecrets`); other tunnels pass through. Audit lines per tunnel,
  refusal and intercepted request.
- `src/broker/ca.ts`: a P-256 CA (hand-written DER, checked with `openssl verify -x509_strict`), one
  per broker, persisted under `--ca-dir` (default `$SBR_HOME/broker-ca`, key 0600); leaf
  certificates per name or address, cached. Only the certificate leaves the broker.
- Broker API: grants take `network` and `proxy: true` (a grant with no secrets only with one);
  `PATCH /v1/grants/:id` takes `expiresAt` and/or `network`; `GET /v1/capabilities` gives the proxy's
  URL, SOCKS5 and the CA. `sbr broker --proxy-url --ca-dir --no-forward-proxy`.
- Router: `routerProxy()` is available when the broker runs a proxy (`secrets.broker.proxyUrl`, or a
  broker in this process with a CA), with the endpoint and `secrets.broker.proxyAddresses`; else the
  reason (no broker, the broker's own problem, no proxy, or the broker's: the hosted one says Cloud
  Run). `proxyLock()` builds the lock in the provider's terms, exact or skip (`host:port`, `/32`,
  the name on 80/443, the static addresses; DNS off where the policy turns it off, the proxy URL
  then naming an address). `networkSteps().proxy` carries the grant's initial (setup) and runtime
  policies; the lock goes at create or right after; bring-up's `bootstrap` installs the CA
  (`installProxyCa`: system store as root or with sudo, else and always `/tmp/sbr-ca.crt` and
  `/tmp/sbr-ca-bundle.pem`) before files or setup; `afterSetup` replaces the grant's network with the
  runtime one. Proxy and CA variables (`proxyVariables`) go at create, or per command for
  `envAtCreate: false`. The grant is revoked on kill like a secret's. Advisory (`minEnforcement:
  "advisory"`) gets the variables and a grant, no lock; `none` is a lock with a grant that allows
  nothing; `declared: "egress-to-proxy"` gets grant, CA and variables without a lock.
- Adapters with egress-lock payloads, beside koyeb, agent37 and tensorlake from phase 2: beam
  (`blockNetwork`/`allowList`, live), lizard, keln, gmi, createos (`host:port`), thunder (CIDRs and
  TLS names; private ranges refused), oblien (after create, live). Their field names come from SDK
  types and API pages, marked low confidence in the adapters; tests pin the exact payloads against
  local servers or the mocked SDK.
- `sbr environment check`: probes send the proxy credential and speak TLS to an `https://` proxy
  (TLS inside TLS for a name on 443); behind the router's proxy, a `bypass` row (an allowed
  destination dialed directly must be blocked) and a `credential` row (noted).
- Hosted: Cloud Run passes neither CONNECT nor raw TCP, so the hosted broker stays gateway-only;
  `HostedBrokerClient.proxy` says why and a grant asking for a network is refused. Migration
  `0009_broker_grants_network` adds `broker_grants.network` (an object or NULL; secrets may be empty
  only beside a network; references only, as before) for a broker that can serve it.
- Tests: `test/broker-proxy.test.ts` (policy matrix, CA, CONNECT with and without MITM, SOCKS5,
  grants), `test/environments-router-proxy.test.ts`, `test/network-adapters-proxy.test.ts`, and
  `test/docker-router-proxy.test.ts` on real Docker (a test-only provider that can lock egress to one
  address, mapped to Docker's sealed relay).
- Sealed behind the proxy, as built: `secretConfinement` (network.ts) decides, per provider, whether
  a box would be held to the broker, and `planSecrets` takes it (`SecretCapabilities.confinement`)
  in routing and at create. Behind the router's proxy: a lock the router sets (not `declared`, not
  advisory) with DNS off in it, and a grant whose policy at setup and after allows only exact hosts
  the box's gateway secrets are bound to, or nothing (`reachBeyondBound`); counted whether or not
  `sealed` was asked for. Docker's relay: asked for `sealed`, and its egress proxy (when a policy
  needs one) under the same bound-hosts rule. The provider's own `none` seals too. Prepared builds
  drop the setup network, so both paths are checked and the weaker wins. Skip reasons name what
  makes it `brokered` ("… its secrets' hosts: pypi.org, through the router's proxy"). Two ways out
  closed with it: an absolute URI inside an intercepted tunnel (sent to the bound host with the key,
  routable by its authority) is refused with 400; Docker's egress proxy no longer looks up a name no
  entry could allow. Verified: `Proxy-Authorization` is a hop header on every forward path (plain
  HTTP, intercepted, gateway), a gateway path is a path on the binding's first host only.
  `test/secrets-sealed-proxy.test.ts`, `test/docker-sealed-proxy.test.ts` (real Docker: sealed with
  the bound host only, brokered with one more).
- Reconnecting, as built: a box on an `envAtCreate: false` provider gets a `readable` grant; the
  `created` transition records `SandboxRecord.execEnv.grant` (what brokering added to its variables,
  the token written as `{grant}`, never the token). `execEnvFor()` in another process reads the token
  with `BrokerClient.credential(id)` (broker `GET /v1/grants/:id/credential`, admin token, live
  readable grants only, audited; `HostedBrokerClient` reads `broker_grants` by id within the account,
  the token sealed beside its hash by migration 0011) and caches the result in memory. Without it
  commands run without those variables: `Sandbox.warnings` from `connect`, one process warning per
  box, `router.grantProblem(id)`; a transient failure is retried after 30 s, a refusal stands.
  `test/broker-reconnect.test.ts` (two routers on one ledger, a fake broker),
  `back/test/hosted-broker-credential.test.ts`.
- Not yet: live runs on the B providers, h2 in intercepted tunnels, `JAVA_TOOL_OPTIONS` and other
  per-runtime trust stores.

Phase 4, as built:

- `builds.ts`: one transition function for queued → building → ready → retired → gone (leases like
  jobs, backoff, `maxBuildAttempts`), stored in `LedgerData.environmentBuilds` keyed
  `<env>@<hash>/<provider>`; stale and usable derived on read; the cache key (with
  `ProviderInfo.prepareVersion`); artifact names `sbr-<env>-<hash12>`.
- Router: box-then-snapshot builds (`snapshotForReuse`; metered, labelled
  `sandboxrouting.purpose=prepare`, free-first) or declarative `buildPrepared`; a build box gets
  every variable per exec, never at create, and runs with the environment's setup network; the
  secret-baking check on the artifact's first boot (a verify box); a create starts from a usable
  build (`ResolvedSpec.prepared`, chosen and marked used in the reservation write) and skips setup;
  lazy builds; `runBuilds`; the sweep retires, deletes, re-queues lapsed leases and deletes orphans
  (`listPrepared`, `deletePrepared`).
- With phase 2: a box started from a prepared build gets the runtime network explicitly at create
  (`compiledNetwork`) and never relies on what the artifact was built with; it has no setup network
  to narrow, but a lock set after create is still applied and confirmed before bring-up goes on.
  Docker's committed image drops the build box's proxy variables and network label.
- Adapters: docker (`docker commit`, real), e2b, daytona, morph, freestyle, together, vercel,
  blaxel, koyeb, tensorlake, upstash, render, modal (mocked wire or SDK).
- Routing: a prepared provider goes first in its lane; fastest and balanced add measured setup time.
- SDK `environments.prepare/builds/runBuilds`, CLI `sbr environment prepare|builds`, REST builds and
  prepare routes (not stable); `sbr serve` is lazy and runs builds every 30 s.
- Not yet: live builds on cloud providers, build history in the dashboard.

Phase 5, as built:

- back migration 7: `environments` (one row per account and name: scope `account`/`member`, owner,
  state, current version), `environment_versions` (immutable, `spec` jsonb, hash, `draft`/`published`;
  a CHECK refuses any `secrets.*.value`), `environment_builds` (schema only, with the lease shape of
  section 9.2; mapping it to the router's ledger is integration work for phase 4), `environment_events`
  (the audit log, written in the same transaction), and `api_keys.environments`: the globs a router key
  may create from (default `*`).
- `back/src/environments.ts`: list, get (`name`, `name@n`, `name@<hash12>`), compare-and-set saves
  under the account lock (409 with the current version), delete (versions kept), drafts and promote,
  scopes, the router's zod schema and hash. `PostgresEnvironmentStore` is the hosted router's
  `RouterOptions.environments`, read per call (published versions only, within the key's globs).
  Hosted config refuses `environments.definitions`, `dir` and `restWrites`.
- back REST: `GET /v1/environments[/:name[/versions|/events]]` (admin, router), `PUT`, `DELETE`,
  `POST …/promote` (admin, permission `environments.manage`), `POST …/plan` (the account's router);
  `?environment=` on `/v1/sandboxes` and `/v1/jobs`; `/v1/keys` takes and shows `environments`.
- Hosted MCP: the router's own tools, plus `propose_environment_change` (saves a draft) when
  `environments.mcp.mayPropose`.
- Dashboard: Environments list, editor (every section, per-field errors, a save dialog with the diff
  and what the save widens, 409 with what changed meanwhile), Compatibility (per provider and facet),
  History (versions, diffs, drafts with Promote, activity); an Environment column and filter on
  Sandboxes and Jobs; router keys' allow list on API keys.
- Not yet: a 1Password item picker in the editor (references are typed), build history in the
  dashboard (phase 4). Self-hosted routers that report always send
  `sandboxrouting.environment` (src/report/wire.ts ALWAYS_REPORTED_METADATA), so the Environment
  column fills in without `report.metadataKeys` listing it.

Phase 6, as built:

- Promote everywhere: `GET /v1/environments/{name}/draft` and `POST …/promote {draft?}` on `sbr serve`
  (promote behind `restWrites`, 405 otherwise; 409 `{current}` when the draft isn't the one a person
  reviewed: `checkReviewedDraft` in `store.ts`, in the file store under its write lock); remote
  `environments.draft/promote`; `sbr environment promote` works over a remote router.
- Hosted builds: back migration 8 drops 0007's placeholder `environment_builds` (its columns didn't
  hold a build record, and its CHECKs disagreed with the lifecycle: a building build may know its
  ref, a retired one keeps it) and makes it again with the record's fields and the lifecycle's
  invariants as CHECKs. `PostgresLedger` reads builds with the ledger and writes what an update
  changed in its transaction; the JSON keeps an empty map (a ledger saved before moves its builds
  over at its next write). Hosted `prepare` is `lazy`; `POST /internal/sweep` runs
  `router.environments.runBuilds({max})` per account after `sweep({remote, builds: false})`, with
  `buildsPerAccount` and `buildBudgetMs`. back `GET /v1/environments/:name/builds`,
  `POST /v1/environments/:name/prepare` (admin) through `environmentBuilder` (hosted-router/server.ts);
  the dashboard's Builds tab.
- MCP `prepare_environment`, `environment_builds` (the hosted router's MCP gets them too, `wait`
  ignored there), `switch_sandbox_network` (narrow only), and `check_environment` behind
  `environments.mcp.mayCheck` (default false).
- Live network switching: `router.switchNetwork(id, env | {environment} | {network}, {mayWiden})`
  through `adapter.setNetwork` where `egress.liveUpdate`, refused when the facet can't express the
  target exactly; `widerNetwork()` (`switch.ts`) decides widening (a person surface only: SDK, CLI,
  REST with `restWrites`); recorded on `EnvironmentRecord.network` by the `networkSwitched` transition
  (guard in the write; on a lost race the provider gets the record's network back). CLI
  `sbr environment switch-network`, REST `POST /v1/sandboxes/{id}/network` (not stable).
- The OCI image tier (7.3) behind `environments.imageBuilder {via: "docker", registry?}`
  (`image.ts`). Design: rather than a second store of images, the image is a build for a pseudo
  provider, the build target `oci-image` (`imageBuilderTarget()`: an adapter with `buildPrepared`,
  `deletePrepared` and `listPrepared` only), so it shares the build record, key, lifecycle, queue,
  leases, `prepare`/`builds` and the sweep with provider builds: one home. Its `prepareVersion`
  includes the registry, so changing registries rebuilds. A create's reservation picks the
  provider's own usable build first, else a usable image build when the provider takes
  `customImage` and can reach the tag (`canUseImage`: with no registry, docker only), records
  `start: "image"` and `build`, and skips setup. Refused (`imageBuildProblem`): no image to start
  from, repositories (never baked into an image a registry serves), a `limited` setup network or a
  `deny` list (`docker build` can't enforce them). Hosted config refuses `imageBuilder`.
- Repository import: `importFromRepo()` (`import.ts`) reads `.sandboxrouting/environment.json` from a
  local path (reads confined to the repository by realpath) or a GitHub URL (the archive, only that
  directory extracted), and `sbr environment create --from repo:` saves it as a draft only, printing
  what it would allow. The dashboard's Import (History tab) pastes the file and saves a draft.
- Tests: `test/environments-switch-network.test.ts` (fake providers and real Docker),
  `test/environments-image.test.ts` (real Docker, a local image and a real local registry), `test/environments-drafts-builds.test.ts`,
  `back/test/hosted-builds.test.ts` (PGlite, fake adapters), `dashboard/test/environment-import.test.ts`.
- Registry push and deletion, closed after phase 6: `test/environments-image.test.ts` runs a real
  `registry:2` on a free loopback port, prepares with `imageBuilder.registry` set, checks the tag and
  manifest through the registry API, deletes the local tag, starts a docker box that pulls the image
  (setup already done), and retires it. Design choice for retirement: the sweep deletes the pushed
  manifest through the registry API (`deleteFromRegistry` in `image.ts`) when the registry allows
  deletion and no other tag shares the digest, and otherwise leaves it to the registry's own
  retention (a refusal isn't retried; an unreachable registry is, at the next sweep).
- Not yet: live network switching tested on docker only.

Scheduled checks, as built (closing section 12's last paragraph):

- Where results live: `LedgerData.environmentChecks`, keyed `<provider>/<facet>/<environment>`, one
  `CheckRecord` each (`checks.ts`): `checkedAt`, `result` pass/fail/skip, the failing rows (check,
  target, expect, detail cut to 300 characters; at most 10; never a value: the check reports only
  "present", "a different value" or "not a placeholder"), the environment's version and hash, and
  for `network` the enforcement and mode the box had. Facets: `start` (every run, also a box that
  wasn't made or was refused), `network` (blocked, bypass, iptables, none, setup), `reach` (allow)
  and `secrets` (placeholders). Not a mark: a mark is a refusal in force until its `until`; a check
  result has no end of its own (whether it counts depends on config `maxAgeDays` and the next run),
  so storing an `until` would store a verdict config could make stale. A record is replaced only by
  a newer one; records older than 180 days (or twice `maxAgeDays`) go at the next write. The hosted
  ledger keeps them in its JSON (no migration).
- The downgrade, derived on read (`networkCheckFailures` → `EnvironmentPlanContext.networkChecks`,
  filled in `routing/candidates.ts`, `planEnvironment` and `switchNetwork`): per enforcement
  (`provider`, `router`), the provider's latest pass-or-fail network record across environments; a
  fail within `environments.checks.maxAgeDays` (default 30) rules that enforcement out in
  `networkFacet`. A failed `provider` check also rules out a lock to the router's proxy (unless
  declared `egress-to-proxy`); a failed `router` check rules out the proxy paths (Docker's own proxy
  included). `limited`/`none` skip with "its last network check failed on <date>: <row>"; `open` and
  `advisory` are unaffected. `environments.plan` gives each provider's `lastCheck` (`checkedAt`,
  `environment`, `network`, `downgraded`); `sbr environment plan --explain` and `sbr route -E <name>
  --explain` show a CHECKED column. `reach` is recorded only. A failed `secrets` facet
  (`secretCheckFailure` → `EnvironmentPlanContext.secretChecks`, `SecretCapabilities.checkFailure`)
  makes the provider's gateway delivery `injected` until a later pass (native keeps its level; the
  config override still wins); a failed network check also makes `secretConfinement` brokered, on
  Docker's relay too. Routing and `router.secretPlan` read the same records (none for a check's box),
  so the level recorded on a box is the one routing judged; `test/secrets-sealed-proxy.test.ts`.
- The check's boxes (`BoxPurpose.check`, `router.createForCheck`): planned with recorded results left
  out (`PolicyInput.ignoreChecks`), so a downgraded provider can be checked again; labelled
  `sandboxrouting.purpose=check`; one live check box per provider, guarded in the reservation write
  (a second gets "a check is already running on <p>"); no lazy build; a 30-minute life unless the
  environment or request says otherwise; killed on every path. `check` records each provider's
  result as it finishes (`record: false`, CLI `--no-record`, doesn't).
- Scheduling: config `environments.checks.schedule: [{environment, providers?, everyHours}]`;
  `router.environments.runScheduledChecks({budgetMs, maxProviders, check?})`: due when the
  environment's newest record on the provider is older than `everyHours` (or there is none),
  re-checked on fresh data before each run; providers default to the plan with recorded results left
  out; most overdue first, one at a time; none starts past the budget or the cap (`deferred`); an
  unknown environment is an `errors` entry. `sbr serve` calls it every 10 minutes (budget 10 minutes)
  when a schedule is configured. A version change doesn't make a check due by itself.
- Hosted: `POST /internal/checks` (the sweep token): active accounts whose stored config has a
  schedule, `checksPerAccount` (default 2) each, none past `checkBudgetMs` (default 20 minutes);
  `{accounts, ran, passed, failed, deferred, errors}`. Cloud Scheduler job beside the sweep's
  (README, hosted router); the compose `sweep` profile calls it hourly. `checkHostedConfig` takes
  `environments.checks` but refuses `everyHours` < 6, providers outside the catalog and more than 10
  entries.
- Surfaces: SDK `environments.checks()`/`runScheduledChecks()`; CLI `sbr environment checks
  [--provider]`; REST `GET /v1/environments/checks[?provider=&environment=]` (not stable, also on the
  hosted router); the dashboard's Compatibility tab has a read-only **Last check** column from the
  plan back already serves (no new back route).
- Tests: `test/environments-checks.test.ts` (records, the downgrade and its expiry and upgrade, the
  facet per enforcement, the one-box guard, kills, scheduling due-ness and budget, REST, hosted
  config), `test/environments-checks-docker.test.ts` (a scheduled run on real Docker),
  `back/test/hosted-checks.test.ts` (PGlite, fake adapters: a leaky provider downgraded for that
  account only), `dashboard/test/environment-checks.test.ts`.
- Over a remote router: `sbr environment check/checks` with `SBR_ROUTER_URL` use
  `connectRouter().environments.check/checks` (REST `POST /v1/environments/{ref}/check`, not stable:
  `sbr serve` only with `environments.restWrites`, else 405; the hosted router for admin keys, and
  for router keys with `environments.mcp.mayCheck`, at most `HOSTED_MAX_CHECK_PROVIDERS` (3) of its
  catalog's providers per call, MCP's `check_environment` too, `src/hosted/checks.ts`). Records come
  back with `ignored` when older than `maxAgeDays`, so the CLI's output is the same either way.
  Tests: `test/environments-checks-remote.test.ts`, `back/test/hosted-checks.test.ts`.
- Not yet: live scheduled runs on the hosted catalog's providers.
