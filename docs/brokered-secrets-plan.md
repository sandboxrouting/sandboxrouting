# Brokered secrets: keeping keys out of the sandbox

Status: first slice built (2026-12-04), see [Built so far](#built-so-far); the rest is plan. User
docs: [brokered-secrets.md](brokered-secrets.md). The provider research behind it is in
[brokered-secrets-providers.md](brokered-secrets-providers.md) (one section per provider) and
[brokered-secrets-providers.json](brokered-secrets-providers.json) (the same data, for code).

Today a secret given to a sandbox (`env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" }`) is
resolved by the router and put into the sandbox's environment, where any code in the box, the agent
included, can read it and send it anywhere ([1password.md#security](1password.md#security)). The
[1Password plan](1password-plan.md#6-out-of-scope-worth-noting) left the fix out of scope:
*broker* the secret instead of injecting it. The box gets a placeholder; something outside the box
swaps in the real value on requests to the hosts the secret is meant for.

Brokering is **opt-in**. We encourage it for sandboxes and make it the easy path, but each user
decides; injecting secrets as today keeps working.

This plan covers who does the swap (the provider, or a proxy the router runs), how the router makes
sure the box can't get around it, what each of the 108 providers supports, and the order to build
it in.

- [1. What we found](#1-what-we-found)
- [2. The threat model](#2-the-threat-model)
- [3. Design](#3-design)
- [4. Verifying it: the canary](#4-verifying-it-the-canary)
- [5. Phases](#5-phases)
- [6. Cost and operations](#6-cost-and-operations)
- [7. Decisions](#7-decisions)
- [8. Provider waves](#8-provider-waves)

---

## 1. What we found

The idea we started from: the router runs a proxy (on its own server or on the hosted router) where
`op://` is resolved. The sandbox gets `HTTPS_PROXY` pointing at it and trusts its CA. The provider's
egress firewall allows only the proxy's host, so code can't skip the proxy. Three cases per
provider: (1) it already injects credentials, and the router uses that; (2) it has an allowlist but
no injection, and the router uses its own proxy with egress limited to it; (3) neither, and the
router warns.

Ten research passes over all 108 providers (2026-12-04) give:

| | Providers | Share |
|---|---|---|
| **A**: the provider injects the credential itself | 52 | 48% |
| **B**: no injection, but egress can be locked to one host | 26 | 24% |
| **C**: neither | 27 | 25% |
| Unknown (`openci`, `nirvana`, `zipbox`) | 3 | 3% |

73 providers can limit outbound traffic to a single host (the check the request asked for before
building). The full table is in [brokered-secrets-providers.md](brokered-secrets-providers.md#summary).

Corrections and surprises:

1. **Fly Machines is C, not A.** Its network policies are per app, filter only by protocol and port
   (no destination host or IP), and need a restart. Its secrets are plain env vars. The credential
   brokering Fly advertises ("Connectors") is a Sprites feature, and Sprites (`sprites`) is B with
   a gateway-style connector. Vercel, E2B, Modal and Daytona are A, as assumed.
2. **Native injection comes in three shapes**, and the router's model has to cover all three:
   - *Header rules by host* (transparent; code calls `api.openai.com` as usual): Vercel
     (`networkPolicy…transform`), E2B (`network.rules`), Modal (outbound policy, beta), Upstash
     (`attach_headers`), Freestyle (TLS rules), LangSmith (`proxy_config.rules`), Azure
     (`egressPolicy.http.rules` Transform), Archil, Platinum, Namespace, sandbox0, Runta, Groundbox,
     BoxLite, Tenki, Prime Intellect, Chalk, Watasu, Blaxel.
   - *Placeholder substitution from a provider-side secret store* (transparent; the env var holds
     `dtn_secret_…`, `bxds_…`, `orbph_…` and the provider swaps it): Daytona, Novita, Smol, Runtime,
     Superserve, Boxd, Orble, Kosa8, InstaBox, MIOSA, Agental, Islo, Docker cloud, DigitalOcean,
     Zode, Nanite, OpenSandbox.
   - *Gateway* (not transparent; code must call a provider URL, usually via `OPENAI_BASE_URL`):
     exe.dev, Mosaic, Promigence, Mandala, StateSet, Runloop, Boat, IsoRun, Cathedral (plain HTTP
     only), and Volcengine's ticket gateway (B, since the ticket works from anywhere).
3. **Most native mechanisms need a provider-side secret object first** (26 of 52): Daytona, Render,
   Azure, Docker cloud, OpenSandbox, Novita, Platinum, Runtime, Smol, Superserve, Kosa8, Prime
   Intellect, Mandala and others store the value under a name, usually org- or account-wide, and the
   sandbox refers to it. The router has to create a uniquely named object per sandbox, attach it,
   and delete it when the sandbox ends, or garbage-collect it if the router dies in between.
4. **Several "secrets" features are only env injection**: Hyperbrowser (including its own 1Password
   option), Depot, Beam, Nodus, Inngest, Baseten, Tama, Railway, EQVPS, Vers, Buddy. The value
   still lands in the box. These must not count as protection.
5. **Some features do nothing until switched on**: MIOSA's egress is audit-only by default;
   InstaBox and Daytona secrets with no host list go to any host; OpenSandbox's server defaults
   (`network_mode=host`, egress `mode=dns`) enforce nothing; an empty BoxLite `allowNet` means open.
   An adapter must set these explicitly, and the canary (section 4) must confirm them.
6. **Some providers can force all traffic through a proxy we name**, enforced on the host: E2B
   `egressProxy` (SOCKS5, fails closed), Mandala `egress_proxy`, Oblien `custom_proxy` (Scale plan),
   OpenSandbox's forward egress mode, Blaxel's firewall ruleset. That is stronger than an allowlist
   plus `HTTPS_PROXY`: no code can bypass it, and nothing has to honour proxy variables.
7. **Allowlists have shapes a broker must fit.** Hostname rules are often matched on SNI or Host and
   only on ports 80/443 (Vercel, Cathedral, Platinum, Lizard, Agent37, Pilldrops, Thunder, Nodus).
   Several take only IPs or CIDRs (Koyeb, Beam, Agental, DigitalOcean for a one-host list). Private
   ranges are always blocked (Cathedral, Beam, Thunder, Upstash, Dory). So the broker needs a
   **stable hostname, static public IPv4 addresses, and TLS on port 443**.
8. **Some locks can only be applied after create** (Sprites, Oblien, MIOSA, Orble, Boxd when created
   from an image), leaving a window with open egress. The router must apply the lock and confirm it
   before it puts anything into the box or hands the box back.
9. **Big clouds lock egress per account, VPC or template, not per create**: Cloud Run (egress off,
   or a VPC route), GKE agent-sandbox (`SandboxTemplate` NetworkPolicy), Lambda MicroVMs (egress
   network connectors, already passed through as `options.egressConnectors`), Tencent, Volcengine,
   AgentBay, Quave (template revision). The router can't see that setup with the keys it has; the
   user declares it in config and the canary checks it.
10. **Native injectors already terminate TLS with their own CA** (Vercel, E2B, Modal, Daytona,
    Freestyle, Tenki, Azure, sandbox0…). Where native injection is used, the router never installs
    its own CA, and must not stack its MITM proxy behind theirs.
11. **Protocol limits**: Modal's injection fails for HTTP/2-only traffic such as gRPC; Tenki
    decrypts HTTP/1.1 only; Upstash and BoxLite inject on port 443 only; Cathedral injects on plain
    HTTP only. These go into provider metadata so routing can avoid them for a binding that needs h2.

**How sure this is.** The research session could not open most providers' documentation sites. The
facts come from each provider's published SDK (often generated from its OpenAPI spec), public
source repositories and search-engine excerpts of the docs. Field names are usually exact;
behaviour is less certain. 29 verdicts are high confidence, 64 medium, 15 low. Phase 0 re-checks
everything we build on against the docs and a live sandbox.

## 2. The threat model

| Level | In the sandbox | What a hostile agent in the box can do |
|---|---|---|
| **injected** (today) | the real key | read it, send it anywhere, keep using it after the box is gone |
| **brokered** | a placeholder, and a credential for our broker | use the key through the broker, only on the bound hosts, only while the grant lives. It can't read the key. It *can* send the broker credential out, and whoever gets it can use the key through the broker until the grant expires |
| **sealed** | a placeholder; the broker credential can't leave the box or is useless outside it | use the key through the broker, from inside the box, while it lives |
| **native** | a placeholder or nothing; the provider's egress adds the value, keyed on the sandbox's own network identity | the same as sealed, with no broker credential to steal |

**Once a secret is brokered, the real key never enters the box, on any provider.** Code that
ignores `HTTPS_PROXY` and calls `api.openai.com` directly sends a placeholder and gets a 401. So the
third case in the original idea ("neither") is not "can't protect the key". It protects the key's
value; what it can't do is confine the key's *use* to the box. The egress lock is what separates
*brokered* from *sealed*: the box has to authenticate to our broker with something, and only a lock
stops that something from being carried out and used elsewhere.

What each provider category gets:

| Category | Best level | How |
|---|---|---|
| A | native | the provider's own mechanism, configured by the adapter at create |
| B | sealed | our broker, egress locked to it (or forced through it) |
| C | brokered | our broker; the router says that the grant can be used from outside while the box lives |

Risks that remain at every level, to be written into the user docs:

- **Use is not read, but use is still power.** Whatever the key can do, the agent can do through the
  broker. Scope keys narrowly (one project, spend limits, read-only where possible).
- **Reflection.** A bound host that echoes request headers (a debug endpoint, a webhook tester)
  would hand the value back. The broker only substitutes in the headers a binding names, only on
  bound hosts, and never in URLs or bodies unless a binding opts in (some APIs take `?key=`).
- **Pass-through.** If the broker forwards traffic to arbitrary hosts, a "sealed" box can send its
  broker credential out through the broker itself. Sealed requires the broker's own egress policy
  to be default-deny for that grant, or the grant to be pinned to the box's egress IP (phase 6).
- **Native injectors are trusted with the key.** Category A means giving the user's key to the
  provider's secret store. The provider sees the value today too (it's in the create call's env),
  so this is no worse, but it is stored rather than passed, and the docs should say so.

## 3. Design

### 3.1 Bindings

A **binding** says which secret goes to which hosts, and how:

```ts
interface SecretBinding {
  /** op://… (or env:<id>/<VAR>). The SDK may pass a literal value; REST and MCP may not. */
  ref: string;
  /** Hosts the value may be sent to. Exact names, or `*.example.com`. Required: no host, no binding. */
  hosts: string[];
  /** How it is attached. Default: placeholder substitution in request headers. */
  inject?:
    | { kind: "placeholder" }
    | { kind: "header"; name: string; format?: string }   // "Authorization", "Bearer {value}"
    | { kind: "basic"; username: string }                   // git over HTTPS: x-access-token
    | { kind: "query"; name: string };                      // opt-in: ?key=
  /** What the sandbox's variable holds. Default sbr_<random>; may keep a prefix such as `sk-`. */
  placeholder?: string;
  /** For gateway brokers: the variable that points the SDK at the gateway, e.g. OPENAI_BASE_URL. */
  baseUrlEnv?: string;
  /** Path prefixes and methods the value may be sent with (several natives support this). */
  paths?: string[];
  methods?: string[];
}
```

Presets fill in the hosts, header and base-URL variable, so a caller usually writes
`{ ref, preset: "openai" }`:

| Preset | Hosts | Header | Base-URL variable |
|---|---|---|---|
| `openai` | api.openai.com | `Authorization: Bearer` | `OPENAI_BASE_URL` |
| `anthropic` | api.anthropic.com | `x-api-key` | `ANTHROPIC_BASE_URL` |
| `gemini` | generativelanguage.googleapis.com | `x-goog-api-key` | `GOOGLE_GEMINI_BASE_URL` |
| `github` | api.github.com, github.com, *.githubusercontent.com | Bearer (API), Basic `x-access-token` (git) | none: needs a transparent broker |
| `huggingface` | huggingface.co, *.hf.co | `Authorization: Bearer` | `HF_ENDPOINT` |
| `openrouter`, `groq`, `mistral`, `together`, `deepseek` | their API hosts | `Authorization: Bearer` | each SDK's variable |

A preset is plain data in `src/core/secrets/presets.ts`, and config can add more.

### 3.2 Who does the swap

For each sandbox the router picks, per binding:

1. **Native**: the chosen provider supports this binding's shape (host rule, placeholder store or
   gateway, and the protocol it needs). The adapter configures it at create.
2. **Our gateway**: the binding has a base-URL variable. The box gets
   `OPENAI_BASE_URL=https://broker.…/g/<grant>/openai/v1` and a placeholder key. No CA, no CONNECT,
   nothing to install. Works on every provider that passes env.
3. **Our MITM forward proxy**: anything else (git, arbitrary hosts, SDKs without a base-URL
   setting). Needs the CA in the box and a proxy the box honours or is forced through.

One sandbox can mix them: OpenAI natively on Vercel, GitHub through our proxy.

The **gateway is the cheapest place to start**. It needs no certificate authority, no trust store
changes and no CONNECT (so it can run on Cloud Run, whose front end almost certainly doesn't pass
CONNECT; verify in phase 0). Nine native A providers work the same way, and Cathedral and Nodus
only work this way, so the router needs the gateway contract (placeholder plus base URL) regardless.

### 3.3 Provider-side secret objects

For the 26 A providers that store a secret before the sandbox can use it, a small lifecycle in
`src/core/secrets/provider-secrets.ts`:

- Name: `sbr-<sandbox id>-<variable>` (or the provider's allowed alphabet), so names never collide
  across concurrent sandboxes and an orphan is recognisable.
- Created just before `adapter.create`, with the binding's hosts (never without: an unrestricted
  Daytona or InstaBox secret goes to any host).
- Recorded in the ledger by name (never value) on the sandbox record, under the same lock as the
  reservation, so the sweep can find them.
- Deleted on `kill`, on a failed create, on `move` (after the new box is up), and by the sweep for
  any `sbr-` object whose sandbox is gone. A provider that can list its secrets gets a
  reconciliation pass like `listAlive`.
- Adapters expose it as optional methods next to `create`:

  ```ts
  putSecret?(name: string, value: string, binding: SecretBinding, ctx: ProviderContext): Promise<void>;
  deleteSecret?(name: string, ctx: ProviderContext): Promise<void>;
  listSecrets?(prefix: string, ctx: ProviderContext): Promise<string[]>;
  ```

Where a provider needs an admin to create credentials (Render's sandbox groups, Workpaper's human
approval, Azure's sandbox-group secrets on some plans), the adapter reports the binding as
unsupported for automatic use, and config can point at a pre-made object instead
(`providers.render.options.credentials: { OPENAI_API_KEY: "<id>" }`).

### 3.4 The broker service

A new workspace package `broker/`, run by the hosted router and by anyone who self-hosts:

- **Listeners**: the gateway (HTTPS reverse proxy, `/g/<grant>/<preset>/…`); a forward proxy over
  TLS on 443 (`HTTPS_PROXY=https://<grant>@broker.…:443`, so SNI-only allowlists see the broker's
  name); and SOCKS5, for E2B's `egressProxy` and others that force traffic through a SOCKS proxy.
- **Addresses**: one stable hostname per region, with published static IPv4 addresses, because some
  allowlists only take CIDRs and many refuse private ranges. Cloud Run can host the gateway; the
  forward proxy and SOCKS5 need raw TCP (a VM pool, Fly Machines or a GKE L4 load balancer).
- **Grants**: the router calls `POST /v1/grants` with the sandbox id, bindings (references, or
  values sealed to the broker's public key when the router resolved them itself), the egress policy
  and an expiry (the sandbox's deadline plus a margin). The answer is the credential the box will
  hold. `setTimeout` extends a grant; `kill` and the sweep revoke it; `move` makes a new one and
  revokes the old one. On the hosted router grants live in the `back` database (new migration
  `0006_broker_grants`); a self-hosted single instance keeps them in memory.
- **Where values come from** (decision 2 in section 7): a 1Password reference, reused on every
  provider; on the hosted router, also a secret saved in its existing sealed store and referred to as
  `sbr://<name>`; from the SDK, a literal value. On the hosted router the broker resolves `op://`
  with the account's saved 1Password connection (`back/src/hosted-router/onepassword.ts`) through
  the existing `Secrets` cache, and `sbr://` with the same envelope encryption as saved provider
  keys.
- **The broker resolves, not the router.** A grant carries references, never values, wherever the
  router runs: the hosted router, `sbr serve` on a server, or the SDK on a laptop talking to the
  hosted broker. The broker resolves each reference with the 1Password connection saved on the
  account (or `OP_SERVICE_ACCOUNT_TOKEN` on a self-hosted broker), at first use and then from its
  cache. So the value goes from 1Password to the broker and from the broker to the API, and nowhere
  else: not to the laptop, not to the router's process, not into the box. It also means a key
  rotated in 1Password reaches running sandboxes once the cache expires (15 minutes), and a key
  removed from 1Password stops working there too, with no sandbox recreated.
  Fallback, for a laptop with no 1Password connection on the hosted account: the router resolves
  locally and sends the value sealed to the broker's public key (`sealValuesLocally: true`), so the
  value does leave the laptop, to the broker. A broker the user runs avoids even that.
- **The one exception is native injection.** A provider's secret store needs the value itself, so
  for those bindings the value is resolved and copied into the provider's store at create (by the
  hosted router, or by the local router from its own 1Password sign-in). It still never enters the
  box. `secrets.broker.nativeStores: false` sends those bindings through our broker instead, so that
  1Password and the broker remain the only places the value exists.
- **Substitution**: only on bound hosts; only in the headers the binding names (or where the
  placeholder appears in a header, in placeholder mode); never in the path or the body unless the
  binding opts in. A placeholder sent to any other host goes through unchanged and is logged.
- **TLS**: CONNECT to a bound host is terminated with a leaf certificate minted from the router's
  CA and cached per host. CONNECT to anything else is tunneled untouched (policy `pass`) or refused
  (policy `deny`, required for sealed). Upstream certificates are verified strictly, and the broker
  does its own DNS through the same private-address guard as `back/src/hosted-router/egress.ts`.
  HTTP/1.1 and HTTP/2 via ALPN, since gRPC clients need h2.
- **Audit, never payloads**: per request, the grant, host, method, path template, status, bytes and
  latency. No header values, no bodies. Shown per sandbox on the dashboard.
- **Limits**: per grant and per account, requests per minute, bytes, concurrent connections.
- **Build or adopt**: the gateway is small enough to write in Node in this repo. For the MITM
  listener, evaluate Fly's open-source `superfly/tokenizer` (Go; sealed secrets injected into
  headers) before writing one.

### 3.5 Inside the box (our broker only)

Gateway bindings need only the placeholder and the base-URL variable. The forward proxy also needs:

- **Proxy variables**: `HTTPS_PROXY`, `HTTP_PROXY` and lower-case twins, `NO_PROXY=localhost,127.0.0.1,::1`,
  `NODE_USE_ENV_PROXY=1` (Node 24+ honours the variables only with it), `JAVA_TOOL_OPTIONS` proxy
  properties.
- **CA variables**: `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`,
  `GIT_SSL_CAINFO`, `PIP_CERT`, `AWS_CA_BUNDLE`, `DENO_CERT`.
- **The CA file**: written after create with the adapter's `writeFile` (or the router's exec
  fallback) to `/usr/local/share/ca-certificates/sandboxrouting.crt`, then `update-ca-certificates`
  (Debian, Ubuntu, Alpine) or `update-ca-trust` (RHEL family) when the box runs as root. Otherwise
  the router writes a combined bundle to `/tmp/sbr-ca-bundle.pem` for the variables above. Only the
  certificate goes in the box; the key stays in the broker.
- **Where the env goes**: create-time env for every adapter that passes it (all but about ten of
  the 108). For the rest, `Sandbox.run` (`src/core/sandbox.ts`) merges the broker variables into
  every command's env, as the router already owns that path.
- **When**: a new step in `router.create` (`src/core/router.ts`), after the `created` ledger write
  and before the `Sandbox` is returned: lock egress if it is applied after create, confirm the lock,
  then bootstrap. A failure there is that provider's create failure: kill the box, record it, fail
  over. The router never returns a half-set-up box.

### 3.6 Locking egress (category B)

A new optional field on `SandboxSpec`, translated by each adapter:

```ts
network?: {
  egress: "open" | "closed" | { allow: string[] } | { proxy: string };  // proxy: force all traffic through it
};
```

For a sealed grant the router sets `{ proxy: broker }` where the provider can force traffic, and
otherwise `{ allow: [broker host or its CIDRs] }`. An adapter that can't honour the field refuses
it (`invalid`), so the router never believes in a lock that doesn't exist.

Three kinds of B provider:

- **Per create** (field on the create call or a call right after it): Tensorlake, CreateOS,
  Agent37, Maritime, Lizard, Pilldrops, Hyperbrowser, Thunder, Beam, Dory, Keln, GMI, OpenReward,
  Koyeb, Rayrun, Sprites and Oblien (both after create), Nodus (chain behind its own proxy, or
  gateway only).
- **Router-enforced**: `docker`. Each sandbox gets an internal network (`docker network create
  --internal sbr-<id>`) whose only other member is a broker container. The sandbox runs with
  `--cap-drop NET_ADMIN --cap-drop NET_RAW --security-opt no-new-privileges`. The network is
  removed on kill. This is also the cheapest place to test the whole design end to end.
- **Declared by the user** (one-time account, VPC or template setup): Cloud Run, GKE agent-sandbox,
  Lambda MicroVMs, Tencent, Volcengine, AgentBay, Quave. Config says
  `providers.<id>.egress: { lockedTo: "broker.sandboxrouting.com" }`; the canary checks it once and
  then on a schedule. For Cloud Run there is a cleaner option: keep egress off and tunnel the
  broker through the router's own `execd` over stdin and stdout (a template change in
  `templates/cloud-run-sandbox`).

### 3.7 Provider metadata and routing

`ProviderInfo` (`src/core/types.ts`) gains two optional blocks, with `source` and `checked` like
the free-tier terms, filled in from `docs/brokered-secrets-providers.json` after phase 0:

```ts
egress?: {
  control: "none" | "toggle" | "allowlist" | "force-proxy";
  match?: ("host" | "wildcard" | "cidr" | "port")[];
  hostPorts?: number[];             // e.g. [80, 443] where hostnames only match by SNI or Host
  setAt?: "create" | "after-create" | "template" | "account";
  enforced?: "outside" | "inside";  // inside (root can undo it) counts as none
  source?: string; checked?: string;
};
broker?: {
  shape: "header-rule" | "placeholder" | "gateway";
  needsSecretObject?: boolean;
  hosts?: "any" | "presets-only";
  protocols?: ("http1" | "h2" | "plain-http")[];
  paths?: boolean;
  source?: string; checked?: string;
};
```

From those the router derives each provider's best protection for a request (`native`, `sealed`,
`brokered`, `injected`). A request carries `minSecretProtection` (default from config), checked in
`assess()` (`src/core/routing/candidates.ts`) the way `minIsolation` is, with a reason `sbr route`
shows ("egress can't be limited to one host: best protection is brokered"). `providers.<id>.secretProtection`
in config overrides a provider's level, as `isolation` does. A provider whose canary failed is
downgraded until it passes again, with a mark like any other.

### 3.8 Surfaces

- **SDK**:

  ```ts
  const sbx = await router.create({
    secrets: {
      OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" },
      GH_TOKEN: { ref: "op://Sandbox/GitHub/token", preset: "github" },
    },
    minSecretProtection: "sealed",
  });
  sbx.secretProtection; // what the box actually got, per binding
  ```

  **Per key, not per sandbox.** One sandbox can mix brokered and injected keys: each key goes in
  `secrets` (brokered) or in `env` (injected, as today), and the user picks for each one.

  ```ts
  await router.create({
    secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai" } }, // brokered
    env: {
      HF_TOKEN: "op://Sandbox/HuggingFace/read-token",  // injected: the box can read it
      MODE: "test",                                      // plain config
    },
  });
  ```

  How the two interact:
  - `minSecretProtection` and the routing filter look only at the keys in `secrets`. Keys in `env`
    never narrow the provider list.
  - A key in `env` can't be named again in `secrets` (and the reverse); the router refuses the
    request rather than guess.
  - If a brokered key asks for `sealed`, the box's egress is locked to the broker. Hosts the
    injected keys need must then be reachable through the broker (`directAllow` or the grant's
    egress policy), or the box can't use them. `sbr route` says so before anything is created.
  - The same mix works for a command's `env` and a job's `env` and `secrets`.

- **CLI**: `sbr create --secret OPENAI_API_KEY=op://Sandbox/OpenAI/credential:openai`,
  `--secret GH_TOKEN=op://Sandbox/GitHub/token@api.github.com,github.com`, `--min-protection sealed`.
  `sbr providers --explain` shows each provider's level and why.
- **REST and MCP**: `create_sandbox` and `run_job` take `secrets` next to `env`. The tool
  description tells the model that the variable holds a placeholder that works as a key. `allow`
  and `requireAllow` apply to brokered references exactly as to injected ones.
- **Config**:

  ```jsonc
  {
    "secrets": {
      "broker": {
        "url": "https://broker.sandboxrouting.com",  // or your own
        "minProtection": "brokered",                  // "sealed" refuses providers that can't
        "egress": "deny",                              // the broker's own policy for a grant
        "directAllow": ["pypi.org", "files.pythonhosted.org"],
        "sealValuesLocally": false                     // default: the broker resolves references; true: resolve here, send sealed
      },
      "onepassword": {
        "allow": ["op://Sandbox/*"],
        "requireAllow": true,
        "brokerOnly": false,                           // true: refuse references injected as plain env
        "autoBroker": false                            // true: broker env references that match a preset
      }
    }
  }
  ```

  `brokerOnly` and `autoBroker` are for accounts that let agents ask for secrets: with
  `brokerOnly`, no caller reference can land in a box as a plaintext variable; with `autoBroker`,
  an `env` reference whose variable matches a preset is brokered instead of injected. Both are off
  by default (section 7, decision 3).

### 3.9 What stays the same

- Brokering is opt-in and each user decides (section 7, decision 3). `env` keeps working as today;
  `secrets` is the new field, which we recommend for sandboxes.
- The ledger, reports, job specs and the dashboard carry references, binding hosts and provider
  secret names, never values.
- Masking stays, as the seatbelt it is.

## 4. Verifying it: the canary

Docs describe intent; only a live box shows what happens. A **canary** service we run (for example
`canary.sandboxrouting.com`, with its own authoritative DNS) records whatever reaches it. A probe
(`sbr doctor secrets <provider>`, and a scheduled job on the hosted router) creates a box with a
binding whose secret is a random canary value bound to a canary host, then checks from inside:

| Check | Pass |
|---|---|
| The canary value appears nowhere in the box: `printenv`, `/proc/*/environ`, files under `/etc` and the home directory | not found |
| A request through the intended path to the bound canary host arrives with the real value | value received |
| The placeholder sent to an unbound canary host | arrives as the placeholder |
| Direct TCP to the canary by IP and by name, on 443, 80 and a high port, ignoring the proxy | blocked (sealed or native) |
| IPv6, UDP and a DNS lookup of `<random>.canary-dns…` | nothing reaches the canary (sealed) |
| `iptables -F` (or `nft flush ruleset`) as root, then the direct request again | still blocked |
| The broker credential used from outside the box | refused (sealed) or noted (brokered) |

The results become marks with a `checked` date. A provider that passes keeps its level; one that
fails is downgraded and shown in `sbr route`. This is how Daytona's in-container iptables, Blaxel's
lockdown, InstaVM's "in-VM transparent proxy" and every low-confidence verdict get settled.

## 5. Phases

Sizes are rough: S is days, M is one to two weeks, L is several weeks.

### Built so far

A first slice across phases 1 to 3, enough to use end to end:

- **Model and routing** (phase 1): `secrets` and `minSecretProtection` on `SandboxSpec`; bindings,
  presets and the per-provider plan in `src/core/secrets/bindings.ts` (not `presets.ts`);
  `secretInjection` and `egressLock` on `ProviderInfo` (in place of `broker` and `egress`); the
  filter in `assess()` with its skip reasons; config `secrets.broker.*` (`nativeInjection` and
  `resolve` are the names used for "allow native" and "who resolves"), `brokerOnly`,
  `autoBroker`, `providers.<id>.secretProtection`; `checkCallerSpec` refuses values; `allow`
  applies to bindings. Sealing happens only when a request asks for `sealed`.
- **Native** (phase 2, two providers): E2B (`network.rules`, gated on `info.secretInjection` so its
  clones never send it) and Vercel (`networkPolicy.allow` with header transforms). Request bodies
  are tested against local servers; neither has been run against the live service yet.
- **Broker, gateway mode** (phase 3): `src/broker/` (grants in memory, admin API, gateway with
  header injection and response scrubbing, audit lines), `sbr broker`, and the router's grant on
  create, extend on `setTimeout`/`resume`, revoke on kill and on a failed create.
- **Docker sealed** (phase 3): an internal network with no host address and a socat relay to the
  broker. The canary (`test/docker-sealed.test.ts`) runs on real containers: the key is absent
  from the box, requests reach the service with it, responses come back scrubbed, and the
  internet and the host's services are unreachable.

- **Hosted broker** (phase 3): grants in Postgres (migration `0006_broker_grants`, references
  only, a CHECK refuses a value), written by the hosted router (`back/src/hosted-router/broker.ts`,
  `grants.ts`) and read by a separate service from back's image (`back/src/hosted-broker/`,
  `node back/dist/broker.js`), behind the egress guard. Each request re-checks the grant, its
  deadline by the database's clock, the account, the key that made the sandbox, the allow list and
  the saved 1Password connection. The hosted sweep revokes grants of ended sandboxes. Self-host:
  the `broker` profile in `deploy/docker-compose.yml`. A grant needs the account's saved 1Password
  connection (a header token isn't kept).

- **Forward proxy, CA, SOCKS5 and egress locks** (phase 4, built with environments phase 3):
  `src/broker/proxy.ts` (HTTPS proxy, CONNECT and absolute-URI HTTP, TLS to the proxy or plain;
  SOCKS5 with the grant as password; per-grant network policy, names resolved and pinned on the
  proxy, private and metadata addresses refused unless named; MITM only for hosts a grant's secret
  is bound to, with the gateway's injection and scrub), `src/broker/ca.ts` (a P-256 CA per broker,
  persisted in `--ca-dir`; leaves minted per name), `src/broker/policy.ts`; grants take `network`
  and `proxy: true`, `PATCH /v1/grants/:id` replaces a network, `GET /v1/capabilities` says where
  the proxy is and gives the CA. The router locks a box to the proxy where the provider can say
  that (exact or skip), puts the CA in at bring-up and sets the proxy and CA variables (replayed per
  command for providers without create-time env). Egress-lock payloads for beam, lizard, keln, gmi,
  createos, thunder and oblien (after create), beside koyeb, agent37 and tensorlake's. The hosted
  broker stays gateway-only: Cloud Run passes neither CONNECT nor raw TCP; migration
  `0008_broker_grants_network` adds the grant's `network` column for a broker that can.
  Not done from phase 4: h2 inside intercepted tunnels, static addresses published per region,
  E2B `egressProxy`/Mandala `egress_proxy`, the Cloud Run `execd` tunnel, the canary per B provider
  against live services, and counting the proxy path as `sealed`.

Not built yet: the `sbr://` store, a dashboard view
of grants and audit entries, and per-grant and per-account limits for the hosted broker; egress
locks for the other B adapters; native injection for the rest of wave 1; the provider-secret
lifecycle of section 3.3; `sbr route` showing levels beyond skip reasons.

### Phase 0: confirm the ground (S–M)

- Re-read every A and B provider we will build on against its docs, from a network that can reach
  them. Fix [brokered-secrets-providers.json](brokered-secrets-providers.json) and record what changed.
- Build the canary and the probe (section 4). Run it against the wave 1 providers (section 8) with
  real accounts, and on `docker`.
- Confirm whether Cloud Run can serve CONNECT. If not, plan the forward proxy on a VM pool or Fly.
- Add `hushrun/openci` to the research, and test `nirvana` and `zipbox` directly.

Done when wave 1 is confirmed live, or moved down a wave, and the broker hosting decision is made.

### Phase 1: the model, no behaviour change (M)

- `SecretBinding`, presets (`src/core/secrets/presets.ts`), `secrets` and `minSecretProtection` on
  `SandboxSpec`, `network` on `SandboxSpec`, `egress` and `broker` on `ProviderInfo`.
- Config schema (`src/core/config.ts`): `secrets.broker.*`, `secrets.onepassword.brokerOnly` and `autoBroker`,
  `providers.<id>.secretProtection` and `providers.<id>.egress`.
- The protection filter in `assess()`, and the levels in `sbr route` and `sbr providers --explain`.
- The provider-secret lifecycle (section 3.3): ledger fields, the sweep and reconciliation.
- Checks at the edges: `checkCallerSpec` accepts `secrets`; MCP and REST schemas; `allow` applied
  to bindings.
- Tests: the filter and its reasons; binding validation (no hosts means refused); `brokerOnly`;
  sweep of orphaned provider secrets against a fake adapter (`test/fake.ts`).

Done when a request with `secrets` routes only to providers that can serve it, and fails clearly
when none can, without any adapter able to serve it yet.

### Phase 2: native brokering, wave 1 (M–L)

- For each wave 1 provider: map bindings onto its create call (and `putSecret`/`deleteSecret`
  where needed), fill `info.broker` and `info.egress`, and add a local-server test in the style of
  `test/fetch-*.test.ts` that asserts the exact request body.
- E2B goes through the shared `src/providers/e2b-compatible.ts`: put `network.rules` behind a flag
  so Novita, Tencent, Volcengine, Cathedral and Rayrun, which speak E2B's API without it, don't
  receive it.
- Freestyle's adapter opens the firewall to the whole internet today; a protected sandbox replaces
  that with the binding's rules, while unprotected sandboxes keep today's behaviour.
- Cloudflare: a new version of `templates/cloudflare-worker` that injects headers with
  `interceptOutboundHttps`, and a contract version check so the adapter knows whether the deployed
  Worker can do it.
- Run the canary for each provider before turning its level on.

Done when wave 1 passes the canary at `native`, and `router.create({ secrets })` works end to end on them.

### Phase 3: the broker, gateway first (L)

- `broker/` package: grants API, gateway listener, presets, audit log, limits, sealed values.
- Router side: `src/core/secrets/broker-client.ts` (grant on create, extend on `setTimeout`, revoke
  on kill, the sweep and `move`).
- Hosted deployment (we run it for the public router, decision 1): a new Cloud Run service for the
  gateway, migration `0006_broker_grants`, a dashboard view of grants and audit entries.
- Sandbox secrets in the hosted router's existing sealed store: a `sandbox_secrets` table next to
  `provider_credentials` (same envelope encryption), a page on the dashboard to save them, the
  `sbr://<name>` reference, and `allow` patterns that cover it (`sbr://*`).
- Self-host: a container image, and a `--profile broker` in `deploy/docker-compose.yml`.
- `docker` provider: the router-enforced lock (section 3.6), with the broker as the network's only
  way out. This is the integration test bed for everything after.

Done when every provider that passes env gets `brokered` for preset bindings through the gateway,
and `docker` gets `sealed`.

### Phase 4: forward proxy and egress locks (L)

- Forward proxy on 443 (TLS to the proxy, then CONNECT) and SOCKS5, with per-host leaf certificates
  and h2. Static IPv4 addresses published per region.
- The bootstrap step (section 3.5) in `router.create`, and broker variables merged into `Sandbox.run`
  for adapters without create-time env.
- `network.egress` in the B adapters (per-create list in section 3.6), `{ proxy }` for E2B
  `egressProxy` and Mandala `egress_proxy`, the after-create providers with lock-then-confirm, and
  `providers.<id>.egress.lockedTo` for the declared ones.
- Cloud Run: the `execd` stdin/stdout tunnel option in `templates/cloud-run-sandbox`.
- Canary for every B provider.

Done when B providers reach `sealed` and non-preset bindings (git, arbitrary hosts) work.

### Phase 5: native wave 2, C providers, docs (M)

- Wave 2 native adapters (section 8), each behind its canary.
- C providers serve bindings at `brokered`, with the warning in `sbr route`, in the MCP tool's
  answer (`secretProtection: "brokered"` plus one sentence), and on the dashboard.
- User docs: `docs/brokered-secrets.md` (how to use it and the threat model), a "Secret protection"
  column in the README provider tables, and a Security section update in `docs/1password.md`.

### Phase 6: hardening (M)

- Pin a grant to the source addresses it is first used from, where a provider's egress addresses
  are stable (or published), so a stolen broker credential is useless from elsewhere. This lifts C
  providers toward sealed.
- Per-binding budgets (requests, and spend where the API reports it) and alerts on unusual use.
- Grant rotation for long-lived boxes, and revocation the moment a canary check fails.

## 6. Cost and operations

- **Latency.** Gateway and proxy add a round trip to the broker per new connection. For model APIs
  this is small next to generation time; keep the broker in the regions where most providers run
  (US East first, then Europe). Native injection adds nothing on our side.
- **Bandwidth.** With a sealed grant and `egress: "deny"`, only bound hosts and `directAllow` go
  through the broker. With `pass`, package installs and image pulls cross it too; the hosted broker
  needs a per-account byte cap or a price for that.
- **Running it.** A TLS-terminating proxy holding customers' keys is a high-value target. It needs
  its own service account, no access to the dashboard's data beyond grants, keys in KMS, audit
  logs, and a CA key that never leaves it (rotated, with old CAs kept until their grants expire).
- **Provider secrets.** Native injection puts keys in providers' stores for a sandbox's lifetime.
  The sweep has to be reliable; a leaked `sbr-` secret object is a long-lived copy of a key.

## 7. Decisions

Decided (2026-12-04):

1. **Both: hosted and self-hosted.** We run the broker for the public hosted router
   (`broker.sandboxrouting.com`), and the same `broker/` package ships as an image anyone can run
   for their own router. Phase 3 builds both; the hosted one is the default `secrets.broker.url`.
2. **Where secret values live.** The value has one home, and providers only ever get a temporary
   copy:
   - **1Password** is the source to recommend: one reference (`op://Sandbox/OpenAI/credential`) is
     reused on every provider, and the router resolves it per sandbox.
   - **Our own store**, only where one already exists: the hosted router already seals provider keys
     (`provider_credentials`) and 1Password connections (`secret_sources`) with envelope encryption.
     Sandbox secrets can be saved there the same way (a new `sbr://` reference scheme resolved by
     the hosted router). The local router gets no store of its own; it uses 1Password or the
     caller's literal value.
   - **A provider's own store** is a delivery option, not a home. For the 26 native providers that
     need a secret object, the router copies the value from 1Password (or our store) into it at
     create, under a per-sandbox name, and deletes it when the sandbox ends (section 3.3).
     `secrets.broker.nativeStores: false` turns this off for users who would rather the value never
     sit in a provider's store; those bindings then go through our broker instead.

3. **Brokering is opt-in, and encouraged.** Each user decides whether a sandbox gets its secrets
   brokered or injected as today; nothing switches on by itself and nothing that works today
   breaks. We recommend brokering for sandboxes wherever we explain secrets (the docs, the
   dashboard, the MCP tool descriptions, `sbr route` hints), and make it the easy path, but the
   router never forces it. Concretely:
   - `env: { X: "op://…" }` keeps injecting the value, as now. `secrets: { … }` brokers it. The
     choice is per key, so one sandbox can have some keys brokered and others injected (section 3.8).
   - **When only weak providers are left:** a request with `secrets` may land on a `brokered`
     provider (the 27 case 3 providers), with a warning in `sbr route`, in the MCP answer and on the
     dashboard. Users who want the key's use confined to the box set `minProtection: "sealed"`.
   - **Agents and plaintext:** `secrets.onepassword.brokerOnly` (refuse references that would be
     injected as plain env) and `secrets.onepassword.autoBroker` (broker an `env` reference
     automatically when its variable matches a preset, such as `OPENAI_API_KEY`) are both off by
     default, on the local router and on the hosted router. An account turns them on.
4. **Build or adopt the MITM proxy** (`superfly/tokenizer` or another), decided in phase 0. Still open.

## 8. Provider waves

From [brokered-secrets-providers.md](brokered-secrets-providers.md). Each wave is confirmed by the
canary before it ships; a provider that fails moves down a wave.

**Wave 1, native, high confidence or widely used (23):** `vercel`, `e2b`, `modal`, `daytona`,
`upstash`, `freestyle`, `langsmith`, `azure-sandboxes`, `digitalocean`, `platinum`, `sandbox0`,
`runta`, `groundbox`, `runtime`, `smol`, `superserve`, `kosa8`, `primeintellect`, `tenki`, `boxd`,
`mandala` (gateway), `exedev` (gateway), `opensandbox` (when its operator has turned enforcement on).

**Wave 2, native, medium confidence (23):** `render`, `cloudflare` (template change), `archil`
(paid plans), `docker-cloud`, `novita`, `cathedral` (plain-HTTP gateway), `tangle` (native API, not
the E2B routes the adapter uses now), `namespace`, `instabox`, `miosa`, `agental`, `islo`, `blaxel`
(firewall only on some machine generations), `boxlite`, `boat`, `promigence`, `isorun`, `instavm`
(confirm the proxy is outside the VM), `stateset`, `mosaic`, `orble`, `watasu`, `zode`.

**Native but blocked (6):** `northflank` (network policies may be BYOC-only), `briq` (unconfirmed
that the box sees only a placeholder), `nanite` (API unconfirmed), `workpaper` (a person must approve
each credential), `chalk` (policy documented for HOST compute; the adapter uses K8S for exec),
`runloop` (its API host no longer resolves). Treated as B or C until resolved.

**B, egress lock to our broker (26):** per create: `tensorlake`, `createos`, `agent37`, `maritime`,
`lizard`, `pilldrops`, `hyperbrowser`, `thunder`, `beam`, `dory`, `keln`, `gmi`, `openreward`,
`koyeb`, `rayrun`, `nodus`, and `sprites` and `oblien` after create. Router-enforced: `docker`.
Declared by the user: `cloudrun`, `gke-agent-sandbox`, `lambda-microvm`, `tencent`, `volcengine`,
`agentbay`, `quave`.

**C, brokered only (27):** `fly`, `railway`, `together`, `buddy`, `solari`, `cyqle`, `dedalus`,
`quivvo`, `celesto`, `boxcompute`, `munito`, `prized`, `vers`, `saas-sandbox`, `voidrun`,
`offstage`, `morph`, `depot`, `kubi`, `eqvps`, `inngest`, `openpond`, `baseten`, `sandboxer`,
`tama`, `machine0`, `lightcone`.

**Unknown (3):** `openci`, `nirvana`, `zipbox`. Probe them in phase 0.
