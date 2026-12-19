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
