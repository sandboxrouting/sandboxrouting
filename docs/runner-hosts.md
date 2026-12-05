# Runner hosts: which providers can host a pipeline job

A code hub that runs its pipeline jobs through this router (`docs/hub-pipelines-plan.md`) rents one sandbox per
job, starts its **runner** in it detached, and leaves it alone for up to six hours while the runner talks to the
hub. Not every provider can host that. `sbr check --runner-host` finds out, per provider, on the operator's own
keys, and this page keeps what it found.

**A row here is a measurement, not a promise.** Providers change their images, networks and limits without
notice. Run the audit again before relying on a row older than a month, and before adding a provider to a hub's
allowlist.

## What the audit checks, and why a job needs it

One sandbox per provider, five steps. Each step passes or fails on its own: a provider that fails one still says
how it did on the others.

| Step | What it does | Why a job needs it |
| --- | --- | --- |
| `image` | Creates the sandbox with `--image` (default `debian:stable-slim`) and runs `cat /etc/os-release`. For a distribution's own image (`debian`, `ubuntu`, `alpine`, `fedora`, ...) the `ID` (or `ID_LIKE`) must be that distribution's; for any other image the step reports what it saw. | Jobs run in an image with their toolchain. A provider that ignores the image and starts its own runs the job in the wrong system. |
| `detached` | Starts `sleep 600` under `setsid` with all three standard streams closed and prints its process id; a second exec checks it with `kill -0`; then, after `--hold` seconds (default 90) with no exec open, a third `kill -0`. | The hub starts its runner the same way and then makes no exec for the length of the job. Some providers end everything a command leaves running when it returns, or when no exec is open. |
| `reach` | For each `--reach` URL (default `https://example.com`), fetches it with `curl`, else `wget`, and requires a 2xx or 3xx. Reports the tool used, or that the image had neither. | The runner dials the hub over HTTPS, downloads itself if the image lacks it, and builds fetch packages. |
| `files` | Writes a 40-byte file through the file API under a folder that does not exist yet, then reads it with `cat` from an exec, as the exec's user. | The hub hands the runner its single-use secret as a file (`PUT .../files?path=/tmp/lig-runner-<uuid>/secret`), and the runner reads it as the exec's user. |
| `life` | Asks for `timeoutSec` 22,500 (6 h 15 min: the hub's default job limit plus 15 minutes) and reports what the sandbox's record says it was granted (`expiresAt` minus `createdAt`). It doesn't wait for it. Where the adapter declares a lower maximum, or a free tier caps the lifetime, the audit asks for that instead, so the other steps still run, and `life` fails with the number. | A job longer than the sandbox's life is cut off. |

The sandbox is killed in every outcome, including when a step throws. A provider that can't run a custom image
(no `customImage` capability) is reported as `skip`, and no sandbox is created for it.

## Running it

```sh
# Every configured provider with free capacity (the same choice as `sbr check`):
sbr check --runner-host --image buildpack-deps:stable-curl

# Named providers, paid or not (naming one is consent to use it for this one check):
sbr check --runner-host --provider modal --provider vercel --image buildpack-deps:stable-curl

# The hub's own URL and the registries its builds use, a longer hold, machine-readable:
sbr check --runner-host --provider modal --image <the hub's runner image> \
  --reach https://hub.example.com/healthz --reach https://registry.npmjs.org/ --hold 300 --json
```

Use an image with `curl` or `wget`: `debian:stable-slim`, the default the plan chose, has neither, so its `reach`
fails with "the image has neither curl nor wget" on every provider. `buildpack-deps:stable-curl` is Debian stable
with `curl` and CA certificates. Once the hub publishes its default runner image, use that, and this page will
name it.

Each provider prints one line as it finishes. This is `--provider e2b --provider docker` on 2026-12-05, on a
machine whose containers have no direct internet access:

```text
skip  e2b            microvm       -  cannot run a custom image (no customImage capability)
FAIL  docker         container  0.3s  reach: https://example.com: curl got no answer: curl: (6) Could not resolve host: example.com
```

A provider that passes prints `ok    <provider> <isolation> <seconds>s  image, detached, reach, files, life (<granted> s)`.

The columns are the result, the provider, its isolation (as declared, or as `providers.<id>.isolation` in the
router's config sets it), and the seconds from asking for the sandbox to the first exec's answer. A `FAIL` names
every failed step with the provider's own words.

With `--json` the lines go to stderr and stdout gets one array (the same run, its `docker` entry):

```json
[
  {
    "provider": "docker",
    "outcome": "fail",
    "isolation": "container",
    "steps": {
      "image": { "status": "ok", "detail": "Debian GNU/Linux 13 (trixie) (buildpack-deps:stable-curl is not a distribution's own image, so not compared)" },
      "detached": { "status": "ok", "detail": "process 23 lived 90 s with no exec open" },
      "reach": { "status": "fail", "error": "https://example.com: curl got no answer: curl: (6) Could not resolve host: example.com" },
      "files": { "status": "ok", "detail": "40 bytes under a new folder, read by root" },
      "life": { "status": "ok", "detail": "granted 22500 s" }
    },
    "createSeconds": 0.3,
    "grantedTimeoutSec": 22500,
    "error": "reach: https://example.com: curl got no answer: curl: (6) Could not resolve host: example.com"
  }
]
```

`outcome` is `ok` (every step passed), `fail` or `skip`. A step's `status` is `ok`, `fail`, `skip`, or `not run`
(the create failed, so `image` holds the create's error and nothing else ran). `createSeconds` and
`grantedTimeoutSec` are absent when the step that measures them didn't get that far.

The exit code is 1 when a provider named with `--provider` failed, else 0: a survey of every configured
provider reports its failures without failing.

## From the audit to the hub's allowlist

The hub limits its jobs to the providers in `CGS_PIPELINES_PROVIDERS` (its plan, `docs/plans/pipelines-hub.md`
in Jccorzo/cgs, defines the variable and its format). The providers to put there are the ones whose `outcome` is
`ok`, run with the hub's image, the hub's URL in `--reach`, and on the router the hub will use:

```sh
sbr check --runner-host --image <the hub's runner image> --reach https://<the hub>/ --json 2>/dev/null \
  | jq -r '[.[] | select(.outcome == "ok") | .provider] | join(",")'
```

Then:

- Leave out a provider whose isolation is weaker than the hub's `minIsolation` (the hub proposes `gvisor`); the
  router would skip it anyway.
- A provider that fails only `life` can host jobs shorter than `grantedTimeoutSec` minus 15 minutes. Allow it
  only if the hub caps those jobs, or leave it out.
- A provider that fails `detached` can't host a runner as the hub starts it today. A foreground mode, where the
  hub holds an exec open for the whole job, is in the plan's Later.
- A `reach` failure on `example.com` but not on the hub's URL (or the reverse) is a provider with an egress
  allowlist: check which hosts a build needs.
- Write the date next to the list, and rerun the audit before it is a month old.

## Results

Measured rows carry the date and where they were run. Everything else is **not measured**: nobody has run the
audit on it with keys yet. To fill a row, run the command in its row on a router that has that provider's keys,
and replace the row with the line it printed, the date and the image.

"Declared" columns come from the adapter (`ProviderInfo`), not from a measurement. A declared maximum under
22,500 s means `life` will fail on it; a free-tier cap applies only while the router runs it on the free tier.

### Providers that can run an image (`customImage`)

| Provider | Isolation (declared) | Max life (declared) | Result | Date | Command |
| --- | --- | --- | --- | --- | --- |
| `archil` (Archil Sandboxes) | microvm | 86,400 s; free tier 1,800 s | not measured |  | `sbr check --runner-host --provider archil --image buildpack-deps:stable-curl` |
| `baseten` (Baseten Sandboxes) | unknown | none declared | not measured |  | `sbr check --runner-host --provider baseten --image buildpack-deps:stable-curl` |
| `beam` (Beam) | container | none declared | not measured |  | `sbr check --runner-host --provider beam --image buildpack-deps:stable-curl` |
| `blaxel` (Blaxel) | microvm | 2,592,000 s; free tier 604,800 s | not measured |  | `sbr check --runner-host --provider blaxel --image buildpack-deps:stable-curl` |
| `boxd` (boxd) | microvm | none declared | not measured |  | `sbr check --runner-host --provider boxd --image buildpack-deps:stable-curl` |
| `boxlite` (BoxLite Cloud) | microvm | none declared | not measured |  | `sbr check --runner-host --provider boxlite --image buildpack-deps:stable-curl` |
| `briq` (briq) | microvm | none declared | not measured |  | `sbr check --runner-host --provider briq --image buildpack-deps:stable-curl` |
| `cathedral` (Cathedral) | container | 86,400 s | not measured |  | `sbr check --runner-host --provider cathedral --image buildpack-deps:stable-curl` |
| `celesto` (Celesto) | microvm | none declared | not measured |  | `sbr check --runner-host --provider celesto --image buildpack-deps:stable-curl` |
| `chalk` (Chalk Sandboxes) | container | none declared | not measured |  | `sbr check --runner-host --provider chalk --image buildpack-deps:stable-curl` |
| `daytona` (Daytona) | container | none declared | not measured |  | `sbr check --runner-host --provider daytona --image buildpack-deps:stable-curl` |
| `docker` (Local Docker) | container | none declared | `FAIL reach`, on a cloud session's container with no direct internet access: image `ok` (Debian 13), detached `ok` (90 s), files `ok`, life `ok` (22,500 s); `reach` failed with `curl: (6) Could not resolve host: example.com`, a fact of that machine, not of Docker. With `alpine:3.20` (hold 10 s) `reach` failed the same way (`wget: bad address`); with `debian:stable-slim`, `reach` found neither curl nor wget. Run it on the router's own machine for a row that holds there. | 2026-12-05 | `sbr check --runner-host --provider docker --image buildpack-deps:stable-curl` |
| `docker-cloud` (Docker Sandboxes (cloud)) | microvm | 86,400 s; free tier 86,400 s | not measured |  | `sbr check --runner-host --provider docker-cloud --image buildpack-deps:stable-curl` |
| `exedev` (exe.dev) | vm | none declared | not measured |  | `sbr check --runner-host --provider exedev --image buildpack-deps:stable-curl` |
| `fly` (Fly.io Machines) | microvm | none declared | not measured |  | `sbr check --runner-host --provider fly --image buildpack-deps:stable-curl` |
| `groundbox` (Groundbox) | microvm | 2,592,000 s; free tier 3,600 s | not measured |  | `sbr check --runner-host --provider groundbox --image buildpack-deps:stable-curl` |
| `islo` (Islo Machines) | microvm | none declared | not measured |  | `sbr check --runner-host --provider islo --image buildpack-deps:stable-curl` |
| `isorun` (Isorun) | microvm | none declared | not measured |  | `sbr check --runner-host --provider isorun --image buildpack-deps:stable-curl` |
| `kosa8` (kosa8 Cloud) | microvm | 7,776,000 s | not measured |  | `sbr check --runner-host --provider kosa8 --image buildpack-deps:stable-curl` |
| `koyeb` (Koyeb) | microvm | 86,400 s | not measured |  | `sbr check --runner-host --provider koyeb --image buildpack-deps:stable-curl` |
| `maritime` (Maritime) | microvm | 86,400 s | not measured |  | `sbr check --runner-host --provider maritime --image buildpack-deps:stable-curl` |
| `modal` (Modal) | gvisor | 86,400 s; free tier 86,400 s | not measured |  | `sbr check --runner-host --provider modal --image buildpack-deps:stable-curl` |
| `namespace` (Namespace) | microvm | 10,800 s | not measured |  | `sbr check --runner-host --provider namespace --image buildpack-deps:stable-curl` |
| `nirvana` (Nirvana Labs Agent Sandboxes) | container | none declared | not measured |  | `sbr check --runner-host --provider nirvana --image buildpack-deps:stable-curl` |
| `nodus` (Nodus Compute) | gvisor | 2,592,000 s | not measured |  | `sbr check --runner-host --provider nodus --image buildpack-deps:stable-curl` |
| `northflank` (Northflank) | container | none declared | not measured |  | `sbr check --runner-host --provider northflank --image buildpack-deps:stable-curl` |
| `openci` (openci (self-hosted)) | unknown | none declared | not measured |  | `sbr check --runner-host --provider openci --image buildpack-deps:stable-curl` |
| `openreward` (OpenReward) | container | none declared | not measured |  | `sbr check --runner-host --provider openreward --image buildpack-deps:stable-curl` |
| `opensandbox` (OpenSandbox (self-hosted)) | container | none declared | not measured |  | `sbr check --runner-host --provider opensandbox --image buildpack-deps:stable-curl` |
| `platinum` (Platinum) | microvm | none declared | not measured |  | `sbr check --runner-host --provider platinum --image buildpack-deps:stable-curl` |
| `primeintellect` (Prime Intellect) | microvm | none declared | not measured |  | `sbr check --runner-host --provider primeintellect --image buildpack-deps:stable-curl` |
| `smol` (smol cloud) | microvm | none declared | not measured |  | `sbr check --runner-host --provider smol --image buildpack-deps:stable-curl` |
| `tama` (tama) | vm | none declared | not measured |  | `sbr check --runner-host --provider tama --image buildpack-deps:stable-curl` |
| `tenki` (Luxor Agent Cloud (was Tenki)) | microvm | none declared | not measured |  | `sbr check --runner-host --provider tenki --image buildpack-deps:stable-curl` |
| `thunder` (Thunder Compute) | microvm | none declared | not measured |  | `sbr check --runner-host --provider thunder --image buildpack-deps:stable-curl` |
| `together` (Together Code Sandbox) | microvm | none declared | not measured |  | `sbr check --runner-host --provider together --image buildpack-deps:stable-curl` |
| `vercel` (Vercel Sandbox) | microvm | 18,000 s; free tier 2,700 s | not measured |  | `sbr check --runner-host --provider vercel --image buildpack-deps:stable-curl` |

### Providers that can't (no `customImage`)

The audit reports these as `skip` without creating a sandbox. They can host a job only from a provider-native
template with the runner in it, which the hub doesn't use today. Listed so the page names every provider.

| Provider | Isolation (declared) | Max life (declared) | Result |
| --- | --- | --- | --- |
| `agent37` (Agent37) | gvisor | none declared | not measured (`skip`: no customImage) |
| `agental` (agental) | vm | 86,400 s; free tier 86,400 s | not measured (`skip`: no customImage) |
| `agentbay` (Alibaba Cloud AgentBay) | unknown | none declared | not measured (`skip`: no customImage) |
| `azure-sandboxes` (Azure Container Apps Sandboxes) | microvm | none declared | not measured (`skip`: no customImage) |
| `boat` (Boat) | vm | free tier 7,200 s | not measured (`skip`: no customImage) |
| `boxcompute` (BoxCompute) | vm | none declared | not measured (`skip`: no customImage) |
| `buddy` (Buddy Sandboxes) | vm | none declared | not measured (`skip`: no customImage) |
| `cloudflare` (Cloudflare Sandbox) | container | none declared | not measured (`skip`: no customImage) |
| `cloudrun` (Google Cloud Run sandboxes) | gvisor | none declared | not measured (`skip`: no customImage) |
| `createos` (CreateOS Sandbox) | microvm | none declared | not measured (`skip`: no customImage) |
| `cyqle` (Cyqle) | unknown | free tier 3,600 s | not measured (`skip`: no customImage) |
| `dedalus` (Dedalus Machines) | microvm | none declared | not measured (`skip`: no customImage) |
| `depot` (Depot Sandboxes) | microvm | 86,400 s | not measured (`skip`: no customImage) |
| `digitalocean` (DigitalOcean Harness Runtime) | microvm | none declared | not measured (`skip`: no customImage) |
| `dory` (Dory) | vm | 2,592,000 s | not measured (`skip`: no customImage) |
| `e2b` (E2B) | microvm | 86,400 s; free tier 3,600 s | not measured (`skip`: no customImage) |
| `eqvps` (EQVPS Sandboxes) | microvm | 86,400 s | not measured (`skip`: no customImage) |
| `freestyle` (Freestyle) | microvm | none declared | not measured (`skip`: no customImage) |
| `gke-agent-sandbox` (GKE Agent Sandbox (Kubernetes agent-sandbox)) | container | none declared | not measured (`skip`: no customImage) |
| `gmi` (GMI Agentbox) | unknown | 86,400 s | not measured (`skip`: no customImage) |
| `hyperbrowser` (Hyperbrowser Sandboxes) | microvm | 86,400 s | not measured (`skip`: no customImage) |
| `inngest` (Inngest Sandboxes) | microvm | 3,600 s; free tier 3,600 s | not measured (`skip`: no customImage) |
| `instabox` (InstaBox) | microvm | 86,400 s; free tier 28,800 s | not measured (`skip`: no customImage) |
| `instavm` (InstaVM) | microvm | none declared | not measured (`skip`: no customImage) |
| `keln` (Keln Sandboxes) | microvm | 86,400 s | not measured (`skip`: no customImage) |
| `kubi` (Kubi) | vm | 2,592,000 s | not measured (`skip`: no customImage) |
| `lambda-microvm` (AWS Lambda MicroVMs) | microvm | 28,800 s | not measured (`skip`: no customImage) |
| `langsmith` (LangSmith Sandboxes) | microvm | none declared | not measured (`skip`: no customImage) |
| `lightcone` (Lightcone) | vm | none declared | not measured (`skip`: no customImage) |
| `lizard` (Lizard) | microvm | free tier 3,600 s | not measured (`skip`: no customImage) |
| `machine0` (machine0) | vm | none declared | not measured (`skip`: no customImage) |
| `mandala` (Mandala Computer) | vm | none declared | not measured (`skip`: no customImage) |
| `miosa` (MIOSA) | microvm | none declared | not measured (`skip`: no customImage) |
| `morph` (Morph Cloud) | vm | none declared | not measured (`skip`: no customImage) |
| `mosaic` (Mosaic Sandbox) | microvm | none declared | not measured (`skip`: no customImage) |
| `munito` (Munito) | microvm | 86,400 s; free tier 7,200 s | not measured (`skip`: no customImage) |
| `nanite` (SuperHQ Nanite) | microvm | none declared | not measured (`skip`: no customImage) |
| `novita` (Novita Agent Sandbox) | unknown | 10,800 s; free tier 3,600 s | not measured (`skip`: no customImage) |
| `oblien` (Oblien) | microvm | none declared | not measured (`skip`: no customImage) |
| `offstage` (offstage cloud) | container | 86,400 s | not measured (`skip`: no customImage; runs macOS) |
| `openpond` (OpenPond Sandboxes) | unknown | none declared | not measured (`skip`: no customImage) |
| `orble` (Orble) | vm | none declared | not measured (`skip`: no customImage) |
| `pilldrops` (PillDrops) | container | 86,400 s; free tier 14,400 s | not measured (`skip`: no customImage) |
| `prized` (Prized Sandboxes) | microvm | 604,800 s; free tier 3,600 s | not measured (`skip`: no customImage) |
| `promigence` (Promigence) | unknown | 2,592,000 s; free tier 3,600 s | not measured (`skip`: no customImage) |
| `quave` (Quave ONE) | gvisor | 604,800 s | not measured (`skip`: no customImage) |
| `quivvo` (Quivvo) | microvm | none declared | not measured (`skip`: no customImage) |
| `railway` (Railway Sandboxes) | vm | none declared | not measured (`skip`: no customImage) |
| `rayrun` (Rayrun) | microvm | none declared | not measured (`skip`: no customImage) |
| `render` (Render Sandboxes) | microvm | 2,592,000 s | not measured (`skip`: no customImage) |
| `runloop` (Runloop) | vm | 172,800 s; free tier 172,800 s | not measured (`skip`: no customImage; off by default) |
| `runta` (Runta) | unknown | 2,147,483,647 s | not measured (`skip`: no customImage) |
| `runtime` (Runtime Cloud) | microvm | none declared | not measured (`skip`: no customImage) |
| `saas-sandbox` (Sandbox as a Service) | vm | 86,400 s; free tier 86,400 s | not measured (`skip`: no customImage) |
| `sandbox0` (Sandbox0) | gvisor | none declared | not measured (`skip`: no customImage) |
| `sandboxer` (Sandboxer) | microvm | none declared | not measured (`skip`: no customImage) |
| `solari` (Solari Sandboxes) | microvm | free tier 3,600 s | not measured (`skip`: no customImage) |
| `sprites` (Fly Sprites) | microvm | none declared | not measured (`skip`: no customImage) |
| `stateset` (StateSet Sandbox) | gvisor | 86,400 s; free tier 2,700 s | not measured (`skip`: no customImage) |
| `superserve` (Superserve) | microvm | 604,800 s | not measured (`skip`: no customImage) |
| `tangle` (Tangle Sandbox) | container | none declared | not measured (`skip`: no customImage) |
| `tencent` (Tencent Cloud Agent Sandbox) | microvm | none declared | not measured (`skip`: no customImage) |
| `tensorlake` (Tensorlake) | microvm | free tier 3,600 s | not measured (`skip`: no customImage) |
| `upstash` (Upstash Box) | container | 259,200 s | not measured (`skip`: no customImage) |
| `vers` (Vers) | vm | none declared | not measured (`skip`: no customImage) |
| `voidrun` (VoidRun) | microvm | none declared | not measured (`skip`: no customImage) |
| `volcengine` (Volcengine AgentKit Sandbox) | microvm | none declared | not measured (`skip`: no customImage) |
| `watasu` (Watasu Sandboxes) | unknown | 86,400 s; free tier 86,400 s | not measured (`skip`: no customImage) |
| `workpaper` (Workpaper) | vm | none declared | not measured (`skip`: no customImage) |
| `zipbox` (Zipbox) | unknown | none declared | not measured (`skip`: no customImage) |
| `zode` (Zode) | microvm | none declared | not measured (`skip`: no customImage) |
