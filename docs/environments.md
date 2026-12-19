# Environments

An **environment** is a named, versioned description of the box a piece of work needs: what it starts
from, which variables and secrets it gets, what it may reach on the network, which repositories and
files are in it, and a setup script that runs before anyone uses it. A request names it
(`environment: "python-ci"`) instead of repeating twenty fields, and the router makes that box on
whichever provider it routes to, or says exactly why a provider can't.

> Status: the model, the merge rules, routing facets and setup on create are built (phase 1 of
> [environments-plan.md](environments-plan.md)). Network limits (`limited`, `none`) are accepted
> but not enforced yet, so they leave no provider; preparation (prepared artifacts) is not built.
> The CLI, REST routes and MCP tools for environments come next; today they are used from the SDK,
> and by name in `POST /v1/sandboxes` and `POST /v1/route`.

**Four things called "environment".** Environment *variables* are `env` (`--env K=V`). A *1Password
Environment* is a set of variables in 1Password (`envFrom: [{onepassword: {environment}}]`). Some
providers have their own *environments* (Railway, Chalk). An **environment** here is this page's
thing; it can pull a 1Password Environment's variables through its own `envFrom`.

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
  (default), `limited` or `none`. Only `open` without `deny` is honoured today.
- **Repositories** (`repos`): `url` (https), `ref` (branch, tag or commit; default the default
  branch), `path` (under `$HOME`; default the repository's name), `via`, `depth`, `auth.secret`
  (the name of a binding in the environment's `secrets`).
  - `via: "archive"` (the default for GitHub): the router fetches the archive and pushes it, so the
    box needs no git and no network to GitHub, and with `auth` the token stays in the router. The
    checkout has no `.git`.
  - `via: "git"` (the default for other hosts): `git clone` in the box. `auth` with `git` isn't
    supported yet.
- **Files** (`files`): box path (relative: under `$HOME`) → `{content, encoding?, mode?}`, or
  `{path, mode?}` in a definition on disk (read relative to the definition's file when it loads, so
  its content is part of the version).
- **Setup** (`setup`): `script` (run with `bash -euo pipefail`, else `sh -eu`), `asRoot` (default
  true: as root, through `sudo -n` when the default user isn't root, else as the default user and
  the record says so), `cwd` (default the first repository, else `$HOME`), `timeoutSec` (default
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
request's `environment: ""` opts out.

## Merge rules

The environment's fields are the defaults; the request's own fields merge over them. Security fields
only tighten. A request that breaks a rule is `invalid`, with the field named; an unknown environment
is `invalid` with `environment "x" not found`. Neither touches the ledger.

| Field | Rule |
| --- | --- |
| `image`, `template`, `cpu`, `memoryMiB`, `region`, `strategy`, `os` | The request wins (`template` per provider id), unless the field is `locked`: then a different value is invalid |
| `timeoutSec` | The request wins, at most `maxTimeoutSec` |
| `execTimeoutSec` | The larger of the two |
| `env` | By key, the request wins, unless `env` is locked. A key the environment brokers in `secrets` may not be in the request's `env` |
| `envFrom` | The environment's first, then the request's |
| `secrets` | A union; a name in both is invalid (so is brokering a variable the environment sets in `env`) |
| `minSecretProtection`, `minIsolation` | The stronger of the two |
| `network` | The request may only narrow: its mode no wider (`open` → `limited` → `none`), every destination it allows covered by one the environment allows, its presets the environment's, `minEnforcement` no weaker. The environment's `deny` list stays |
| `providers` | The intersection, in the environment's order; empty is invalid with both lists |
| `exclude`, `avoid`, `needs` | A union |
| `prefer` | The request's first, then the environment's |
| `metadata` | Merged, the request wins; the router adds `sandboxrouting.environment = name@version` |
| `repos`, `files`, `setup` | The environment's only: a request carrying them is invalid |

Destinations: `example.com` (that host, ports 443 and 80), `*.example.com` (any subdomain at any
depth, not the apex), `example.com:8443`, `203.0.113.7`, `203.0.113.0/24`, `[2001:db8::1]`,
`2001:db8::/32`. No `*` alone, no schemes, no paths.

## Routing

For each provider the router works out, per facet, whether and how it can honour the merged request,
and skips it with a reason in `sbr route`'s voice when it can't:

```text
skip  exedev   environment python-ci: setup may run 900s, over exedev's 30s per command, and it can't keep a detached process
skip  koyeb    environment locked-down: network "limited": network policies are not enforced yet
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
time limit plus five minutes.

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
```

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
artifact is named `sbr-<env>-<hash12>`, the name shortened to fit a provider's limits, never the
hash.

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
artifact's first boot (a check box) searches for it: every process's environment
(`/proc/*/environ`), `/etc`, `$HOME`, `/root` and the setup log (`/tmp/sbr-env`). A hit means setup
wrote a variable to disk: the artifact is deleted and the build fails for good, marked not cacheable
("setup writes a secret to disk; use brokered secrets for what setup needs"). Boxes keep running
setup on create.

**Using.** A create on a provider with a usable build starts from it (`prepared.ref`), skips the
setup and its readiness wait for setup, fetches moving repositories fresh, writes the files and
runs `ready`. The box's record says `environment.start: "prepared"`. A box from an artifact always
gets the request's network policy explicitly: Render's snapshots would hand down the build box's,
Upstash's restore none, and an Upstash ephemeral box's can't be changed once it runs.

**When builds happen.** `environments.prepare` in config: `lazy` (a create on a provider without a
build queues one) or `explicit` (only `sbr environment prepare`). Unset, `sbr serve` is lazy and
the one-shot CLI and the SDK are explicit. Queued builds run in `router.environments.runBuilds()`,
which `sbr serve` calls every 30 seconds and `sweep({ remote: true })` calls at its end; a one-shot
command never leaves work running behind it (`--wait` runs the builds before it returns).

**The sweep** retires superseded builds `retireAfterSec` (default a day) after their last use,
expired ones at once, and the least recently used ready ones past `maxPreparedPerProvider`
(default 20); deletes retired artifacts (`deletePrepared`); puts builds whose lease lapsed back in
the queue, deleting the half-made artifact; and deletes orphans: artifacts named
`sbr-<env>-<hash12>` for an environment this router knows that no build record holds (a crash
between the snapshot and its ledger write). Other names are never touched.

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
