# Environments

An **environment** is a named, versioned description of the box a piece of work needs: what it starts
from, which variables and secrets it gets, what it may reach on the network, which repositories and
files are in it, and a setup script that runs before anyone uses it. A request names it
(`environment: "python-ci"`) instead of repeating twenty fields, and the router makes that box on
whichever provider it routes to, or says exactly why a provider can't.

> Status: the model, the merge rules, routing facets, setup on create and every surface (SDK, CLI,
> REST, MCP, the GitHub Action, jobs) are built (phase 1 of
> [environments-plan.md](environments-plan.md)). Network limits (`limited`, `none`, `deny`) are
> enforced by the provider's own egress control on the wave-1 adapters, and by an egress proxy on
> Docker (phase 2): see [Network](#network). A provider that can only lock a box's egress to one
> host has them enforced by the router's own forward proxy, in the broker (phase 3), when a
> self-hosted broker runs one; the hosted router's broker can't (Cloud Run), so there those
> providers are skipped. Preparation (phase 4) is built: see [Preparation](#preparation).

- [Four things called "environment"](#four-things-called-environment)
- [Quick start](#quick-start)
- [A definition](#a-definition)
- [Where definitions live](#where-definitions-live)
- [Merge rules](#merge-rules)
- [Routing](#routing)
- [Setup on create](#setup-on-create)
- [Variables on providers that take none at create](#variables-on-providers-that-take-none-at-create)
- [SDK](#sdk) · [CLI](#cli) · [REST](#rest) · [MCP](#mcp) · [GitHub Action](#github-action) · [Jobs](#jobs)
- [Who may change what](#who-may-change-what)
- [Troubleshooting: why a provider was skipped](#troubleshooting-why-a-provider-was-skipped)
- [Preparation](#preparation) · [Network](#network)

## Four things called "environment"

Environment *variables* are `env` (`--env K=V`). A *1Password Environment* is a set of variables in
1Password (`envFrom: [{onepassword: {environment}}]`, `--env-from`). Some providers have their own
*environments* (Railway, Chalk, OpenReward). An **environment** here is this page's thing: the field
is always `environment` (never `env`), the command `sbr environment`, the flag `--environment`
(`-E`). It can pull a 1Password Environment's variables through its own `envFrom`.

## Quick start

```bash
# environments/python-ci.json next to sandboxrouting.json, its setup script beside it
sbr environment create python-ci --image python:3.12-slim --setup-file setup.sh
sbr environment plan python-ci          # which providers can make it, and how
sbr run -E python-ci -- pytest -q       # a box made from it, set up before the command runs
```

```ts
const sbx = await router.create({ environment: "python-ci", cpu: 4 });
```

## A definition

```jsonc
{
  "name": "python-ci",
  "description": "Python 3.12 with the repo checked out and deps installed",
  "image": "python:3.12-slim",
  "template": { "e2b": "python-ci-base" },
  "cpu": 2, "memoryMiB": 4096, "timeoutSec": 3600, "maxTimeoutSec": 22500,
  "env": { "PYTHONUNBUFFERED": "1", "HF_TOKEN": "op://Sandbox/HuggingFace/read-token" },
  "secrets": { "GH_TOKEN": { "ref": "op://Sandbox/GitHub/token", "preset": "github" } },
  "repos": [{ "url": "https://github.com/acme/app", "ref": "main", "auth": { "secret": "GH_TOKEN" } }],
  "files": { ".config/app.toml": { "content": "debug = true\n", "mode": 384 } },
  "setup": {
    "script": "pip install -r requirements.txt",
    "ready": { "command": "python -c 'import app'" }
  },
  "minIsolation": "gvisor",
  "exclude": ["docker"],
  "locked": ["image"]
}
```

Every field but `name` is optional. The schema is strict: an unknown key is an error.

- **Name**: `[a-z0-9][a-z0-9-]{0,63}`.
- **Start**: `image` (OCI, `customImage` providers), `template` per provider id, `os`.
- **Size and life**: `cpu`, `memoryMiB`, `timeoutSec` (the default lifetime), `maxTimeoutSec` (a
  request may not ask for longer), `execTimeoutSec`.
- **Variables and secrets**: `env` (values may be `op://` references), `envFrom`, `secrets`
  (brokered, [brokered-secrets.md](brokered-secrets.md)), `minSecretProtection`. Definitions hold
  references only: a secret with a `value` is refused (an SDK caller's inline environment may give one).
- **Network**: `network: {mode, allow, presets, deny, minEnforcement, dns}`. `mode` is `open`
  (default), `limited` or `none`. A provider gets a policy only when it can enforce it exactly, and
  is skipped otherwise: see [Network](#network).
- **Repositories** (`repos`): `url` (https), `ref` (branch, tag or commit; default the default
  branch), `path` (under `$HOME`; default the repository's name), `via`, `depth`, `auth.secret`
  (the name of a binding in the environment's `secrets`).
  - `via: "archive"` (the default for GitHub): the router fetches the archive and pushes it, so the
    box needs no git and no network to GitHub, and with `auth` the token stays in the router: a
    binding named only by a repository's `auth` never reaches the box (no variable, no grant). The
    checkout has no `.git`.
  - `via: "git"` (the default for other hosts): `git clone` in the box. `auth` with `git` isn't
    supported yet.
- **Files** (`files`): box path (relative: under `$HOME`) → `{content, encoding?, mode?}`, or
  `{path, mode?}` in a definition on disk (read relative to the definition's file when it loads, so
  its content is part of the version).
- **Setup** (`setup`): `script` (run with `bash -euo pipefail`, else `sh -eu`), `asRoot` (default
  true: as root, through `sudo -n` when the default user isn't root, else as the default user and
  the record says so; through sudo, the box's variables, `HOME` included, go along as the user had
  them, whatever the sudo policy keeps), `cwd` (default the first repository, else `$HOME`), `timeoutSec` (default
  900), `ready: {command, timeoutSec, intervalSec}` (polled until it exits 0; default 120 s, every 2 s).
- **Where it may run**: `minIsolation`, `needs`, `providers`, `exclude`, `prefer`, `avoid`,
  `region`, `strategy`.
- `metadata` (labels every box gets), `locked` (fields a request may not change: `image`,
  `template`, `cpu`, `memoryMiB`, `env`, `providers`, `strategy`, `region`).

## Where definitions live

On your own machine, either place (the same name in both is an error, not a precedence rule):

- `environments.definitions` in the config file, for a few small ones:
  `{"environments": {"definitions": {"python-ci": { … }}}}`;
- one file per environment in an `environments/` directory next to the config file
  (`environments/python-ci.json`; `environments.dir` moves it). There, `setup.script` may be
  `{"file": "python-ci.setup.sh"}`, so the script is reviewable as a script. Files ending in
  `.draft.json` are ignored. Without a config file the directory is `$SBR_HOME/environments`.

Every saved change is a new, immutable **version**: the first 12 hex characters of the sha256 of the
definition's canonical JSON (scripts and files read in). A reference is `python-ci` (the current
version) or `python-ci@3f2c9a1e7b4d` (exactly that one). Each version a box or job used is copied to
`$SBR_HOME/environments/versions/<hash>.json`, so it stays resolvable after the file changes.

`environments.default` names an environment for requests that name none. It is unset by default; a
request's `environment: ""` opts out (an MCP client can't: see [MCP](#mcp)).

**The directory form.** `sbr environment create` and `edit`, REST writes and promotions write
`environments/<name>.json` with the setup script in `<name>.setup.sh` beside it, referenced as
`{"file": "<name>.setup.sh"}`, so a review in git reads the script as a script:

```text
sandboxrouting.json
environments/
  python-ci.json          {"image": "python:3.12-slim", "setup": {"script": {"file": "python-ci.setup.sh"}}}
  python-ci.setup.sh      pip install -r requirements.txt
  python-ci.draft.json    a proposal (MCP propose_environment_change), ignored until promoted
```

Every write is a compare-and-set against the version the change was made from: `create` refuses a
name that exists, `edit` refuses to save over a version someone else saved meanwhile (writes from
one process are serialised; two processes saving the same name at the same instant can still race,
and the last rename wins). A name defined in the config file is changed there, never by these
commands.

Config (`sandboxrouting.json`):

```jsonc
"environments": {
  "default": "python-ci",              // applied to requests with no environment; unset by default
  "dir": "./environments",             // default: next to the config file
  "definitions": { "small": { "cpu": 1 } },
  "mcp": { "mayUse": ["*"], "mayPropose": false },
  "restWrites": false,                 // let `sbr serve` take PUT/DELETE /v1/environments/{name}
  "allowOldVersions": false            // let REST and MCP callers name a version that isn't current
}
```

## Merge rules

The environment's fields are the defaults; the request's own fields merge over them. Security fields
only tighten. A request that breaks a rule is `invalid`, with the field named; an unknown environment
is `invalid` with `environment "x" not found`. Neither touches the ledger.

| Field | Rule |
| --- | --- |
| `image`, `template`, `cpu`, `memoryMiB`, `region`, `strategy`, `os` | The request wins (`template` per provider id), unless the field is `locked`: then a different value is invalid |
| `timeoutSec` | The request wins, at most `maxTimeoutSec`. With neither giving one, config `defaults.timeoutSec`, also at most `maxTimeoutSec`; `setTimeout`, `extend` and `resume` keep to it too |
| `execTimeoutSec` | The larger of the two |
| `env` | By key, the request wins, unless `env` is locked. A key the environment brokers in `secrets` may not be in the request's `env` |
| `envFrom` | The environment's first, then the request's |
| `secrets` | A union; a name in both is invalid (so is brokering a variable the environment sets in `env`) |
| `minSecretProtection`, `minIsolation` | The stronger of the two |
| `network` | The request may only narrow: its mode no wider (`open` → `limited` → `none`), every destination it allows covered by one the environment allows, its presets the environment's (the router's preset table, config presets included), `minEnforcement` no weaker, `dns` never on where the environment turns it off. What the request leaves out it inherits: the environment's `allow`/`presets` (both `limited`), `minEnforcement` and `dns`. The environment's `deny` list stays |
| `providers` | The intersection, in the environment's order; empty is invalid with both lists |
| `exclude`, `avoid`, `needs` | A union |
| `prefer` | The request's first, then the environment's |
| `metadata` | Merged, the request wins; the router adds `sandboxrouting.environment = name@version` (always reported to the dashboard, without `report.metadataKeys` listing it) |
| `repos`, `files`, `setup` | The environment's only: a request carrying them is invalid |

Destinations: `example.com` (that host, ports 443 and 80), `*.example.com` (any subdomain at any
depth, not the apex), `example.com:8443`, `203.0.113.7`, `203.0.113.0/24`, `[2001:db8::1]`,
`2001:db8::/32`. No `*` alone, no schemes, no paths.

## Routing

For each provider the router works out, per facet, whether and how it can honour the merged request,
and skips it with a reason in `sbr route`'s voice when it can't:

```text
skip  exedev   environment python-ci: setup may run 900s, over exedev's 30s per command, and it can't keep a detached process
skip  render   environment locked-down: network "limited": render takes only host names, not IPv4 addresses like 203.0.113.7
```

`router.environments.plan(name)` gives every provider's facets (`start`, `network`, `setup`,
`repos`, `env`) and the ranked plan.

## Setup on create

After the provider made the box and before `create` returns, the router brings it up: repositories,
then files, then the setup script, then the readiness check. The script runs detached (`setsid`, its
output in `/tmp/sbr-env/<id>/setup.log`, its exit code in `setup.exit`) and is polled with short
commands, so a ten-minute script works on a provider that cuts commands off at 30 seconds; a provider
whose detached processes die (`detached: false`) runs it in the foreground, and is skipped when the
script may outlast one command.

The box's record keeps `environment` (name, version, how it started, its network, and the bring-up's
state, times and the log's last 4 KiB, masked like command output). The REST sandbox object has
`environment: "name@version"`.

A failure never hands over a half-set-up box:

- **The environment's** (the script exited non-zero, `ready` never passed, a repository couldn't be
  fetched or cloned): the box is killed and recorded as failed, and the create fails `invalid` with
  the log's tail. No failover, no mark and no health sample: the next provider would most likely fail
  the same way, at your cost.
- **The provider's** (an exec failed, the box went away): the box is killed, the provider gets a
  health sample, and the create fails over to the next candidate.

A box whose bring-up never finished (the process doing it exited) is ended by the sweep after its
time limit plus five minutes. The time limit is five minutes, plus ten per repository, plus setup's
and `ready`'s own limits.

The bring-up never eats the box's lifetime: the box is made with the lifetime the request asked for
plus the bring-up's time limit (within the provider's maximum), and given the asked-for lifetime
again, from then, once it is brought up. A provider that can't change a live box's timeout keeps
the longer one. A box whose lifetime still ran out during bring-up fails as the environment's
(`invalid`, "give it a longer timeoutSec"), not the provider's.

A provider that sets its policy after create (Sprites), or a lock to the router's proxy set after
create: the box stays `creating` in the ledger until the policy is set and read back, so nobody can
connect to it, reuse it under an idempotency key, or list it as running before then. A crash in
between leaves a `creating` record with the provider's id: the sweep marks it lost after ten minutes
and deletes the box.

## Variables on providers that take none at create

Ten providers' create calls have nowhere to put variables (agentbay, boxcompute, dedalus, exedev,
freestyle, morph, quave, saas-sandbox, together, vers; `info.envAtCreate: false`). For them the
router adds the create's variables (`env`, `envFrom`, an environment's variables, brokered
placeholders) to **every command** it runs in the box, the command's own `env` winning, so a command
sees what it would see on any other provider; the plan's `env` facet says `per-exec`.

- The values a reference resolved to stay in the memory of the process that made the box. The
  box's record keeps the variables as the request gave them: plain values and `op://` references,
  never a value read from one. A process that connects to the box later (another `sbr exec`, `sbr
  serve`) reads the references again, against the same allow list. An ended record drops them. So
  put a secret in `env` as a reference (or in `secrets`), not as a plain value.
- The variables that carry a broker grant (brokered secrets' base URLs, the router's proxy URL with
  its password) never go in the record as they are: it keeps them with the token written as
  `{grant}`, and a process that connects later reads the token from the broker (the grant is made
  readable for these boxes) and fills it in. If it can't (the grant revoked or expired, the broker
  down), commands still run without them, and `connect` says why in `Sandbox.warnings`
  (docs/brokered-secrets.md, "Reconnecting").
- Only commands the router runs see them. A process started in the box keeps the variables it was
  started with; a shell opened at the provider's console has none.

Why not a file in the box, as some adapters do for providers without create-time variables
(`/tmp/.sbr-env`, `~/.zprofile`)? It would put resolved secret values on the box's disk (and in any
snapshot of it), needs a shell that reads it, and isn't there for a command that doesn't source it.
Per command, values only travel the way a command's own `env` does.

## SDK

```ts
const router = await createRouter();
await router.environments.list();            // [{ name, version, hash, description }]
await router.environments.get("python-ci");  // { name, version, hash, spec }
await router.environments.plan("python-ci"); // per provider: facets, skip reason; the ranked plan

const sbx = await router.create({ environment: "python-ci", cpu: 4 });
sbx.environment; // { name, version, hash, start, network, bringUp }

// One-off, without a file (the SDK only; REST and MCP take names):
await router.create({ environment: { name: "adhoc", setup: { script: "apt-get install -y jq" } } });

// Jobs pin the version at submit: every box the job moves to is made from the same one.
await router.jobs.submit({ sandbox: { environment: "python-ci" }, steps: [{ run: "pytest -q" }] });

// Writes (compare-and-set: the version the change was made from, null for a new one).
const v = await router.environments.save("web", { image: "node:22" }, { baseVersion: null });
await router.environments.save("web", { image: "node:24" }, { baseVersion: v.version });
await router.environments.delete("web");
await router.environments.promote("web");   // a draft a person reviewed (see MCP)

// Checks (Network, "Checking it"): run, recorded; the latest per provider; the scheduled ones that are due.
await router.environments.check("python-ci", { providers: ["e2b"] });
await router.environments.checks({ provider: "e2b" });
await router.environments.runScheduledChecks({ budgetMs: 10 * 60_000, maxProviders: 5 });
```

`connectRouter()` (a router behind REST) has the same `environments.list/get/plan/save/delete`,
`check/checks` (Checking it) and `create({ environment: "name" })`; it takes names only.

## CLI

```text
sbr environment list                     # alias: sbr environments
sbr environment show <name>[@version] [--json]
sbr environment create <name> [--from <file>] [--image <ref>] [--allow <host>]... [--preset <name>]... [--setup-file <f.sh>]
sbr environment create <name> --from repo:<path or https://github.com/owner/repo[#ref]>   # a draft only
sbr environment edit <name>              # $EDITOR on environments/<name>.json; checked, compare-and-set
sbr environment diff <name>@<a> <name>@<b>
sbr environment plan <name> [--explain] [spec flags]
sbr environment delete <name>
sbr environment promote <name>           # a draft becomes the definition (locally or over REST)
sbr environment switch-network <sandbox> <env>   # a running box takes another environment's network
sbr environment check <name> [--provider <id>]... [--json] [--no-record]   # a box per provider, probed from inside (Network)
sbr environment checks [--provider <id>] [--json]   # the latest recorded check per provider and facet
sbr create --environment python-ci [spec flags]
sbr run -E python-ci -- pytest -q
sbr route --environment python-ci        # skip reasons include each provider's environment facets
sbr route -E python-ci --explain         # every facet of every provider, and its last check
```

- `create --from file` starts from a definition file (paths in it read relative to it); `--image`,
  `--allow`, `--preset` (each makes the network `limited` to what is listed) and `--setup-file` go
  over it. It prints the new `name@version`, and on stderr what the environment allows.
- `edit` saves only a valid definition that nobody changed since you opened it, and prints what the
  new version allows that the old one didn't (a host, a preset, a secret, a variable read from
  1Password, a weaker isolation floor, …). A broken edit is kept in a temp file, named in the error.
- `diff` lists every field that changed, then what the second version allows that the first didn't.
- `plan --explain` (and `route -E <name> --explain`) is the compatibility matrix: every provider,
  every facet (start, network, setup, repositories, variables), the date and network result of its
  last recorded check (`never`, `2026-12-01 network pass`, `… (downgraded)`), and its place in the
  order or why it is skipped.
- `promote` shows the draft's diff against the current version and what it widens, then promotes
  exactly that draft: if someone replaced the draft meanwhile, it refuses (409 over REST) and says so.

With `SBR_ROUTER_URL` set, every one of these but `create --from repo:` goes to that router
over REST, and `create`/`run -E`/`check` make boxes there (`check` only where the router allows it: `sbr serve`
with `environments.restWrites`; the hosted router with an admin key, or a router key when the account sets
`environments.mcp.mayCheck`, at most 3 providers per call). Writes (`create`, `edit`, `delete`, `promote`) need
a router that takes them: `sbr serve` with `environments.restWrites`, or the hosted router with an
admin key (`SBR_TOKEN`), where they are saved as the dashboard saves them (versions are numbers there,
`web@3`, and every change is in the environment's History). A router key only uses environments.
On the hosted router, `prepare` (admin keys) queues builds and its sweep runs them; `--wait` is
refused there, so follow `sbr environment builds`.

### Importing a definition from a repository

A repository can carry the environment its work needs in `.sandboxrouting/environment.json` (paths
in it, such as a setup script's `file`, are read relative to `.sandboxrouting/` and may not leave
the repository, symlinks included). `sbr environment create <name> --from repo:<path>` reads it from
a local checkout; `--from repo:https://github.com/<owner>/<repo>[#<ref>]` fetches only that
directory from GitHub's archive of the repository (with `GITHUB_TOKEN` when set; no other host).
It is saved **only as a draft**, never as the definition, and the command prints what it would
allow (hosts, presets, secrets, the setup script) and the `promote` to run once a person has read
it. A repository is somebody else's text: importing it can't widen anything by itself. It can't be
combined with `--image`, `--allow`, `--preset` or `--setup-file`. The dashboard's environment page
has the same as **Import** on its History tab: paste the file, review the diff, save as a draft.

## REST

Not part of the stable contract ([rest.md](rest.md)); listed at the top of `src/server/http.ts`.

| Call | Answer |
| --- | --- |
| `GET /v1/environments` | 200 `[{name, version, hash, description?}]` |
| `GET /v1/environments/{name}[?version=]` | 200 `{name, version, hash, spec}`; `{name}` may be `name@version`; 404 `{error}` when there is none |
| `POST /v1/environments/{name}/plan` `{spec?}` | 200 `{name, version, hash, providers: [{provider, plan, skipped?, lastCheck?}], route}`; `spec` merges over the environment as a create would; `lastCheck` is the provider's latest recorded check (Checking it) |
| `GET /v1/environments/checks[?provider=&environment=]` | 200 `[record]`: the latest recorded check per provider and facet, newest first (Checking it). It shadows `GET` of an environment named `checks` |
| `PUT /v1/environments/{name}` `{spec, baseVersion}` | 201 the new version. `baseVersion` is the version the change was made from (`null` or absent: a new one); 409 `{error, kind: "conflict", current}` when it isn't current any more |
| `DELETE /v1/environments/{name}[?baseVersion=]` | 200 `{name, deleted: true}`; 404 when there is none; 409 when stale |
| `GET /v1/environments/{name}/draft` | 200 the draft `{name, version, hash, spec}`; 404 when there is none |
| `POST /v1/environments/{name}/promote` `{draft?}` | 200 the new current version, with `was` (the version it replaced, or `null`) and `widens`; with `draft` (the hash a person reviewed), 409 `{current}` when the draft is another one by now; 404 without a draft |
| `GET /v1/environments/{name}/builds` | 200 `[build]`: its prepared builds on each provider, statuses worked out now (Preparation) |
| `POST /v1/environments/{name}/prepare` `{providers?, wait?}` | 200 `{name, version, builds, skipped}` |
| `POST /v1/environments/{ref}/check` `{providers?, record?}` | 200 the check's report `{name, version, hash, providers: [{provider, status, reason?, sandbox?, network?, rows, passed, failed, skipped}], passed, failed}`, as the SDK's `environments.check` returns it (Checking it); `record: false` records nothing |
| `POST /v1/sandboxes/{id}/network` `{environment}` or `{network}` | 200 `{id, provider, network}`: the running box's network now (Switching a box's network) |

`PUT`, `DELETE`, `promote` and `check` answer 405 `{error, kind: "unsupported"}` (with `Allow: GET` on the
first two) unless config `environments.restWrites` is true: on `sbr serve`, definitions are files by
default, and a check makes boxes and writes results routing reads. Without it, a network switch over REST may only narrow; with it, a REST caller is a person
and may widen (send `widen: false` to refuse widening anyway). A written `spec`
is the stored form: scripts and file contents inline, secrets as references; a file path or a
secret's value is 400. `POST /v1/sandboxes`, `POST /v1/route`, `POST /v1/jobs` (`sandbox`) and
`POST /v1/sandboxes/{id}/move` (`spec`) take `environment` as a name string; an object is 400.

**Versions.** Over REST and MCP a new box, a job, a move and a network switch use an environment's
current version only: `name@version` naming any other is 400 (`invalid`), so a caller can't pick
an older, wider version back up after a person narrowed it. Config `environments.allowOldVersions`
(default false) lets them. The SDK and the CLI, run by whoever owns the config, may always. What
the router pins itself is unaffected: a job's later steps, and a move without a `spec`, keep the
version their box was made from.

## MCP

- `list_environments`: the environments this client may use, each with what is set up in a box made
  from it and what its network allows.
- `get_environment {name}`: the definition (plain variables shown; secrets as references).
- `plan_environment {name, spec?}`: the order the router would try providers in, and each
  provider's facets or skip reason.
- `create_sandbox` and `run_job` (its `sandbox`) take `environment`. Their descriptions tell the
  model the box is set up already and to stay within its network; a request the merge refuses says
  that only a person can widen the environment.
- `environments.mcp.mayUse` (globs, default `["*"]`) limits which environments a client may name or
  see; others are refused with the list. A client can't opt out of `environments.default` with
  `environment: ""`.
- `propose_environment_change {name, spec}`, only with `environments.mcp.mayPropose: true`: saves
  `environments/<name>.draft.json`, which no box can use, and answers with what it would widen. A
  person reviews it (`sbr environment show`, `diff`) and runs `sbr environment promote <name>`.
- `prepare_environment {name, providers?, wait?}`: queues a prepared build per provider (or finds one
  ready) and says which providers it couldn't use and why; `wait` runs them before answering, except
  on the hosted router, where its sweep runs builds. `environment_builds {name}`: each build's status.
  Both within `mayUse`.
- `switch_sandbox_network {id, environment | network}`: narrows a running box's network to another
  environment's (or to a policy). A client may only narrow; widening is for a person.
- `check_environment {name, providers?}`, only with `environments.mcp.mayCheck: true` (default false,
  because it creates a box on each provider and bills for them): `router.environments.check`.

## GitHub Action

```yaml
- uses: sandboxrouting/action@v1
  with:
    environment: python-ci        # on the router the action talks to
    run: pytest -q
```

The other inputs (`image`, `cpu`, `providers`, …) merge over the environment's defaults by the rules
above. The action checks the name's shape before anything is created; the router checks the rest.
The environment lives on the router the action talks to: on the hosted router (the default
`router-url`), the ones saved on the dashboard's Environments page that the key's `environments`
list allows; on a self-hosted `sbr serve`, its definition files.

## Jobs

`sandbox.environment` in a `JobSpec` (SDK, `sbr job --environment`/`-E`, `POST /v1/jobs`,
`run_job`) is pinned at submit to the exact version it names then (`name@<hash>`), so every box the
job moves to is made from the same definition even if someone edits it meanwhile. The job's own
`setup` runs after the environment's bring-up, on every box.

## Who may change what

| Action | Who |
| --- | --- |
| Use an environment in a create | anyone who can call the router; MCP clients only within `environments.mcp.mayUse` |
| Read definitions and plans | the same |
| Create, edit, delete, promote | whoever edits the files (git review is the approval); over REST only with `environments.restWrites`; on the hosted router, admin keys and signed-in members (the dashboard, back's API, or the CLI with an admin key) |
| Propose a draft | an MCP client, only with `environments.mcp.mayPropose` |

- **A request can only tighten.** Isolation, secret protection and network merge to the stronger of
  the two; there is no flag to widen from a request. Widening is an edit to the definition.
- **Widening is visible.** `edit`, `promote`, `diff`, `create` and `propose_environment_change`
  print what the new version allows that the old one didn't, and the dashboard's save dialog and
  History show the same list: one implementation (`widenings`, src/core/environments/widen.ts)
  covering the network (mode, hosts, presets, DNS, refused hosts dropped, weaker enforcement in any
  mode), the network setup runs with (added, widened or removed), secrets and secret references,
  1Password Environments, new repositories and files, a new or changed setup script or ready check,
  setup as root, lower isolation and secret-protection floors, providers added or the list
  removed, exclusions dropped, a longer or removed `maxTimeoutSec`, and fields no longer `locked`.
- **An agent can't widen its own box.** It can propose a draft (if allowed); only a person promotes it.
- **Definitions hold references only.** A secret's value in a stored definition is refused, and so is
  a file path in a definition sent over REST or MCP (it would read a file on the router's machine).
- **Setup runs inside the box**, as root where the provider allows, with the box's own isolation;
  never on the router's machine. Nothing from a repository the box checks out is ever run as setup
  by itself.

## Troubleshooting: why a provider was skipped

`sbr route --environment <name>`, `sbr environment plan <name> --explain`, `POST /v1/route` and a
failed create's attempts say why, prefixed `environment <name>: `.

| Reason | What to do |
| --- | --- |
| `cannot run an arbitrary image (give a template for it instead)` | The provider has no `customImage`: add `template: {"<provider>": "<its template>"}`, or exclude it |
| `network "limited": <p> takes only …` / `… the router's proxy needs a broker with a forward proxy …` (also `"none"`, or a `deny` list) | The provider's egress control can't express the policy exactly, and the router's forward proxy isn't configured (`secrets.broker.url` and `secrets.broker.proxyUrl`; never on the hosted router): see [Network](#network), "Exact or skip" and "The router's forward proxy"; widen nothing, pick a provider that can, or check one with `sbr environment check` |
| `… can't lock its egress to the router's proxy at <host>:<port> (…)` | The proxy is configured, but this provider can't allow only the proxy: give the proxy a static address (`secrets.broker.proxyAddresses`) or a port the provider matches |
| `setup may run 900s, over <p>'s 30s per command, and it can't keep a detached process` | Lower `setup.timeoutSec` under the provider's limit, or exclude it |
| `repository <url>: the router fetches archives from GitHub only; use via "git"` | Set `via: "git"` for other hosts |
| `repository <url>: a clone with auth needs the token in the box, which isn't supported yet` | Use `via: "archive"` (GitHub) for a private repository |
| `repository <url> is cloned in the box, which network "none" can't reach` | Use `via: "archive"`, or allow the git host |
| `environment "x" not found` (400, no provider tried) | The name or version doesn't exist here: `sbr environment list`; an old version needs its copy in `$SBR_HOME/environments/versions` |
| `environment x: <field> is locked to …` / `… over maxTimeoutSec` / `network …` (400) | The request asked for more than the environment allows; a person edits the definition |
| `environment x: <setup error> … (on <p>, sandbox <id>, now killed)` followed by the log's tail (400) | The setup script or readiness check failed; fix the script (no failover: the next provider would fail the same way) |
| `<id> is still being set up` | The box is in bring-up; wait for the create to return |
| `network "limited": its last network check failed on <date>: <row>` (also `"none"`) | A recorded `sbr environment check` found this provider's enforcement leaking (Checking it). Fix or report it, then run `sbr environment check <name> --provider <id>`: a pass clears it. A result older than `environments.checks.maxAgeDays` (default 30) stops counting on its own |

## Preparation

A setup that takes minutes runs once per provider instead of on every box: the router builds the
environment there, keeps the result (a **prepared artifact**: a snapshot or template on the
provider), and later boxes on that provider start from it with setup already done.

**The cache key.** A build is `<env>@<hash>/<provider>`, the hash the first 12 hex of a sha256
over what goes into the artifact and nothing else: what it starts from (image, the provider's
template, OS), the setup (script, `asRoot`, `cwd`, and the network setup ran with), the files,
the repositories pinned at a full commit id (baked in), the provider, and the adapter's
`prepareVersion`. Variables and secrets are not in it: they never go into an artifact. A repository
at a branch or tag is not baked: every box started from the artifact fetches it fresh. The
artifact is named `sbr-<env>-<hash12>-<ledger id>`, the name shortened to fit a provider's limits,
never the hash or the id. The ledger id (8 hex, `LedgerData.id`) is made in the write that queues
the ledger's first build, so two routers with different ledgers on one provider account (a laptop
and CI, `sbr serve` and the hosted router) make different artifacts and never delete each other's.
A lazy create queues a build only when the request leaves what the artifact holds as the
environment's version says (a request with its own `image` or `template` queues none).

**The lifecycle** (one transition function, `environments/builds.ts`), kept in the ledger
(`environmentBuilds`):

```text
queued ──claim (lease)──▶ building ──▶ ready ──▶ retired ──▶ gone
   ▲                         │
   └──── lease lapsed ───────┤ failed (backoff 1 min × 4ⁿ, at most 1 h; maxBuildAttempts, default 3)
```

`stale` is never stored: a `ready` build reads as stale once the provider's own expiry has passed
or the adapter's `prepareVersion` moved on, and is rebuilt like a missing one.

**Building.** A box-then-snapshot build makes a box on the provider (labelled
`sandboxrouting.purpose=prepare`, metered and recorded like any box, routed free-first as always:
never on paid usage unless `allowPaid`), brings it up as on create, and takes the artifact
(`snapshotForReuse`). A provider with a declarative builder only (`buildPrepared`) gets the recipe
instead: base, a Dockerfile, the files and the script, no variables. A build box gets the
environment's variables and secrets on each command, never at create, so a provider that snapshots
its create-time environment can't bake them.

**The secret check.** The build box carries a random marker the same way the secrets go. The
artifact's first boot (a check box) searches for it, and for every value the build box got from a
reference (`op://`, `envFrom`, a secret binding's value), as written and base64-encoded, values of
at least 8 characters: every process's environment (`/proc/*/environ`), `/etc`, `$HOME`, `/root`
and the setup log (`/tmp/sbr-env`). The values reach the check box in two halves, never whole, and
a hit names the variable, never its value. A hit means setup wrote a secret to disk: the artifact is
deleted and the build fails for good, marked not cacheable ("setup writes a secret to disk; use
brokered secrets for what setup needs"). Boxes keep running setup on create. A plain value written
in the definition's `env` isn't searched for: it is in the definition already, and may be in the
artifact.

**Using.** A create on a provider with a usable build starts from it (`prepared.ref`), skips the
setup and its readiness wait for setup, fetches moving repositories fresh, writes the files and
runs `ready`. The box's record says `environment.start: "prepared"`. A build box runs with the
environment's setup network; a box from an artifact always gets the runtime network policy
explicitly at create (or right after it, confirmed, where the provider sets it then), never the one
the artifact was built with: Render's snapshots would hand down the build box's, Upstash's restore
none, and an Upstash ephemeral box's can't be changed once it runs. Docker's committed image keeps
none of the build box's proxy variables.

A ready build whose artifact the provider no longer has (a create from it fails not found) is
dropped in the same write as the failed create, and the create tries that provider once more, from
setup; one the provider refuses (invalid) is retired the same way and deleted by the sweep. Neither
counts against the provider's health.

**When builds happen.** `environments.prepare` in config: `lazy` (a create on a provider without a
build queues one) or `explicit` (only `sbr environment prepare`). Unset, `sbr serve` is lazy and
the one-shot CLI and the SDK are explicit. Queued builds run in `router.environments.runBuilds()`,
which `sbr serve` calls every 30 seconds and `sweep({ remote: true })` calls at its end; a one-shot
command never leaves work running behind it (`--wait` runs the builds before it returns).

**The sweep** retires superseded builds `retireAfterSec` (default a day) after their last use,
expired ones at once, and the least recently used ready ones past `maxPreparedPerProvider`
(default 20); deletes retired artifacts (`deletePrepared`); puts builds whose lease lapsed back in
the queue, deleting the half-made artifact; and deletes orphans: artifacts named
`sbr-<env>-<hash12>-<this ledger's id>` for an environment this router knows that no build record
holds (a crash between the snapshot and its ledger write). Other names are never touched: another
ledger's, and names from before ledgers had ids (`sbr-<env>-<hash12>`; delete those by hand).

**Routing.** Within its lane, a provider holding a usable build ranks first (after `avoided` and
`priority`, like `prefer`), and `fastest` and `balanced` add the measured setup time to a provider
without one (0 with one); see docs/routing.md. Free-first stays free-first: a build never pulls a
box onto paid usage.

| Provider | Artifact | Listed by name (orphan check) | Tested against |
|---|---|---|---|
| docker | `docker commit` image `<name>:prepared`, labelled `sandboxrouting.prepared` | yes | real Docker |
| e2b | snapshot template (`POST /sandboxes/{id}/snapshots`) | yes | wire mock |
| daytona | snapshot by name (`POST /sandbox/{id}/snapshot`), waited until `active` | yes | wire mock |
| morph | instance snapshot, the name in metadata | yes | wire mock |
| freestyle | VM snapshot, the name as slug | yes | wire mock |
| together | the snapshot a sandbox takes as it terminates, aliased and tagged; delete retires it | yes | wire mock |
| blaxel | workspace snapshot, polled until `ready`; boxes fork from it | yes | wire mock |
| koyeb | filesystem instance snapshot, polled until available | yes | wire mock |
| render | filesystem snapshot kept until deleted; ref `<group>/<id>` | yes | wire mock |
| vercel | session snapshot (stops the box), expires after 14 days | no: expiry cleans up | wire mock |
| modal | `snapshotFilesystem()` Image, 30-day lifetime | no: expiry cleans up | SDK mock |
| tensorlake | filesystem snapshot | no | wire mock (paths from the SDK's native module) |
| upstash | box snapshot (the SDK says ephemeral boxes may refuse) | no | wire mock |

```ts
await router.environments.prepare("python-ci", { providers: ["e2b"], wait: true }); // { builds, skipped }
await router.environments.builds("python-ci"); // each build: status, usable, why, attempts, buildMs, ref
await router.environments.runBuilds();          // run queued builds now (sbr serve does this)
```

```text
sbr environment prepare python-ci --provider e2b --wait
sbr environment builds python-ci
GET  /v1/environments/python-ci/builds
POST /v1/environments/python-ci/prepare   {"providers": ["e2b"], "wait": true}   (not stable yet)
```

### Images: one build for the providers that can't prepare

Most providers that run an arbitrary image (`customImage`) have no prepared builds of their own.
With config `environments.imageBuilder`, the router builds the environment into an OCI image once and
those providers start from it:

```json
{ "environments": { "imageBuilder": { "via": "docker", "registry": "ghcr.io/acme" } } }
```

- **One lifecycle, one home.** The image is a build like any other, for a build target named
  `oci-image` instead of a provider: the same record in `environmentBuilds` keyed
  `<env>@<hash>/oci-image`, the same queue, leases, backoff, `prepare`, `builds`, sweep and
  retirement. There is no second store of "which image is current": the build record is it.
- **Building.** `docker build` on the router's machine, in a temporary directory: a generated
  Dockerfile (`FROM <image>`, the files, the setup script, `cwd`) and nothing else, run with the
  environment's setup network (`none` builds offline; a `limited` setup network is refused, because
  `docker build` can't enforce one, and so is a `deny` list). The tag is
  `<registry>/sbr-<env>:<hash12>` (no registry: `sbr-<env>:<hash12>` in the local Docker), labelled
  `sandboxrouting.image`. It is pushed only when `registry` is set.
- **Never baked:** variables and secrets (as for every build) and **repositories**: an environment
  with repositories gets no image, because an image pushed to a registry is readable by whoever can
  pull it. Its boxes fetch them on create, as before.
- **Using.** A create on a provider with no usable build of its own, that takes `customImage`,
  starts from the image (`image: <tag>`) and skips setup. Without a registry only the `docker`
  provider can reach a local tag; with one, a provider needs to be able to pull it (a public
  registry, or the provider's own pull credentials). The box's record says
  `environment.start: "image"` and `environment.build: "<env>@<hash>/oci-image"`.
- **Lazy, explicit, and the sweep** behave as for provider builds. `prepare` includes the
  `oci-image` target when some provider routing would use can start from it, and says why not
  otherwise ("the image tier is off", "an image never bakes repositories", …). The sweep deletes
  retired images (`docker rmi`) and orphaned local ones it labelled.
- **Deleting what was pushed.** A retired image is also deleted from the registry where the
  registry lets it, through the registry API (Docker Registry HTTP API v2): the tag's manifest is
  looked up and deleted by digest, with Docker's saved login for that registry (an inline `auth`
  in `~/.docker/config.json`; credential helpers aren't read) when it asks for one. A registry can
  only delete a manifest, which drops every tag on it, so a manifest another tag shares is kept.
  A registry that refuses (deletion is off by default in `registry:2`, set
  `REGISTRY_STORAGE_DELETE_ENABLED=true`; Docker Hub and GHCR don't delete through this API) keeps
  the image until its own retention policy removes it, and the build record goes anyway; one that
  can't be reached is tried again at the next sweep. Orphans are only looked for on this machine,
  never listed from the registry.
- Not on the hosted router: it would build with Docker on the router's own machine (hosted config
  refuses `imageBuilder`).

### On the hosted router

Builds there are the same records, kept in the `environment_builds` table (one row per build,
written in the same transaction as the rest of the account's ledger, under its lock) instead of the
ledger's JSON. `environments.prepare` is `lazy` by default there: a create from an environment with
setup runs it on create and queues a build. The hosted sweep (`POST /internal/sweep`) runs queued
builds after reconciling each account's boxes, at most `buildsPerAccount` (default 2) per account
per run, and starts none once the run is `buildBudgetMs` (default 15 minutes) old; a build that
started runs to its end, or its lease lapses and the next run queues it again. Its answer counts
them: `builds: {ran, ready, failed, deferred}`. The sweep also retires and deletes as above.

The dashboard's environment page has a **Builds** tab (each build's provider, version, status and
why, size, age, build time and last error) with **Prepare now** (admins), backed by back's
`GET /v1/environments/:name/builds` and `POST /v1/environments/:name/prepare` (admin; 202, queued for
the sweep). MCP's `prepare_environment` there queues and never waits.

## Network

`network` says what a box may reach: `{mode, allow, presets, deny, minEnforcement, dns}`.

- `open` (the default): anything. With a `deny` list, everything but those destinations.
- `limited`: only `allow` and the hosts of its `presets`, minus `deny`. `limited` with nothing
  allowed is `none`. `dns` (default true) says whether the box may resolve names itself.
- `none`: nothing at all, DNS included.

The cloud metadata endpoints (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`,
`fd00:ec2::254`, `metadata.google.internal`) are denied by every policy the router enforces
(`limited`, `none`, and `open` with a `deny` list), whatever the policy says. `open` with no
`deny` list hands the provider nothing: the box reaches what the provider's own network gives it,
metadata endpoints included where the provider leaves them reachable (a Docker box is on the
default bridge, so on a cloud VM it can reach the VM's metadata endpoint). Give `open` a `deny`
list (any entry, the metadata addresses themselves for instance) to have them denied too: on
Docker that puts the box behind its egress proxy.

**Presets** expand into `allow` when the environment and the request merge, so a request narrows by
hosts, not by preset names: `presets: ["pypi"]` covers a request that allows `pypi.org`. Built in:
`package-managers` (npm, PyPI, crates.io, Go, Maven, RubyGems, NuGet, Packagist, pub, Hex, Hackage,
CPAN, conda and the Debian and Ubuntu mirrors, not GitHub), one per registry (`npm`, `pypi`,
`crates`, `go`, `maven`, `rubygems`, `nuget`, `packagist`, `pub`, `hex`, `hackage`, `cpan`, `conda`,
`apt`), `github`, `containers` (Docker Hub, GHCR, Quay, gcr, ECR Public, mcr) and `llm-apis` (the
brokered-secrets presets' hosts plus OpenRouter, Mistral, Together, DeepSeek and Hugging Face). Each
names its source and when it was checked. Config `environments.networkPresets` adds your own or
replaces one: `{"environments": {"networkPresets": {"internal": {"hosts": ["pkgs.corp.example"]}}}}`.
An unknown preset is `invalid`.

### Exact or skip

A provider gets a policy only when its own control can express it exactly: never wider (a security
failure), and not narrower either (a box that breaks for no visible reason). Otherwise routing skips
it, and `sbr route` and `router.environments.plan()` say why:

```text
skip  render       environment ci: network "limited": render takes only host names, not IPv4 addresses like 203.0.113.7
skip  vercel       environment ci: network "limited": vercel's *. wildcards aren't documented to exclude the apex or to match every depth (*.pythonhosted.org); the router's proxy needs a broker with a forward proxy (secrets.broker.url and secrets.broker.proxyUrl)
skip  e2b          environment ci: network "limited": e2b can't refuse 10.1.2.3 inside the allowed 10.1.0.0/16 (an allow entry wins over a deny entry there)
skip  digitalocean environment ci: network "limited": the setup network is wider ("files.pythonhosted.org" isn't allowed by the environment), and digitalocean can't change egress after setup
```

The kinds of mismatch, each with its own reason: names vs addresses, a port on a provider that
matches names on 443 only, wildcard depth and apex, entry limits, on/off-only controls, DNS (blocked
under an allowlist, or kept open when the policy turns it off), a deny inside an allowed range,
private ranges a provider always blocks, rules enforced inside the box (where root undoes them), and
policies set per template or account. A destination without a port is matched as the provider
matches it (some allow a name on 443 only); one with a port needs a provider that takes ports.

### How it's enforced

Each box records how its policy is enforced (`environment.network.enforcement`):

- `provider`: the provider's own egress control, set at create (or right after it, see below).
- `router`: the router's own enforcement: Docker's egress proxy, or the router's forward proxy (below)
  for a provider that can lock a box's egress to one host but can't express the policy itself.
- `advisory`: proxy variables only, which a program can ignore. Only with `minEnforcement: "advisory"`,
  and only with the router's forward proxy configured.
- `none`: `open` with no deny list.

`minEnforcement` (default `router`) is the weakest a box may get; `provider` rules out Docker.

**Applied before anything runs.** A provider that sets its policy by a call after create (Sprites)
gets it right after the box exists, and the router reads it back before it writes a file, clones a
repository or runs setup; if that fails, the box is discarded and the create fails over.

**Setup network.** `setup.network` is the network for the setup script (installs) when it differs
from the runtime one: wider (installs reach registries the box may not), or narrower (an `open`
box whose installs may reach only the registries). On a provider that can replace a running box's
policy and confirm it (`liveUpdate`), the box starts with the setup network and is switched to the
runtime one, confirmed, after setup and the ready check: nobody gets the box with the setup
network. Behind the router's proxy the grant's policy is replaced the same way. Elsewhere setup
would run under the runtime network, so the provider is skipped, with the reason, whenever the
two differ either way: a setup network is never quietly ignored. (On Docker, an `open` box with a
narrower setup network stays behind its egress proxy after setup, with an open policy.)

**Docker.** The box joins its own internal Docker network, with no route out and no address on the
host. `none` puts nothing else on it. Otherwise an egress proxy container (`node:22-alpine`,
`options.egressProxyImage` picks another) joins it as `sbr-egress`, and the box's `HTTP_PROXY` and
`HTTPS_PROXY` point there. The proxy resolves names itself and allows CONNECT and plain HTTP only to
the policy's destinations (a bare name: ports 80 and 443), and looks a name up only when an entry
could allow it (a lookup is a way out); anything that ignores the proxy variables reaches nothing.
The box has no `NET_ADMIN` or `NET_RAW`.

**The router's forward proxy.** The broker (`sbr broker`, docs/brokered-secrets.md) also runs a
forward proxy on its port: HTTPS proxy (`CONNECT`, and absolute-URI HTTP, over TLS to the proxy or
plain) and SOCKS5. Set `secrets.broker.proxyUrl` (where boxes reach it, e.g.
`https://broker.example.com:8443`) and, when that is a name, `secrets.broker.proxyAddresses` (its
static addresses, for providers that match addresses only). Then, for a provider whose own egress
control can't say a policy (names on an address-only allowlist, a wildcard, a port, `none` where
an empty list would allow everything):

1. The box's egress is locked to the proxy alone, in the provider's own terms and exact or skip like
   any policy: the proxy's `host:port`, else its address on every port (`/32`), else its name on 80
   and 443, else its static addresses. A provider that can't say even that is skipped with why
   ("koyeb can't lock its egress to the router's proxy at broker.example.com:8443 (koyeb takes only
   IP addresses and CIDRs…)").
2. The box gets a grant on the broker that carries the policy (the setup network first, replaced by
   the runtime one after setup, then confirmed), revoked when the box ends. The proxy resolves names
   itself, connects to the address it checked (no second lookup, so DNS rebinding can't move it), and
   refuses private, loopback, link-local and metadata addresses unless the policy names that address
   or range. `none` through the proxy is a lock to it with a grant that allows nothing.
3. Bring-up puts the broker's CA certificate in the box before anything else runs: into the system
   store (`/usr/local/share/ca-certificates/sandboxrouting.crt` and `update-ca-certificates`, or
   `update-ca-trust`) when the box's user is root or has passwordless sudo, and always into
   `/tmp/sbr-ca.crt` and a combined bundle `/tmp/sbr-ca-bundle.pem` (the system bundle plus the CA).
   Only the certificate goes in; its key stays with the broker.
4. The box gets these variables (at create, or on every command for a provider that takes none at
   create): `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy` =
   `https://sbr:<grant>@<proxy>` (the grant is the proxy password), `NO_PROXY`/`no_proxy` =
   `localhost,127.0.0.1,::1`, `NODE_USE_ENV_PROXY=1`, `NODE_EXTRA_CA_CERTS=/tmp/sbr-ca.crt`, and
   `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `PIP_CERT`,
   `AWS_CA_BUNDLE`, `DENO_CERT` = `/tmp/sbr-ca-bundle.pem`. With DNS off and the proxy known by
   name, the URL names its first static address instead.

The CA is what lets the proxy add a brokered secret inside TLS: a `CONNECT` to a host one of the
box's secrets is bound to, on 443, is intercepted (a certificate for that name, minted by the CA) and
the secret's header added and its value scrubbed from the answer, as the gateway does. Every other
tunnel is passed through untouched. The record says `enforcement: "router"`; anything that ignores
the proxy variables reaches nothing, because the provider's lock allows only the proxy. The hosted
router's broker runs on Cloud Run, which passes neither `CONNECT` nor raw TCP, so it has no forward
proxy: there, this path is skipped with that reason.

Brokered secrets behind the proxy are `sealed` when the provider's lock to the proxy has DNS off
(`dns: false` in the policy) and the policy, during setup and after, allows only hosts the box's
secrets are bound to (or nothing): then the grant can't be carried anywhere else. One more allowed
host, DNS open, a declared lock or advisory variables make them `brokered`, and a request for
`minSecretProtection: "sealed"` skips the provider naming the host
(docs/brokered-secrets.md, "Protection levels"). Inside an intercepted tunnel a request must give a
path, never an absolute URI, and `Proxy-Authorization` never reaches an upstream.

**Declared by an operator.** For a provider whose egress is set per template, account or VPC (so the
router can't set it per box), config `providers.<id>.network.declared` states what is in force:
`"none"` (the box has no egress at all, so it can take `none`) or `"egress-to-proxy"` (locked to the
router's proxy by the operator: the router then only sets the grant, the CA and the variables).

### Providers

What each wave-1 adapter sends, and what makes the router skip it (`ProviderInfo.egress`, with each
provider's source and the date it was checked):

| Provider | `none` | `limited` | `open` + `deny` | Live update |
| --- | --- | --- | --- | --- |
| docker | internal network, nothing on it | egress proxy: names, wildcards, IPs, CIDRs, ports | proxy | yes (proxy policy; started or removed as needed) |
| e2b | `allow_internet_access: false` | `allowOut` names, wildcards, IPv4 and CIDRs (80/443 for names), `denyOut: 0.0.0.0/0`; a deny inside an allowed range is skipped (allow wins) | `denyOut` | `PUT /sandboxes/{id}/network`, read back |
| vercel | `deny-all` | domains (443) and IPv4 subnets; wildcards skipped | `"*"` plus denied subnets | `POST …/network-policy` |
| modal | `blockNetwork` | domain and CIDR allowlists; wildcards skipped | skipped | `updateNetworkPolicy` |
| daytona | `networkBlockAll` | skipped: its own services and registries stay reachable | skipped | `PUT /sandbox/{id}/network-settings`, read back |
| upstash | `deny-all` | `custom`: domains (`*.` any depth, not the apex), IPv4 CIDRs, denied CIDRs; private ranges skipped | skipped | no |
| tensorlake | `allow_internet_access: false` | `allow_out` names, IPv4, CIDRs; `deny_out` wins | `deny_out` | `PATCH /sandboxes/{id}`, read back |
| render | `deny-all` | `allow-list` of HTTPS domains; addresses and wildcards skipped | skipped | no |
| digitalocean | `egress: none` | `allow_ips` (exact IPv4/IPv6) only: a host list gets the platform's default hosts added | skipped | no |
| sprites | `*` deny, set after create | domain rules then `*` deny, set after create and read back | skipped | yes |
| koyeb | deny all | IP and CIDR allow list (IPv4 and IPv6); names skipped | skipped | no (it redeploys) |
| freestyle | no firewall rules | IPv4 CIDR rules, with a TCP port where given; names skipped | skipped | no |
| agent37 | `deny-all` | up to 100 entries, names on 443; names need `dns: false` (it blocks DNS) | skipped | `PATCH /v1/instances/{id}` |
| boxlite | outbound `disabled` | `allowNet` names, IPv4, CIDRs; wildcards skipped | skipped | `network.updateOutbound`, read back |
| tenki | `allowOutbound: false` | `allowDomains` (`*.x` sent as `**.x`), `allowCidrs` | skipped | no |
| azure-sandboxes | skipped: DNS still answers | skipped: TLS inspection, globs undocumented | skipped | — |
| beam | `blockNetwork` | `allowList` of IPv4 CIDRs (up to 10; names skipped) | skipped | `updateNetworkPermissions` |
| lizard | `internetAccess: false` | `allowedHosts` IPv4 CIDRs (up to 50); names skipped | skipped | no |
| keln | `internet: false` | `allow` IPv4 CIDRs, `deny` wins; names skipped | skipped | no |
| gmi | `egress_control` with empty lists | `allowed_cidrs` (IPv4); names skipped | skipped | no |
| createos | skipped: an empty list allows everything | `host:port` / `ip:port` rules (a bare one on 80 and 443) | skipped | no |
| thunder | `closed` | `restricted`: IPv4 CIDRs and TLS domains (443); private ranges skipped | skipped | no |
| oblien | `allow_internet: false`, set after create | `egress` IPv4 CIDRs, set after create; names skipped | skipped | `PATCH /v1/vms/{id}/network` |

The last seven come from SDK types and API pages, not live calls (their adapters mark the fields
low confidence); they matter mostly as locks to the router's proxy, which each can express by its
address (createos by `ip:port`, thunder by name on 443 or a public address).

E2B-compatible services (the adapters built on E2B's API) never get a policy: only E2B itself says it
enforces one.

### Switching a box's network

A running box made from an environment can take another environment's network without being
replaced (the files, processes and everything else in it stay), where the provider updates egress
live (`egress.liveUpdate` and `setNetwork`: docker, e2b, sprites, …):

```text
sbr environment switch-network <sandbox> <env>
router.switchNetwork(id, "offline")                         // or { environment }, or { network: {...} }
POST /v1/sandboxes/{id}/network  {"environment": "offline"}  (not stable)
MCP  switch_sandbox_network {id, environment}
```

- **Only a person widens.** A switch to a network that allows anything the box's current one
  doesn't (a host, a preset, an address, lifting a `deny` entry, `open` after `limited`) is refused
  unless it comes from the SDK or the CLI, or REST with `environments.restWrites`. An MCP client may
  only narrow. Narrowing to `none` is always allowed.
- **Exact or refuse.** The target goes through the same network facet as a create on that provider:
  a policy its control can't express exactly is refused, never applied approximately; so is one the
  box's enforcement can't keep (advisory, or a provider the router can't change live).
- **One home.** The box's record keeps its network (`environment.network`: mode, enforcement, the
  policy, and `from`, `switchedAt`, `widened` after a switch), written by one transition
  (`networkSwitched`) whose guard sits in the write: a switch that raced another is refused, and the
  provider gets the record's network back, so the box and the record converge.
- Not for a box still in bring-up, a box not made from an environment, or one that isn't running.
- **Open connections too.** On Docker's egress proxy and the router's proxy, a connection opened
  under the old policy (a tunnel, a download a daemon holds) is checked against the new one and cut
  where it refuses it, before the switch returns; the same happens after setup and when a grant
  ends. Other providers apply their own rules to established flows.
- **Confirmed or not counted.** A provider whose new policy can't be read back (modal, vercel,
  beam, oblien: `liveUpdate: "unconfirmed"`) gets no live switch and no setup network to narrow
  after setup; docker, e2b, daytona, sprites, agent37, boxlite and tensorlake read it back.

### Checking it: `sbr environment check`

Docs and research say what should happen; only a box shows what does. `sbr environment check <ref>
[--provider <id>]... [--json]` (SDK: `router.environments.check(ref, {providers})`) makes a box from
the environment on each provider and probes it from inside: it boots; a sample of the allowed
destinations is reachable (TCP, and a TLS handshake for a name on 443); a destination outside the
policy (by default `example.com` and `1.1.1.1` on 443, 80 and 8443) is blocked, by name and by
address, directly and through the box's proxy variables (with the credential in their URL, and TLS
to an `https://` proxy); behind the router's proxy, an allowed destination dialed directly (around
the proxy) is blocked, and a `credential` row notes that the proxy's credential is the box's grant
(whoever holds it can use the proxy under the same policy until the box ends); still blocked after
root flushes `iptables`/`nft`; a destination only the setup network allowed is blocked after setup,
directly and through the box's proxy (where the narrowed policy is enforced); and every
variable is there. Rows pass, fail or skip with the reason (a box with no `python3`, `bash` or `nc`
can't probe). It exits non-zero on any failure. The probes need no service of ours on the internet;
an external canary that shows whether DNS leaks is for later.

**Results are recorded, and routing reads them.** Each provider's result goes in the ledger as it
finishes (`--no-record`, SDK `record: false`, doesn't), one record per provider, facet and
environment, replaced by the next run: `start` (the box was made and brought up, or why not),
`network` (the rows that show the policy is enforced: blocked, bypass, iptables, none, setup, with
the enforcement and mode the box had), `reach` (allowed destinations) and `secrets` (brokered
placeholders). A record keeps when it was checked, pass/fail, the failing rows (what was probed and
what was expected, never a variable's or secret's value) and the environment version used.
`sbr environment checks [--provider <id>]`, SDK `router.environments.checks()` and
`GET /v1/environments/checks` list the latest per provider and facet; a record older than
`environments.checks.maxAgeDays` carries `ignored` (`older than 30 days: ignored`).

**Over a remote router.** With `SBR_ROUTER_URL`, `sbr environment check` and `checks` (and
`connectRouter().environments.check/checks`) run on that router, with the same output: the boxes are
made there, on its keys, and the results go in its ledger. `POST /v1/environments/{ref}/check`
`{providers?, record?}` answers with the report. `sbr serve` takes it only with
`environments.restWrites` (405 otherwise), as it does the writes: a check makes a box per provider
and records results that change routing. The hosted router runs it for an admin key (with
`environments.manage`, as `prepare`), and for a router key only when the account's config sets
`environments.mcp.mayCheck`, the same switch that lets an MCP client call `check_environment`
(403 otherwise). It checks at most **3 providers per call**, named or by default, only the hosted
catalog's (400 with the list when there would be more; name fewer): the providers are checked one
after another inside the request, and Cloud Run ends a request at its 60-minute timeout. A request
cut off there leaves the results recorded so far, and its live box is killed at its deadline (30
minutes by default) or by the sweep; until then that provider's check slot is taken. The MCP tool
`check_environment` on the hosted router has the same cap.

The downgrade is worked out on read, every time routing plans: when a provider's latest network
check that passed or failed for an enforcement (`provider`: its own egress control; `router`: the
router's proxy, or Docker's) **failed**, the provider isn't used for that enforcement. A failed
`provider` check also rules out locking its egress to the router's proxy (the lock is the same
control); a failed `router` check rules out the proxy paths only. `limited` and `none` then skip it
with `its last network check failed on <date>: <row>`; `open` (nothing to enforce) and `advisory`
(nothing enforced) are unaffected. A later check that passes for that enforcement, with any
environment, clears it; a run that probed nothing doesn't. Results older than
`environments.checks.maxAgeDays` (default 30) are ignored: not a downgrade. A check itself leaves
recorded results out when it picks and makes its boxes, so a downgraded provider can always be
checked again. A failed network check also takes `sealed` away (docs/brokered-secrets.md): through
the router's proxy and through Docker's relay alike, the box is held to the broker by the egress
control that failed. A provider whose latest `secrets` check (brokered placeholders) failed, within
the same age, counts its brokered secrets as `injected` (a box saw something other than its
placeholder) until a later check passes, so a request at the default `brokered` skips it with
`secret protection injected is weaker than brokered (its last secrets check failed on <date>:
<row>)`; native delivery isn't checked this way and keeps its level, and
`providers.<id>.secretProtection` still overrides. `reach` failures are recorded and shown, never a
downgrade: an over-blocking policy breaks a box but leaks nothing. `sbr route` shows the skip reason, `plan --explain` the date of each provider's last
check, the dashboard's Compatibility tab a **Last check** column.

**On a schedule.** Config `environments.checks.schedule` lists checks to run again:

```json
{ "environments": { "checks": { "maxAgeDays": 30, "schedule": [
  { "environment": "python-ci", "everyHours": 24 },
  { "environment": "locked-down", "providers": ["e2b", "daytona"], "everyHours": 12 }
] } } }
```

A check is due when the environment's latest record on that provider is older than `everyHours`,
or there is none (derived from the records; nothing else is stored). `providers` defaults to every
provider routing would use for the environment now, a downgraded one included.
`router.environments.runScheduledChecks({budgetMs, maxProviders})` runs the due ones, most overdue
first, one at a time (one box per provider at a time even across processes: a check box is refused
while another check's box is live on that provider, guarded in the write that reserves it), and none
starts once `budgetMs` is spent or `maxProviders` ran; it answers `{ran, passed, failed, deferred,
errors}`. Every box is killed whatever happens, and a check box lives at most 30 minutes unless the
environment or request says otherwise, so a crashed run doesn't hold its provider's slot for long.
`sbr serve` runs it every 10 minutes when a schedule is configured.

The hosted router runs it from `POST /internal/checks` (the sweep token, like `/internal/sweep`;
Cloud Scheduler calls both): for each active account whose config has a schedule, at most
`checksPerAccount` (default 2) per call and none once the call is `checkBudgetMs` (default 20
minutes) old, answering `{accounts, ran, passed, failed, deferred, errors}`. Each account's results
go in its own ledger, so a provider is downgraded only for the account whose check failed. Hosted
config takes `environments.checks` but refuses `everyHours` under 6, providers outside the hosted
catalog, and more than 10 entries: each check makes a box on the account's own provider keys.
