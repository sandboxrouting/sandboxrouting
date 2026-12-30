# Environments: what each provider supports

Phase 0 research for [environments-plan.md](environments-plan.md), section 15, done 2026-12-19. One record per
built-in adapter (109) is in [environments-providers.json](environments-providers.json); `test/environments-providers.test.ts`
holds it to the adapter list and the field rules.

**How sure this is.** The same limits as the brokered-secrets research
([brokered-secrets-plan.md](brokered-secrets-plan.md), section 1): this session could reach npm, PyPI and GitHub but
not most providers' documentation sites. Egress facts are the 2026-12-04 brokered-secrets records restructured into
typed fields, re-checked against current SDK types where a package was available (E2B, Daytona, Vercel, Modal,
Upstash, Koyeb, Blaxel, Runloop, Freestyle, Morph, Tensorlake, BoxLite, Cloudflare, Beam, Render, Together, Celesto,
Sprites). `envAtCreate` and `filesApi` are read from our adapter source and are exact for what *we* do. `prepare` comes
from SDK method names and docstrings, and is the least certain field outside those SDKs. Nothing was tried against a
live box: the runner-host audit has measured only Docker, so `detached` is `unknown` everywhere else.
`null` in the JSON means unknown, never no.

Confidence: 26 high, 67 medium, 16 low.

## Summary

Counts per facet, out of 109. **Native**: the provider does it. **Router**: the router can supply it (meaning per
row below). **Declared**: only by an operator's one-time template, account or VPC policy, which config must declare and
`sbr environment check` must verify. **Dropped**: the provider could, but our adapter loses it today.

| Facet | Native | Router | Declared | Dropped | No | n/a | Unknown |
|---|---|---|---|---|---|---|---|
| Network `limited` with hostnames | 62 | 5 | 9 | 0 | 27 | 0 | 6 |
| Network `none` | 61 | 11 | 3 | 0 | 28 | 0 | 6 |
| Live egress update (setup network, then runtime) | 50 | 18 | 0 | 0 | 35 | 0 | 6 |
| Preparation | 27 | 27 | 0 | 0 | 17 | 0 | 38 |
| Private image pull | 6 | 0 | 0 | 0 | 0 | 65 | 38 |
| Root exec | 25 | 13 | 0 | 0 | 1 | 0 | 70 |
| Env at create | 78 | 21 | 0 | 10 | 0 | 0 | 0 |

What the columns mean per facet:

- **Network `limited` with hostnames**: native = provider allowlist with hostnames, set per box at or right after create; router = box locked to the router's proxy (one host), proxy enforces the list (phase 3); declared = only by an operator's template/account/VPC policy, declared in config.
- **Network `none`**: native = provider deny-all or no NIC, per box; router = box locked to the router's proxy with an empty allowlist; declared = only by template/account policy.
- **Live egress update (setup network, then runtime)**: native = provider API changes a running box's policy; router = the proxy grant changes.
- **Preparation**: native = snapshot of a set-up box, or a template built from a recipe; router = OCI tier (router-built image, `customImage` providers) or the provider's own image build.
- **Private image pull**: native = documented registry credentials.
- **Root exec**: native = default user is root, or exec takes `user: root`; router = `sudo -n` (passwordless sudo).
- **Env at create**: native = create body carries env; router = adapter writes an env file each exec sources (or keeps env per exec).

Of the native `limited` count, 10 have enforcement whose layer is not documented (`briq`, `gmi`, `instabox`, `instavm`, `lizard`, `maritime`, `novita`, `orble`, `rayrun`, `watasu`); phase 2 counts them as `provider` only after `sbr environment check` passes.

Of the native `limited` count, 20 match hostnames only on ports 80/443 or 443 (SNI or Host), so a `host:port` entry on another port takes the router path there or skips (section 6.3).

Findings that change the plan:

1. **Create-time env is lost on 10 adapters today** (`agentbay`, `boxcompute`, `dedalus`, `exedev`, `freestyle`, `morph`, `quave`, `saas-sandbox`, `together`, `vers`): they neither
   send `spec.env` at create nor replay it per exec. The plan's `env: {via: "per-exec"}` facet needs a router-side
   fix in phase 1 (an env file, as 20 other adapters already write), and `exedev` can take `--env` natively.
2. **Wave 1 network loses `runloop` and `northflank`, gains `tenki` and `azure-sandboxes`** (below).
3. **Wave 1 preparation loses `runloop` and `sprites`, gains `koyeb`, `tensorlake`, `upstash`, `render` and `docker`.**
4. **Daytona may widen.** Earlier research says org-tier 'essential services' (package registries) stay reachable under
   an allowlist. Under exact-or-skip that makes Daytona inexact for `limited` until checked live.
5. **Snapshots and network policy interact.** Render's snapshots carry the source's network policy (overridable at
   create); Upstash's don't. Prepared artifacts must always be started with the runtime policy given explicitly.
6. **Several providers are open until told otherwise** (BoxLite empty `allowNet`, MIOSA `audit_only`, CreateOS has no
   deny-all at all, LangSmith non-Enterprise 'restricted egress' replaces the caller's list): adapters must send
   enforcement explicitly on every create, as section 6.3 says.

## Wave 1 lists

### Network, provider-enforced (phase 2)

| Provider | Why |
|---|---|
| `docker` | router-enforced internal network, generalised from today's seal; the only one testable in CI |
| `e2b` | high confidence; hostnames, wildcards, CIDR; live PUT for setup-then-runtime |
| `vercel` | high; hostnames (TLS SNI, 443 only) and CIDR; live update |
| `modal` | high; route-based policy with ports; setOutboundPolicy live |
| `daytona` | hosted catalog; hostnames and CIDR, live; confirm the 'essential services stay reachable' rule live first (a widening) |
| `upstash` | hosted catalog, high; create-time only on the EphemeralBox the adapter uses |
| `tensorlake` | hosted catalog, high; live PATCH; DNS scoping configurable |
| `render` | hosted catalog; HTTPS-only hostnames, no live update (setup network must not be wider, or prepare) |
| `digitalocean` | hosted catalog, high; hostnames and exact IPs (no CIDR); live update is team-gated |
| `sprites` | hosted catalog; set after create (bring-up applies and confirms it); DNS-enforced, hostnames only |
| `koyeb` | hosted catalog; IP/CIDR and `none` natively, hostnames skip until phase 3; live change redeploys |
| `freestyle` | hosted catalog; CIDR/`none` at create natively; hostnames only once the TLS-rule API is confirmed |
| `agent37` | IP/CIDR any port, domains on 443 only; live PATCH |
| `boxlite` | host-side gvproxy filter; live update; must send mode explicitly (empty allowNet is open) |
| `tenki` | added: high confidence, large one-time credit; exercises one-label vs any-depth wildcard translation |
| `azure-sandboxes` | added: high confidence, monthly free usage; host globs and transport rules, live update |

Dropped from the plan's list: `runloop` (off by default; the API host stopped resolving 2026-11-21); `northflank` (low confidence: policies are team-level objects documented for BYOC clusters; wave 2 after a live check).

### Preparation (phase 4)

| Provider | Why |
|---|---|
| `docker` | `docker commit`; local and free, so the builds lifecycle and GC can be tested in CI |
| `e2b` | snapshot API (memory or filesystem) plus template builds; high confidence |
| `daytona` | createSnapshot (v0 filesystem, v2 memory+disk) and declarative snapshot builds |
| `modal` | snapshotFilesystem -> Image; declarative Image builds |
| `vercel` | sandbox.snapshot() with explicit expiration; snapshotting stops the build box |
| `freestyle` | vm.snapshot() keeps memory and disk; hosted catalog |
| `morph` | memory snapshots are its native model; the adapter already makes base snapshots |
| `together` | boots only from snapshots; termination-policy snapshots and image builds |
| `blaxel` | workspace snapshots that outlive the source; fork |
| `koyeb` | added: hosted catalog; snapshot API and an SDK recipe builder |
| `tensorlake` | added: hosted catalog, high; memory or filesystem checkpoints |
| `upstash` | added: hosted catalog, high; snapshots don't carry the network policy (good for setup vs runtime) |
| `render` | added: hosted catalog; filesystem or runtime snapshots with lifetimes; inherit the network policy unless overridden |

Dropped from the plan's candidates: `runloop` (off by default: the API host is gone); `sprites` (checkpoints restore the same sprite; no create-from-checkpoint in @fly/sprites 0.3.0).

## Facets per provider

| Provider | `limited` | `none` | Live update | Prepare | Root | Env at create | Files API | Confidence |
|---|---|---|---|---|---|---|---|---|
| [`agent37`](#agent37) | native | native | native | unknown | unknown | create-body | no | medium |
| [`agental`](#agental) | router | router | router | unknown | native | env-file | yes | medium |
| [`agentbay`](#agentbay) | declared | no | no | image | unknown | dropped | no | low |
| [`archil`](#archil) | native | native | native | unknown | unknown | create-body | no | medium |
| [`azure-sandboxes`](#azure-sandboxes) | native | native | native | unknown | unknown | create-body | yes | high |
| [`baseten`](#baseten) | no | no | no | unknown | unknown | create-body | yes | medium |
| [`beam`](#beam) | native | native | native | snapshot-from-box | native | create-body | yes | medium |
| [`blaxel`](#blaxel) | native | router | native | snapshot-from-box | unknown | create-body | yes | medium |
| [`boat`](#boat) | native | native | native | unknown | router | create-body | yes | medium |
| [`boxcompute`](#boxcompute) | no | native | no | none | unknown | dropped | yes | medium |
| [`boxd`](#boxd) | native | native | native | image | unknown | create-body | yes | high |
| [`boxlite`](#boxlite) | native | native | native | snapshot-from-box | unknown | create-body | yes | medium |
| [`briq`](#briq) | native | native | router | image | unknown | create-body | yes | low |
| [`buddy`](#buddy) | no | no | no | unknown | router | create-body | yes | medium |
| [`cathedral`](#cathedral) | native | native | native | image | unknown | create-body | yes | medium |
| [`celesto`](#celesto) | no | native | no | unknown | unknown | per-exec | no | high |
| [`chalk`](#chalk) | native | native | router | image | unknown | create-body | no | medium |
| [`cloudflare`](#cloudflare) | native | native | native | image | native | create-body | yes | medium |
| [`cloudrun`](#cloudrun) | no | native | no | image | native | create-body | no | medium |
| [`createos`](#createos) | native | router | native | unknown | unknown | create-body | yes | medium |
| [`cyqle`](#cyqle) | no | no | no | none | unknown | env-file | yes | low |
| [`daytona`](#daytona) | native | native | native | snapshot-from-box | native | create-body | yes | medium |
| [`dedalus`](#dedalus) | no | no | no | unknown | unknown | dropped | no | medium |
| [`depot`](#depot) | no | no | no | unknown | unknown | create-body | yes | medium |
| [`digitalocean`](#digitalocean) | native | native | native | unknown | native | env-file | yes | high |
| [`docker`](#docker) | router | native | router | snapshot-from-box | native | create-body | yes | high |
| [`docker-cloud`](#docker-cloud) | native | native | router | image | router | env-file | yes | medium |
| [`dory`](#dory) | router | native | native | unknown | native | create-body | yes | medium |
| [`e2b`](#e2b) | native | native | native | snapshot-from-box | router | create-body | yes | high |
| [`eqvps`](#eqvps) | no | no | no | unknown | native | create-body | yes | medium |
| [`exedev`](#exedev) | no | native | native | snapshot-from-box | router | dropped | no | medium |
| [`fly`](#fly) | declared | no | no | image | native | create-body | no | medium |
| [`freestyle`](#freestyle) | native | native | native | snapshot-from-box | native | dropped | yes | medium |
| [`gke-agent-sandbox`](#gke-agent-sandbox) | declared | declared | no | image | unknown | env-file | yes | medium |
| [`gmi`](#gmi) | native | native | native | image | native | create-body | yes | medium |
| [`groundbox`](#groundbox) | native | router | native | unknown | native | create-body | yes | high |
| [`hyperbrowser`](#hyperbrowser) | native | native | native | unknown | unknown | env-file | yes | medium |
| [`inngest`](#inngest) | no | no | no | image | unknown | create-body | yes | medium |
| [`instabox`](#instabox) | native | native | native | unknown | unknown | create-body | yes | medium |
| [`instavm`](#instavm) | native | native | native | snapshot-from-box | unknown | create-body | yes | medium |
| [`islo`](#islo) | native | native | router | unknown | unknown | create-body | yes | medium |
| [`isorun`](#isorun) | native | native | router | image | unknown | env-file | yes | medium |
| [`keln`](#keln) | native | native | native | unknown | unknown | create-body | yes | medium |
| [`kosa8`](#kosa8) | native | native | native | image | unknown | create-body | yes | high |
| [`koyeb`](#koyeb) | router | native | router | snapshot-from-box | unknown | create-body | yes | medium |
| [`kubi`](#kubi) | declared | no | no | unknown | unknown | env-file | yes | low |
| [`lambda-microvm`](#lambda-microvm) | declared | no | no | image | native | create-body | yes | medium |
| [`langsmith`](#langsmith) | native | router | native | unknown | unknown | create-body | yes | high |
| [`lightcone`](#lightcone) | no | no | no | unknown | unknown | env-file | no | medium |
| [`lizard`](#lizard) | native | native | router | snapshot-from-box | unknown | create-body | yes | medium |
| [`machine0`](#machine0) | no | no | no | unknown | router | env-file | no | medium |
| [`mandala`](#mandala) | router | router | native | unknown | native | env-file | yes | high |
| [`maritime`](#maritime) | native | native | native | image | unknown | create-body | yes | medium |
| [`miosa`](#miosa) | native | native | native | snapshot-from-box | unknown | create-body | no | medium |
| [`modal`](#modal) | native | native | native | snapshot-from-box | native | create-body | yes | high |
| [`morph`](#morph) | no | no | no | snapshot-from-box | native | dropped | no | medium |
| [`mosaic`](#mosaic) | native | native | native | unknown | unknown | env-file | yes | medium |
| [`munito`](#munito) | no | native | no | unknown | unknown | create-body | yes | medium |
| [`namespace`](#namespace) | native | native | router | image | unknown | create-body | no | medium |
| [`nanite`](#nanite) | unknown | unknown | unknown | none | unknown | create-body | yes | low |
| [`nirvana`](#nirvana) | unknown | unknown | unknown | none | unknown | create-body | yes | low |
| [`nodus`](#nodus) | native | native | router | image | native | create-body | yes | medium |
| [`northflank`](#northflank) | declared | declared | native | image | native | create-body | no | low |
| [`novita`](#novita) | native | native | native | template-from-recipe | router | create-body | yes | medium |
| [`oblien`](#oblien) | native | native | native | unknown | unknown | create-body | no | medium |
| [`offstage`](#offstage) | no | no | no | none | no | env-file | yes | low |
| [`openci`](#openci) | unknown | unknown | unknown | unknown | unknown | create-body | yes | low |
| [`openpond`](#openpond) | unknown | unknown | unknown | unknown | unknown | create-body | no | low |
| [`openreward`](#openreward) | native | native | native | image | unknown | create-body | no | medium |
| [`opensandbox`](#opensandbox) | native | native | native | image | unknown | create-body | yes | high |
| [`orble`](#orble) | native | router | native | snapshot-from-box | native | env-file | yes | medium |
| [`phron`](#phron) | unknown | unknown | unknown | no | unknown | create-body | yes | low |
| [`pilldrops`](#pilldrops) | native | router | router | unknown | unknown | create-body | yes | medium |
| [`platinum`](#platinum) | native | native | native | image | unknown | create-body | yes | high |
| [`primeintellect`](#primeintellect) | native | router | native | image | unknown | create-body | yes | high |
| [`prized`](#prized) | no | no | no | unknown | unknown | create-body | yes | low |
| [`promigence`](#promigence) | native | native | router | unknown | unknown | env-file | yes | high |
| [`quave`](#quave) | declared | no | no | image | unknown | dropped | yes | medium |
| [`quivvo`](#quivvo) | no | no | no | snapshot-from-box | unknown | create-body | yes | medium |
| [`railway`](#railway) | no | no | no | unknown | unknown | create-body | no | high |
| [`rayrun`](#rayrun) | native | native | router | template-from-recipe | native | env-file | no | medium |
| [`render`](#render) | native | native | router | snapshot-from-box | unknown | create-body | yes | medium |
| [`runloop`](#runloop) | native | native | router | snapshot-from-box | native | create-body | yes | medium |
| [`runta`](#runta) | native | router | native | unknown | unknown | create-body | yes | high |
| [`runtime`](#runtime) | native | native | native | unknown | native | create-body | yes | high |
| [`saas-sandbox`](#saas-sandbox) | no | no | no | snapshot-from-box | unknown | dropped | yes | medium |
| [`sandbox0`](#sandbox0) | native | native | native | template-from-recipe | unknown | create-body | yes | high |
| [`sandboxer`](#sandboxer) | no | no | no | unknown | router | create-body | yes | medium |
| [`smol`](#smol) | native | native | native | image | native | create-body | yes | high |
| [`solari`](#solari) | no | native | no | unknown | unknown | create-body | yes | medium |
| [`sprites`](#sprites) | native | native | native | none | router | create-body | yes | medium |
| [`stateset`](#stateset) | native | router | native | unknown | unknown | create-body | yes | medium |
| [`superserve`](#superserve) | native | native | native | unknown | unknown | create-body | yes | high |
| [`tama`](#tama) | no | no | no | unknown | unknown | create-body | no | medium |
| [`tangle`](#tangle) | native | native | native | template-from-recipe | unknown | create-body | yes | medium |
| [`tencent`](#tencent) | declared | declared | no | image | router | create-body | yes | low |
| [`tenki`](#tenki) | native | native | router | image | unknown | create-body | yes | high |
| [`tensorlake`](#tensorlake) | native | native | native | snapshot-from-box | router | env-file | yes | high |
| [`thunder`](#thunder) | native | native | native | image | native | create-body | no | high |
| [`together`](#together) | no | no | no | snapshot-from-box | unknown | dropped | yes | medium |
| [`upstash`](#upstash) | native | native | router | snapshot-from-box | router | create-body | yes | high |
| [`vercel`](#vercel) | native | native | native | snapshot-from-box | router | create-body | yes | high |
| [`vers`](#vers) | no | no | no | unknown | unknown | dropped | yes | medium |
| [`voidrun`](#voidrun) | no | no | no | unknown | unknown | create-body | yes | medium |
| [`volcengine`](#volcengine) | declared | no | no | image | unknown | create-body | yes | low |
| [`watasu`](#watasu) | native | native | native | unknown | unknown | create-body | no | medium |
| [`workpaper`](#workpaper) | native | no | no | unknown | unknown | env-file | yes | low |
| [`zipbox`](#zipbox) | unknown | unknown | unknown | none | unknown | env-file | yes | low |
| [`zode`](#zode) | no | no | no | unknown | unknown | env-file | no | medium |

## Providers

### agent37

Agent37. Confidence: medium.

- Network: control `allowlist`, matches host, ip, cidr4, hostnames on 443, at most 100 entries; set at create; deny-all yes; live update yes (PATCH /v1/instances/{id} {network}); enforced outside.
- Prepare: `unknown`: templates (agent37-base); backups and forks exist (the policy survives backup/restore, forks inherit it); creating a new instance from a backup unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (templates only).
- Domain entries apply to HTTPS on 443 only; IP/CIDR on all ports. deny-all blocks DNS too.

### agental

agental. Confidence: medium.

- Network: control `allowlist`, matches ip, cidr4, at most 100 entries; set at create; deny-all ?; live update ?; enforced outside. Not available in every region (network_policy_unavailable).
- Prepare: `unknown`: templates (templateId); how they are built unverified.
- Env at create: `env-file` (variables otherwise live on templates). Root exec: yes via default-root (Ubuntu 24.04 VM, root). Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### agentbay

Alibaba Cloud AgentBay. Confidence: low.

- Network: control `allowlist`, matches cidr4, ip, port, host; set at account; deny-all ?; live update no; enforced outside. Console security groups / domain access policy; nothing per session.
- Prepare: `image`: custom images in the AgentBay console (ImageId).
- Env at create: `dropped`. Root exec: unknown. Files API: no. Detached: unknown (exec cap 50 s).
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### archil

Archil Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on any, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /api/sandboxes/{sid}/network (full replacement, running only)); enforced outside. Paid plans only; the free plan gets a managed allowlist and policies are rejected.
- Prepare: `unknown`: persistent disks; no image or snapshot call checked.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: ?.

### azure-sandboxes

Azure Container Apps Sandboxes. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, port, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (POST /sandboxes/{id}/egresspolicy); enforced outside. Egress surface is in the 2026-09-01-preview data-plane API; DNS answers arrive regardless (user report).
- Prepare: `unknown`: sourcesRef names what a sandbox starts from; snapshot support not checked.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### baseten

Baseten Sandboxes. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: standby keeps files and processes; no snapshot-for-reuse call found.
- Env at create: `create-body`. Root exec: unknown (depends on the image). Files API: yes. Detached: unknown.
- Private image pull: ?.

### beam

Beam. Confidence: medium.

- Network: control `allowlist`, matches host, ip, cidr4, cidr6, hostnames on 80/443, at most 10 entries; set at create; deny-all yes; live update yes (sandbox.updateNetworkPermissions(blockNetwork, allowList) (POST /api/v1/gateway/pods/{id}/network/update)); enforced outside. Paid ($20/mo entry plan); sandbox docs say 10 CIDRs per sandbox, pod docs 64; hostname rules only for TLS/HTTP.
- Prepare: `snapshot-from-box` (also image): sandbox.snapshot() (memory and filesystem) / createImageFromFilesystem() -> image id; keeps memory: yes.
- Env at create: `create-body`. Root exec: yes via default-root (containers run as root by default). Files API: yes. Detached: unknown.
- Private image pull: ?.
- beam-js 1.1.6 documents allowList as 'domains/IPs'; earlier docs said CIDR only. Treat hostnames as unverified until checked live.

### blaxel

Blaxel. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, wildcard apex ? depth ?; set at create; deny-all ?; live update yes (SandboxInstance.updateNetwork (PUT sandbox; network.proxy only, firewall is create-time)); enforced outside. Proxy and firewall are public preview; without firewall.rulesets ['proxy'] the proxy is advisory (env vars only); firewall only on Mark 3.0 infrastructure.
- Prepare: `snapshot-from-box` (also image): createSnapshot (POST /snapshots, belongs to the workspace, survives the source); sandbox.fork(); create from snapshotName; createImage builds or imports an image without a deployment.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ? (createImage downloads a registry reference; credentials unverified). Default image `blaxel/base-image:latest`: has ?.
- Counts as provider-enforced only with the firewall lockdown set at create.

### boat

Boat. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, at most 100 entries, wildcard apex yes depth any; set at create; deny-all yes; live update yes (PUT /api/v1/sandboxes/{id}/network); enforced outside. The API key needs network.write; in org environments with a policy only owners/admins override.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown via sudo (sudo not verified). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### boxcompute

BoxCompute. Confidence: medium.

- Network: control `toggle`; set at create; deny-all yes; live update no; enforced outside.
- Prepare: `none`: fixed image.
- Env at create: `dropped`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 900 s).
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### boxd

boxd. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (machines.setEgressAllow(id, entries) (gRPC; ~1 s)); enforced outside.
- Prepare: `image`: machines from an OCI image; snapshots not checked.
- Env at create: `create-body`. Root exec: unknown (root assumed). Files API: yes. Detached: unknown.
- Private image pull: ?.

### boxlite

BoxLite Cloud. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (box.network.updateOutbound({mode, allowNet})); enforced outside. An empty allowNet means unrestricted: the adapter must send mode explicitly.
- Prepare: `snapshot-from-box` (also image): checkpoints.create(sourceBox, name); create a box with {checkpoint}.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `ghcr.io/boxlite-ai/boxlite-agent-base:v0.1.0`: has ?.
- Enforced in the host-side gvproxy stack; whether BoxLite Cloud applies every local option is partly unverified.

### briq

briq. Confidence: low.

- Network: control `allowlist`, matches host, hostnames on 443, at most 100 entries; set at create; deny-all yes; live update ?; enforced unknown. Standalone briqs only; 'requires a supporting runtime'.
- Prepare: `image`: one OCI image (recipe) per briq.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### buddy

Buddy Sandboxes. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: yes via sudo (user buddy has passwordless sudo). Files API: yes. Detached: unknown (exec cap 5400 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### cathedral

Cathedral. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, at most 256 entries, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /v1/sandboxes/{id}/network (Idempotency-Key)); enforced outside. A create without a network fails closed to deny_all; no IPv6.
- Prepare: `image`: custom OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown (room root under gVisor via exec, unverified). Files API: yes. Detached: unknown (exec cap 14400 s).
- Private image pull: ?.

### celesto

Celesto. Confidence: high.

- Network: control `toggle`; set at create; deny-all yes; live update no; enforced outside.
- Prepare: `unknown`: templateId/templateVersion exist (e.g. coding-agent); no template-building call in @celestoai/sdk 0.1.7.
- Env at create: `per-exec` (kept in the router process's memory and added to each exec: lost if the router restarts). Root exec: unknown (Ubuntu, user 'ohm'; sudo unverified). Files API: no. Detached: unknown.
- Private image pull: ?.
- On/off only ('Domain and IP allowlists are not supported'). Env is kept per process by the router.

### chalk

Chalk Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, cidr4, port; set at create; deny-all yes; live update ?; enforced outside. Documented for the HOST compute class; the adapter creates K8S-class sandboxes, where support is undocumented.
- Prepare: `image`: container images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: ?. Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.

### cloudflare

Cloudflare Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host; set at create; deny-all yes; live update yes (Container setAllowedHosts / setOutboundByHost at runtime (inside the bridge Worker)); enforced outside. Workers Paid; needs a bridge Worker change: today's bridge takes only {internet: bool}.
- Prepare: `image`: the bridge Worker's container image (wrangler deploy); directory backups exist in @cloudflare/sandbox.
- Env at create: `create-body`. Root exec: yes via default-root (the template Dockerfile runs as root). Files API: yes. Detached: unknown.
- Private image pull: ?.
- We own the bridge Worker (templates/cloudflare-worker), so egress fields are ours to add; `none` already works via internet: false.

### cloudrun

Google Cloud Run sandboxes. Confidence: medium.

- Network: control `toggle`; set at create; deny-all yes; live update no; enforced outside. Allowlists only through Direct VPC egress and VPC firewall rules (per project).
- Prepare: `image`: templates/cloud-run-sandbox image (read-only to the sandbox, writable overlay).
- Env at create: `create-body` (base64 JSON in the instance's SBR_ENV variable; execd passes it to `sandbox run -e`). Root exec: yes via default-root (root on gVisor). Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### createos

CreateOS Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, port, hostnames on 80/443, wildcard apex ? depth ?; set at create; deny-all no; live update yes (PUT /v1/sandboxes/{id}/egress (replace; hostname changes may take time)); enforced outside. Empty/null/['*'] means allow all, so there is no deny-all.
- Prepare: `unknown`: forks exist; reuse from a snapshot unverified.
- Env at create: `create-body`. Root exec: unknown (root assumed (Firecracker)). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### cyqle

Cyqle. Confidence: low.

- Network: no egress control found.
- Prepare: `none`.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 300 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### daytona

Daytona. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (v0 PUT /sandbox/{idOrName}/network-settings; v2 PUT /sandboxes/{id}/network-policy (If-Match) = Sandbox.updateNetworkPolicy); enforced outside. Org-tier network limits apply on top; per earlier research 'essential services' (package registries) stay reachable even under an allowlist, which would widen a `limited` policy.
- Prepare: `snapshot-from-box` (also template-from-recipe, image): v0 sandbox.createSnapshot(name) (filesystem); v2 POST /sandboxes/{id}/snapshots (memory and disk, Linux only) or captureImage() (POST /sandboxes/{id}/images); v2 snapshot refuses a sandbox with an attached volume; snapshot names unique.
- Env at create: `create-body`. Root exec: yes via default-root (sandboxes run as root). Files API: yes. Detached: unknown.
- Private image pull: yes (project container-registry credentials (registry service in @daytona/sdk); the adapter builds `FROM <image>` via buildInfo). Default image `Daytona default snapshot`: has bash, curl, git, tar, gzip, python3.
- Declarative: daytona.snapshot.create({name, image: Image.debianSlim().runCommands(...)}). v0 snapshot is filesystem only; v2 createSnapshot keeps memory. The 'essential services stay reachable' rule must be confirmed live before Daytona counts as exact for `limited`.

### dedalus

Dedalus Machines. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: custom images need Pro; snapshot not checked.
- Env at create: `dropped`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### depot

Depot Sandboxes. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### digitalocean

DigitalOcean Harness Runtime. Confidence: high.

- Network: control `allowlist`, matches host, ip, ipv6; set at create; deny-all yes; live update yes (session update (applies on the next connection; team feature, else 403)); enforced outside. A session created unrestricted with no URL-bound secrets can't gain an allowlist later.
- Prepare: `unknown`: environment spec `template:` names a saved environment; no snapshot call found.
- Env at create: `env-file` (the spec's env refuses credential-shaped names, so the adapter writes an env file instead). Root exec: yes via default-root (commands run as root in /workspace). Files API: yes. Detached: unknown (exec cap 240 s).
- Private image pull: ?. Default image `Ubuntu 24.04 (harness: none)`: has bash, tar, gzip.
- Hostnames and exact IPs, no CIDR. The router writes env to a file because the spec refuses credential-shaped names.

### docker

Local Docker. Confidence: high.

- Network: control `force-proxy`; set at create; deny-all yes; live update no; enforced outside. The router owns the host: an --internal network whose only peer is the relay to the broker (today's seal).
- Prepare: `snapshot-from-box` (also image): docker commit <container> sbr-<env>-<hash>; docker run from it; keeps memory: no; expiry: local images until removed; storage: local disk.
- Env at create: `create-body`. Root exec: yes via default-root (images run as their own USER; root for python:3.12-slim). Files API: yes. Detached: ok.
- Private image pull: yes (whatever `docker login` on the router's machine can pull). Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.
- Runner-host audit 2026-12-05: detached ok (90 s), files ok, image ok.

### docker-cloud

Docker Sandboxes (cloud). Confidence: medium.

- Network: control `allowlist`, matches host, cidr4, port; set at create; deny-all yes; live update no; enforced outside. Experimental; account governance policy layered on top (deny wins).
- Prepare: `image`: any OCI image with /bin/sh.
- Env at create: `env-file` (create's `environment` is documented as non-secret metadata, so the adapter writes an env file). Root exec: yes via sudo (agent user has sudo). Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `ubuntu:24.04`: has bash, tar, gzip; lacks curl, git, python3.

### dory

Dory. Confidence: medium.

- Network: control `allowlist`; set at create; deny-all yes; live update yes (PUT /v1/computers/{id}/network (within 15 s)); enforced outside. Entry format (host vs CIDR) not stated in the SDK types.
- Prepare: `unknown`: a `setup` first-boot script exists; no snapshot call checked.
- Env at create: `create-body` (at most 64 entries and 32 KB; persists across stop/start). Root exec: yes via user-root (exec as user: root). Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### e2b

E2B. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /sandboxes/{sandboxID}/network (full replacement; omitted fields cleared)); enforced outside.
- Prepare: `snapshot-from-box` (also template-from-recipe): POST /sandboxes/{sandboxID}/snapshots (Sandbox.createSnapshot({mode: 'full'|'filesystem'})); Sandbox.create(snapshotID); keeps memory: yes; expiry: persists beyond the source sandbox; deleted explicitly (DELETE via /templates); snapshots are templates in the team namespace (team-slug/name:tag).
- Env at create: `create-body`. Root exec: yes via sudo (default user `user` has passwordless sudo; envd takes a `user` per call (root possible)). Files API: yes. Detached: unknown.
- Private image pull: yes (template build: Template().fromImage(image, {username, password}), fromAWSRegistry, fromGCPRegistry). Default image `base (E2B template)`: has bash, curl, git, tar, gzip, python3.
- Full-memory snapshots by default; filesystem-only mode cold-boots. Template builds (Template().fromImage().runCmd()) are the declarative alternative. Hostname rules match TLS SNI (443) and HTTP Host (80); a domain in allowOut opens the dnsServers (8.8.8.8 by default) unless dnsServers: [] is sent.

### eqvps

EQVPS Sandboxes. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `create-body` (at most 64 variables, 64 KB). Root exec: yes via default-root (commands run as root). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### exedev

exe.dev. Confidence: medium.

- Network: control `toggle`; set at create; deny-all yes; live update yes (`egress <vm> integrations|all`); enforced outside. 'integrations' mode reaches only exe.dev integrations attached to the VM.
- Prepare: `snapshot-from-box` (also image): `cp` copies a VM (the source VM must be kept).
- Env at create: `dropped`. Root exec: yes via sudo (VM user has sudo). Files API: no. Detached: unknown (exec cap 30 s).
- Private image pull: ?.
- Each /exec call is cut at 30 s, so setup over 30 s needs a detached process (unmeasured). `new` accepts --env and --setup-script, but the adapter passes neither (create env is dropped today). The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### fly

Fly.io Machines. Confidence: medium.

- Network: control `allowlist`, matches port; set at account; deny-all ?; live update no (app-level network_policies; machines must restart to apply); enforced outside. Protocol/port only, no destination host or CIDR.
- Prepare: `image`: Machines start from an image; no snapshot API used.
- Env at create: `create-body`. Root exec: yes via default-root (python:3.12-slim runs as root). Files API: no. Detached: unknown.
- Private image pull: ? (registry.fly.io images of the account; other private registries unverified). Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.
- Port-only, per app: `limited` only through the router path once the app is declared pre-locked (providers.fly.network.declared).

### freestyle

Freestyle. Confidence: medium.

- Network: control `allowlist`, matches cidr4, port, host, hostnames on 443; set at create; deny-all yes; live update yes (firewall.rules.create/delete (SDK) and the TLS rules API); enforced outside. Firewall block required at create; ports 25/465/587 always blocked.
- Prepare: `snapshot-from-box`: vm.snapshot() (memory and disk; VM running or paused); POST /v5/vms {snapshotId}; keeps memory: yes; new snapshots are private; usable as soon as the call resolves.
- Env at create: `dropped`. Root exec: yes via default-root (default user root (README writes /root); exec user configurable). Files API: yes. Detached: unknown.
- Private image pull: no (no OCI images: VMs boot from snapshots).
- CIDR and {public: true} firewall rules are native at create; hostname egress is a separate 'outbound TLS' rule set matched by SNI, whose exact API shape is unverified (docs page unreachable). The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### gke-agent-sandbox

GKE Agent Sandbox (Kubernetes agent-sandbox). Confidence: medium.

- Network: control `allowlist`, matches cidr4, cidr6, port; set at template; deny-all yes; live update no; enforced outside. One NetworkPolicy per SandboxTemplate, set by the cluster owner; FQDN rules need Dataplane V2.
- Prepare: `image`: SandboxTemplate pod image, warm pools.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### gmi

GMI Agentbox. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (POST /sandboxes/{id}/actions {action: 'update_egress_policy'}); enforced unknown. Egress_control must be set at create; 'configured policy is not proof it is enforced'.
- Prepare: `image`: templates ('Agents') built from a container image in the console or API; snapshots exist (free in early access).
- Env at create: `create-body`. Root exec: yes via user-root (executions take user 'root'). Files API: yes. Detached: unknown (exec cap 3600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### groundbox

Groundbox. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex ? depth ?; set at create; deny-all ?; live update yes (PATCH /sandboxes/{id} {allow_hosts, deny_hosts}); enforced outside.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: yes via user-root (user: root, or runner with passwordless sudo). Files API: yes. Detached: unknown.
- Private image pull: ?.

### hyperbrowser

Hyperbrowser Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /sandbox/{id}/network (partial patch)); enforced outside.
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### inngest

Inngest Sandboxes. Confidence: medium.

- Network: no egress control found.
- Prepare: `image`: the template names an image (no customImage capability declared).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 300 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### instabox

InstaBox. Confidence: medium.

- Network: control `allowlist`, matches host, cidr4; set at create; deny-all yes; live update yes (`instabox network <machine>` (REST route unverified)); enforced unknown.
- Prepare: `unknown`: templates exist; build path unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### instavm

InstaVM. Confidence: medium.

- Network: control `allowlist`, matches host, cidr4, hostnames on 80/443; set at create; deny-all yes; live update yes (POST /v1/egress/session/{id} or /v1/egress/vm/{id}); enforced unknown. Toggles for HTTP, HTTPS and package mirrors; no other ports.
- Prepare: `snapshot-from-box`: create takes snapshot_id (the adapter passes nativeTemplate); how snapshots are made unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### islo

Islo Machines. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, wildcard apex ? depth ?; set at create; deny-all yes; live update ? (rules on the gateway profile (shared by every sandbox on it)); enforced outside. Paid plans only; a gateway profile is referenced at create.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `ubuntu:22.04`: has bash, tar, gzip; lacks curl, git, python3.

### isorun

Isorun. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update ?; enforced outside.
- Prepare: `image`: any OCI image.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `node:22-slim`: has bash, tar, gzip; lacks curl, git, python3.

### keln

Keln Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, ip, cidr4; set at create; deny-all yes; live update yes (sandbox.update (replaces the policy)); enforced outside.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown (commands take a user option; root unverified). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### kosa8

kosa8 Cloud. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /v1/sandboxes/{id}/egress); enforced outside. Org default policy may be enforced as a ceiling.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### koyeb

Koyeb. Confidence: medium.

- Network: control `allowlist`, matches cidr4, cidr6, ip; set at create; deny-all yes; live update no (update_network_policy exists but redeploys the service (restarts the box)); enforced outside. Sandboxes are public preview on the paid Starter plan.
- Prepare: `snapshot-from-box` (also template-from-recipe, image): sandbox.snapshot(name, {snapshot_type: 'FULL'}); Sandbox.create({snapshot}) (instance_snapshot_id); Sandbox.template(name, image).file().run().build() runs the recipe on a throwaway builder sandbox, then snapshots it.
- Env at create: `create-body` (the adapter adds SANDBOX_SECRET; changing env redeploys the service). Root exec: unknown (default koyeb/sandbox image's user unverified; SANDBOX services can be privileged). Files API: yes. Detached: unknown.
- Private image pull: yes (registry_secret (a Koyeb registry secret name)).
- IP/CIDR only: hostnames can't be honoured natively (router path in phase 3). 'FULL' snapshots capture 'full state'; whether that includes memory is not stated.

### kubi

Kubi. Confidence: low.

- Network: control `force-proxy`; set at account; deny-all ?; live update no; enforced unknown. Dashboard-only per-screen upstream proxy (unverified).
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### lambda-microvm

AWS Lambda MicroVMs. Confidence: medium.

- Network: control `allowlist`, matches cidr4, port; set at account; deny-all ?; live update no; enforced outside. A VPC egress network connector (account resource) attached per MicroVM at RunMicrovm; per-sandbox rules need one connector per policy.
- Prepare: `image`: the MicroVM image (templates/aws-lambda-microvm, built ahead).
- Env at create: `create-body` (runHookPayload at most 16 KiB; the execd image applies it to every command). Root exec: yes via default-root (the router-built execd image sets no USER). Files API: yes. Detached: unknown.
- Private image pull: ?.
- Policy is a declared, account-level setup.

### langsmith

LangSmith Sandboxes. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, port, hostnames on configurable, wildcard apex ? depth ?; set at create; deny-all ?; live update yes (update proxy_config); enforced outside. Non-Enterprise orgs are on 'restricted egress' by default, which replaces the caller's access_control.
- Prepare: `unknown`: microVMs booted from snapshots; a snapshot-for-reuse call not checked.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### lightcone

Lightcone. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### lizard

Lizard. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, at most 50 entries, wildcard apex ? depth ?; set at create; deny-all yes; live update no; enforced unknown. Not with a container volume or snapshot.
- Prepare: `snapshot-from-box`: snapshots exist (create can't combine them with allowedHosts); API unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### machine0

machine0. Confidence: medium.

- Network: no egress control found (in-guest ufw only).
- Prepare: `unknown`: SUSPEND snapshots then deletes the instance; resume recreates the same VM.
- Env at create: `env-file`. Root exec: yes via sudo (full VM with sudo). Files API: no. Detached: unknown (exec cap 300 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### mandala

Mandala Computer. Confidence: high.

- Network: control `force-proxy`; set at create; deny-all ?; live update yes (PATCH computer egress_proxy (replaced whole)); enforced outside. All outbound TCP through one customer proxy; UDP and ICMP dropped.
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: yes via default-root (guest has root). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### maritime

Maritime. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PATCH sandbox {network}); enforced unknown.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 3600 s).
- Private image pull: ?.

### miosa

MIOSA. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex ? depth ?; set at after-create; deny-all yes; live update yes (PATCH /api/v1/egress/policies); enforced outside. Default is audit_only: the adapter must switch to enforce explicitly.
- Prepare: `snapshot-from-box`: template snapshots (policy state captured in them); API unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### modal

Modal. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, port, hostnames on configurable, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (Sandbox.setOutboundPolicy (allowTlsDecryption fixed at create)); enforced outside. Route-based OutboundPolicy, first match wins, must end with any() or any().block().
- Prepare: `snapshot-from-box` (also template-from-recipe): sandbox.snapshotFilesystem() -> Image (create later sandboxes from it); snapshotMemory(); keeps memory: no; Image.dockerfileCommands([...]).build(app) is the declarative path.
- Env at create: `create-body`. Root exec: yes via default-root (sandboxes run as root in gVisor). Files API: yes. Detached: unknown.
- Private image pull: yes (images.fromRegistry(tag, Secret), fromAwsEcr, fromGcpArtifactRegistry). Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.
- TLS routes match SNI (default tcp/443, ports configurable); IP routes by CIDR on any port.

### morph

Morph Cloud. Confidence: medium.

- Network: no egress control found.
- Prepare: `snapshot-from-box`: POST /instance/{id}/snapshot; start an instance from snapshot_id (memory included, branching); keeps memory: yes; the adapter already makes one base snapshot per image/size (POST /snapshot).
- Env at create: `dropped`. Root exec: yes via default-root (exec as root). Files API: no. Detached: unknown.
- Private image pull: no (boots from Morph images/snapshots, not OCI).
- No egress control: `limited` and `none` only through the router path, and only if the box can be locked to the proxy (it can't: root in a full VM). The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### mosaic

Mosaic Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, port, wildcard apex no depth ?; set at create; deny-all yes; live update yes (POST /v1/sandboxes/{id}/network); enforced outside.
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: unknown (default user mosaic; exec accepts a user). Files API: yes. Detached: unknown (exec cap 900 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### munito

Munito. Confidence: medium.

- Network: control `toggle`; set at create; deny-all yes; live update ?; enforced unknown.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 1800 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### namespace

Namespace. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, wildcard apex ? depth ?; set at create; deny-all yes; live update ? (UpdateEgressPolicy on a workspace policy tag (affects every instance using it)); enforced outside.
- Prepare: `image`: container image in the instance.
- Env at create: `create-body`. Root exec: unknown (depends on the image). Files API: no. Detached: unknown.
- Private image pull: ?. Default image `ubuntu:24.04`: has bash, tar, gzip; lacks curl, git, python3.

### nanite

SuperHQ Nanite. Confidence: low.

- Network: egress control unknown.
- Prepare: `none`: no image, size or TTL parameter.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### nirvana

Nirvana Labs Agent Sandboxes. Confidence: low.

- Network: egress control unknown.
- Prepare: `none`: no snapshots (per the adapter).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### nodus

Nodus Compute. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, hostnames on 80/443, at most 128 entries, wildcard apex ? depth ?; set at create; deny-all yes; live update no; enforced outside. Allowlist works only for HTTP(S) clients that honour proxy variables (no direct sockets); offering must report restrictedEgress.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: yes via default-root (images run as root unless they name a user). Files API: yes. Detached: unknown (exec cap 86400 s).
- Private image pull: ?.

### northflank

Northflank. Confidence: low.

- Network: control `allowlist`, matches host, ip, cidr4, port, hostnames on configurable; set at account; deny-all yes; live update yes (team-level network policy objects (POST/PATCH /v1/network-policies) selecting a per-sandbox tag); enforced outside. Docs place network policies on BYOC clusters; unverified on the managed cloud and the free Sandbox plan.
- Prepare: `image`: service from an external image (or a Northflank build service).
- Env at create: `create-body`. Root exec: yes via default-root (python:3.12-slim default runs as root). Files API: no. Detached: unknown.
- Private image pull: ? (registry credentials on the service (unverified)). Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.
- Per sandbox only by giving each service a unique tag and creating a policy for it. Moved to wave 2 until confirmed on the managed cloud.

### novita

Novita Agent Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host, ip, cidr4, hostnames on 80/443; set at create; deny-all yes; live update yes (SDK network update (allowOut/denyOut)); enforced unknown. Not on Novita's legacy domains.
- Prepare: `template-from-recipe`: E2B-style templates (size fixed by the template).
- Env at create: `create-body`. Root exec: unknown via sudo (E2B-style user with sudo (unverified)). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### oblien

Oblien. Confidence: medium.

- Network: control `allowlist`, matches host, cidr4, port, at most 50 entries; set at after-create; deny-all yes; live update yes (PATCH /v1/vms/{id}/network); enforced outside.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown (Docker images, typically root). Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### offstage

offstage cloud. Confidence: low.

- Network: no egress control found.
- Prepare: `none`.
- Env at create: `env-file` (appended to ~/.zprofile). Root exec: no (a non-admin macOS user on a shared Mac). Files API: yes. Detached: unknown (exec cap 1800 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### openci

openci (self-hosted). Confidence: low.

- Network: egress control unknown.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### openpond

OpenPond Sandboxes. Confidence: low.

- Network: egress control unknown.
- Prepare: `unknown`: untyped networkPolicy and snapshot replay exist; undocumented.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### openreward

OpenReward. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, hostnames on 80/443, wildcard apex no depth ?; set at create; deny-all yes; live update yes (POST /set_network); enforced outside. Older deployments ignore `network` and create an open sandbox.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: ?. Default image `python:3.11-slim`: has bash, tar, gzip, python3; lacks curl, git.

### opensandbox

OpenSandbox (self-hosted). Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, port, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT/PATCH /v1/sandboxes/{id}/networkpolicy); enforced outside. Self-hosted: needs the operator's [egress] mode and bridge networking; rejected with gVisor.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.

### orble

Orble. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex ? depth ?; set at after-create; deny-all ?; live update yes (PUT /v1/boxes/{box}/egress); enforced unknown. Pro plan.
- Prepare: `snapshot-from-box`: forks and snapshots (rules carry over); API unverified.
- Env at create: `env-file`. Root exec: yes via user-root (user: root or the sudo-capable agent user). Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### phron

Phron Sandboxes. Confidence: low.

- Network: control `unknown` (the E2B-compatible create refuses most network options; Phron's own egress policy API is not used).
- Prepare: `none`.
- Env at create: `create-body` (up to 64 KiB; kept only in the sandbox's memory, so lost on a restart from disk and not carried into saved templates). Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### pilldrops

PillDrops. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, at most 30 entries, wildcard apex no depth ?; set at create; deny-all ?; live update no; enforced outside. At most 20 domain and 10 address entries.
- Prepare: `unknown`: create takes files and setup commands.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### platinum

Platinum. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (POST /v1/sandboxes/{id}/network); enforced outside.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### primeintellect

Prime Intellect. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, port, hostnames on 80/443, at most 1024 entries, wildcard apex ? depth ?; set at create; deny-all ?; live update yes (PUT /api/v1/sandbox/{id}/egress-policy); enforced outside.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `python:3.11-slim`: has bash, tar, gzip, python3; lacks curl, git.

### prized

Prized Sandboxes. Confidence: low.

- Network: no egress control found.
- Prepare: `unknown`: Firecracker from a template; template building unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### promigence

Promigence. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, wildcard apex ? depth ?; set at create; deny-all yes; live update no (POST /v1/sandboxes/{id}/network can only cut egress to none); enforced outside.
- Prepare: `unknown`: runs start from a snapshot; making one unverified.
- Env at create: `env-file`. Root exec: unknown (sandbox_no_root exists for non-root snapshots). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### quave

Quave ONE. Confidence: medium.

- Network: control `allowlist`, matches cidr4, host; set at template; deny-all ?; live update no; enforced outside. Per immutable template revision.
- Prepare: `image`: template revision (image, size, timeouts).
- Env at create: `dropped`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 900 s).
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### quivvo

Quivvo. Confidence: medium.

- Network: no egress control found.
- Prepare: `snapshot-from-box`: machines.create takes snapshot and setup; API unverified.
- Env at create: `create-body`. Root exec: unknown (root assumed). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### railway

Railway Sandboxes. Confidence: high.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### rayrun

Rayrun. Confidence: medium.

- Network: control `allowlist`, matches host, cidr4; set at create; deny-all yes; live update no; enforced unknown.
- Prepare: `template-from-recipe`: /v1/builds (with its own egress allowlist).
- Env at create: `env-file`. Root exec: yes via default-root (root is the only user). Files API: no. Detached: unknown (exec cap 3600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### render

Render Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, hostnames on 443, wildcard apex ? depth ?; set at create; deny-all yes; live update no; enforced outside. Allow-list blocks all non-HTTPS traffic; Sandboxes public beta.
- Prepare: `snapshot-from-box` (also image): POST /sandboxes/{sandboxId}/snapshots {kind: 'filesystem'|'runtime'}; create with snapshotId or snapshotName; keeps memory: yes; expiry: lifetime after last use (resets on each create from it); 0 keeps it until deleted; default 'Render's snapshot lifetime'; runtime snapshots restore only to the same plan; a sandbox from a snapshot inherits its network policy unless overridden.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ? (imported OCI image builds (buildName); credentials unverified).
- No live network update (GET only on /sandboxes/{id}). Snapshots carry the network policy, so a prepared artifact built under a setup network must be created with the runtime networkPolicy override.

### runloop

Runloop. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, cidr4, port, wildcard apex ? depth ?; set at create; deny-all yes; live update ? (network policies are updatable objects (POST /v1/network-policies/{id}); whether a running devbox picks up a change is unverified); enforced outside. Policy objects made first and referenced by launch_parameters.network_policy_id; 100 policies per account by default. Provider winding down: api.runloop.ai stopped resolving 2026-11-21, adapter off by default.
- Prepare: `snapshot-from-box` (also template-from-recipe): devboxes.snapshotDisk(id) / snapshotDiskAsync; create with snapshot_id; keeps memory: no; blueprints (Dockerfile recipes) are the declarative path.
- Env at create: `create-body`. Root exec: yes via user-root (devbox user set by launch_parameters.user_parameters (root possible)). Files API: yes. Detached: unknown.
- Private image pull: ?.
- Off by default (offByDefault): the API host stopped resolving. Kept for completeness, not in any wave.

### runta

Runta. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, wildcard apex no depth ?; set at create; deny-all ?; live update yes (PATCH /v2/runtimes/{id}?expected_revision=N {egress_policy}); enforced outside.
- Prepare: `unknown`: checkpoints exist; reuse across runtimes unverified.
- Env at create: `create-body` (names starting RUNTA_ are reserved). Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### runtime

Runtime Cloud. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, cidr6, port, hostnames on configurable, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (PUT /v2/sandboxes/{id}/network); enforced outside.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: yes via user-root (user runtime with passwordless sudo, or root). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### saas-sandbox

Sandbox as a Service. Confidence: medium.

- Network: no egress control found.
- Prepare: `snapshot-from-box`: create takes snapshot_id; making one unverified.
- Env at create: `dropped`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### sandbox0

Sandbox0. Confidence: high.

- Network: control `allowlist`, matches host, cidr4, port; set at create; deny-all yes; live update yes (PUT /api/v1/sandboxes/{id}/network); enforced outside.
- Prepare: `template-from-recipe`: every sandbox is claimed from a template (spec.network can live there too).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 300 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### sandboxer

Sandboxer. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: templates with setupScript.
- Env at create: `create-body`. Root exec: yes via sudo (user with passwordless sudo). Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### smol

smol cloud. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex no depth ?; set at create; deny-all yes; live update yes (running machine takes a new allow list at once; switching to/from allow-all needs a stop); enforced outside. Host names are resolved and enforced at DNS inside the machine, so CIDR entries are the stronger form.
- Prepare: `image`: OCI images.
- Env at create: `create-body`. Root exec: yes via default-root (exec as root by default). Files API: yes. Detached: unknown.
- Private image pull: ?. Default image `ubuntu:24.04`: has bash, tar, gzip; lacks curl, git, python3.

### solari

Solari Sandboxes. Confidence: medium.

- Network: control `toggle`; set at create; deny-all yes; live update no; enforced unknown.
- Prepare: `unknown`: started from a memory snapshot; custom snapshots unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### sprites

Fly Sprites. Confidence: medium.

- Network: control `allowlist`, matches host; set at after-create; deny-all yes; live update yes (POST /v1/sprites/{name}/policy/network (updateNetworkPolicy)); enforced outside. Raw IPs blocked unless resolved from an allowed domain; private IPs always blocked.
- Prepare: `none`: checkpoints (createCheckpoint/restore) restore the same sprite; no create-from-checkpoint in @fly/sprites 0.3.0.
- Env at create: `create-body`. Root exec: unknown via sudo (base image user has sudo per earlier research (unverified)). Files API: yes. Detached: unknown.
- Private image pull: no (no OCI images).
- Policy set after create, so bring-up applies and confirms it before anything runs. Checkpoints can't seed a new sprite, so preparation is not available.

### stateset

StateSet Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, hostnames on 80/443, wildcard apex ? depth ?; set at create; deny-all ?; live update yes (PATCH /sandbox/{id}/egress); enforced outside. Per-sandbox override can only narrow the org policy.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 600 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### superserve

Superserve. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, ip, cidr4, wildcard apex no depth any; set at create; deny-all yes; live update yes (PATCH (Sandbox.update; 409 while paused)); enforced outside.
- Prepare: `unknown`.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### tama

tama. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: MachineSpec has a template; stopping snapshots the machine.
- Env at create: `create-body`. Root exec: unknown (VM; root likely). Files API: no. Detached: unknown.
- Private image pull: ?.

### tangle

Tangle Sandbox. Confidence: medium.

- Network: control `allowlist`, matches host; set at create; deny-all yes; live update yes (box.egress.update() (native API)); enforced outside. The E2B-compatible route the adapter uses takes only allow_internet_access.
- Prepare: `template-from-recipe`: E2B-compatible templates (templateID).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### tencent

Tencent Cloud Agent Sandbox. Confidence: low.

- Network: control `toggle`, matches cidr4, port; set at template; deny-all yes; live update no; enforced outside. Per sandbox tool: SANDBOX (no network), PUBLIC, or VPC with security groups.
- Prepare: `image`: the sandbox tool (console or CreateSandboxTool) fixes image and size.
- Env at create: `create-body`. Root exec: unknown via sudo (E2B-style user (unverified)). Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### tenki

Luxor Agent Cloud (was Tenki). Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, port, wildcard apex no depth one; set at create; deny-all yes; live update no (named workspace policies are pinned at create; later edits don't change a session); enforced outside. '*.' is one label, '**.' any depth; workspaces that never bought credits get RESTRICTED network and allowCidrs is rejected.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ?.

### tensorlake

Tensorlake. Confidence: high.

- Network: control `allowlist`, matches host, ip, cidr4; set at create; deny-all yes; live update yes (PATCH /sandboxes/{id} {network} (atomic swap; null clears)); enforced outside.
- Prepare: `snapshot-from-box` (also template-from-recipe): POST snapshot (createSnapshot(sandboxId, snapshotType)) / sandbox.checkpoint({checkpointType: 'memory'|'filesystem'}); create from snapshotId; keeps memory: yes; storage: snapshot storage is billed (snapshotStorage in the usage model); rate not in the SDK.
- Env at create: `env-file`. Root exec: yes via sudo (default images run as tl-user with passwordless sudo). Files API: yes. Detached: unknown.
- Private image pull: ?.
- Create takes no env: the adapter writes an env file. Filesystem snapshots are recommended for image builds (cold boot).

### thunder

Thunder Compute. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, hostnames on 443, wildcard apex no depth ?; set at create; deny-all yes; live update yes (PUT/POST /sandboxes/{id}/network-policy (waits for the generation)); enforced outside. Sandbox access gated by sales.
- Prepare: `image`: OCI images (customImage).
- Env at create: `create-body`. Root exec: yes via default-root (root over SSH in VM mode). Files API: no. Detached: unknown.
- Private image pull: ?.

### together

Together Code Sandbox. Confidence: medium.

- Network: no egress control found.
- Prepare: `snapshot-from-box` (also template-from-recipe): termination_policy snapshot (aliased sandbox:<id>, boots later sandboxes); snapshots also built from an image by the image builder; keeps memory: yes.
- Env at create: `dropped`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: ? (the image builder pulls `FROM <image>`; private registries unverified). Default image `python:3.12-slim`: has bash, tar, gzip, python3; lacks curl, git.
- network_policy covers inbound only ('Outbound rules are not supported yet'). The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### upstash

Upstash Box. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, wildcard apex no depth ?; set at create; deny-all yes; live update no (box.updateNetworkPolicy exists for regular boxes but not for EphemeralBox, which the adapter creates (ephemeral: true)); enforced outside. Developer preview.
- Prepare: `snapshot-from-box`: box.snapshot({name}); Box.fromSnapshot / EphemeralBox.fromSnapshot(snapshotId, config); keeps memory: no; expiry: independent of the source box; kept until deleted; storage: $0.10 per GB-month on pay-as-you-go; not charged on the free plan; a restored box does not inherit the network policy, init command or keep-alive: pass them on restore.
- Env at create: `create-body`. Root exec: yes via sudo (docs run `sudo apt-get install`). Files API: yes. Detached: unknown.
- Private image pull: no (runtimes only (node, python, golang, ruby, rust)).
- Network policy is not carried into a snapshot, which suits preparation: the runtime policy is passed on restore.

### vercel

Vercel Sandbox. Confidence: high.

- Network: control `allowlist`, matches host, wildcard, cidr4, hostnames on 443, wildcard apex ? depth ?; set at create; deny-all yes; live update yes (Sandbox.updateNetworkPolicy (POST /v2/sandboxes/sessions/{sessionId}/network-policy)); enforced outside. All firewall features on Hobby since 2026-08-05; deny-all also blocks DNS; domain rules admit TLS by SNI only (plain HTTP blocked).
- Prepare: `snapshot-from-box`: sandbox.snapshot({expiration}) (stops the sandbox); Sandbox.createFromSnapshot; keeps memory: no; expiry: per snapshot `expiration` ms or sandbox snapshotExpiration; 0 = never; keepLastSnapshots 1-10 per sandbox.
- Env at create: `create-body`. Root exec: yes via sudo (runCommand({sudo: true}); default user vercel-sandbox). Files API: yes. Detached: unknown.
- Private image pull: yes (Vercel Container Registry images scoped to the project (or shared from another project) only).
- Snapshotting stops the source sandbox, which fits box-then-snapshot builds.

### vers

Vers. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: VM branching exists; not checked.
- Env at create: `dropped`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).
- The adapter neither sends spec.env at create nor replays it per exec, so create-time env is lost today (fix in phase 1).

### voidrun

VoidRun. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`: idle snapshots (memory and disk) wake the same sandbox only.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown (exec cap 300 s).
- Private image pull: no (no customImage capability: starts from provider templates only).

### volcengine

Volcengine AgentKit Sandbox. Confidence: low.

- Network: control `toggle`, matches cidr4, port; set at template; deny-all no; live update no; enforced outside. Per template: public on/off, or a VPC; both can't be off.
- Prepare: `image`: the AgentKit template fixes image and size.
- Env at create: `create-body`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### watasu

Watasu Sandboxes. Confidence: medium.

- Network: control `allowlist`, matches host, ip, cidr4, port; set at create; deny-all yes; live update yes (PUT /sandboxes/{id}/network (atomic replace)); enforced unknown.
- Prepare: `unknown`: reusable templates; building them unverified.
- Env at create: `create-body`. Root exec: unknown. Files API: no. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### workpaper

Workpaper. Confidence: low.

- Network: control `allowlist`, matches host, port; set at create; deny-all ?; live update no; enforced outside. Vault computers only, on an operator-enabled deployment.
- Prepare: `unknown`: templateID.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### zipbox

Zipbox. Confidence: low.

- Network: egress control unknown.
- Prepare: `none`: claim body is {name, tier}.
- Env at create: `env-file`. Root exec: unknown. Files API: yes. Detached: unknown.
- Private image pull: no (no customImage capability: starts from provider templates only).

### zode

Zode. Confidence: medium.

- Network: no egress control found.
- Prepare: `unknown`.
- Env at create: `env-file`. Root exec: unknown. Files API: no. Detached: unknown (exec cap 55 s).
- Private image pull: no (no customImage capability: starts from provider templates only).
