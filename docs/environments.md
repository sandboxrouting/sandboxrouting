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

## Network

`network` says what a box may reach: `{mode, allow, presets, deny, minEnforcement, dns}`.

- `open` (the default): anything. With a `deny` list, everything but those destinations.
- `limited`: only `allow` and the hosts of its `presets`, minus `deny`. `limited` with nothing
  allowed is `none`. `dns` (default true) says whether the box may resolve names itself.
- `none`: nothing at all, DNS included.

The cloud metadata endpoints (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`,
`fd00:ec2::254`, `metadata.google.internal`) are always denied, whatever the policy says.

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
skip  vercel       environment ci: network "limited": vercel's *. wildcards aren't documented to exclude the apex or to match every depth (*.pythonhosted.org); the router's proxy isn't built yet (phase 3)
skip  e2b          environment ci: network "limited": e2b can't refuse 10.1.2.3 inside the allowed 10.1.0.0/16 (an allow entry wins over a deny entry there)
skip  digitalocean environment ci: network "limited": the setup network is wider ("files.pythonhosted.org" isn't allowed by the environment), and digitalocean can't narrow egress after setup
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
- `router`: the router's own enforcement. Today that is Docker's egress proxy; the router's forward
  proxy for every provider is phase 3 of the plan, and until it exists a provider that can't express
  a policy natively is skipped with "the router's proxy isn't built yet (phase 3)".
- `advisory`: proxy variables only, which a program can ignore. Only with `minEnforcement: "advisory"`,
  and only once the router's proxy exists.
- `none`: `open` with no deny list.

`minEnforcement` (default `router`) is the weakest a box may get; `provider` rules out Docker.

**Applied before anything runs.** A provider that sets its policy by a call after create (Sprites)
gets it right after the box exists, and the router reads it back before it writes a file, clones a
repository or runs setup; if that fails, the box is discarded and the create fails over.

**Setup network.** `setup.network` is the network for the setup script (installs) when it is wider
than the runtime one. On a provider that can replace a running box's policy (`liveUpdate`), the box
starts with the setup network and is narrowed to the runtime one, confirmed, after setup and the
ready check: nobody gets the box with the setup network. Elsewhere, setup runs under the runtime
network if the setup network asks for no more; if it asks for more, the provider is skipped.

**Docker.** The box joins its own internal Docker network, with no route out and no address on the
host. `none` puts nothing else on it. Otherwise an egress proxy container (`node:22-alpine`,
`options.egressProxyImage` picks another) joins it as `sbr-egress`, and the box's `HTTP_PROXY` and
`HTTPS_PROXY` point there. The proxy resolves names itself and allows CONNECT and plain HTTP only to
the policy's destinations (a bare name: ports 80 and 443); anything that ignores the proxy variables
reaches nothing. The box has no `NET_ADMIN` or `NET_RAW`.

**Declared by an operator.** For a provider whose egress is set per template, account or VPC (so the
router can't set it per box), config `providers.<id>.network.declared` states what is in force:
`"none"` (the box has no egress at all, so it can take `none`) or `"egress-to-proxy"` (locked to the
router's proxy; usable once phase 3 exists).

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

E2B-compatible services (the adapters built on E2B's API) never get a policy: only E2B itself says it
enforces one.

### Checking it: `sbr environment check`

Docs and research say what should happen; only a box shows what does. `sbr environment check <ref>
[--provider <id>]... [--json]` (SDK: `router.environments.check(ref, {providers})`) makes a box from
the environment on each provider and probes it from inside: it boots; a sample of the allowed
destinations is reachable (TCP, and a TLS handshake for a name on 443); a destination outside the
policy (by default `example.com` and `1.1.1.1` on 443, 80 and 8443) is blocked, by name and by
address, directly and through the box's proxy variables; still blocked after root flushes
`iptables`/`nft`; a destination only the setup network allowed is blocked after setup; and every
variable is there. Rows pass, fail or skip with the reason (a box with no `python3`, `bash` or `nc`
can't probe). It exits non-zero on any failure. The probes need no service of ours on the internet;
an external canary that shows whether DNS leaks is for later.
