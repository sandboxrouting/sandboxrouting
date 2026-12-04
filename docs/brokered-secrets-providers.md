# Brokered secrets: what each provider supports

Research for [brokered-secrets-plan.md](brokered-secrets-plan.md), done 2026-12-04 by ten parallel
research passes over the 108 built-in providers. The same data, with every source URL, is in
[brokered-secrets-providers.json](brokered-secrets-providers.json).

**How sure this is.** The research session could not open most providers' documentation sites (its
network allowed npm, PyPI, GitHub and web search). Most facts therefore come from each provider's
published SDK (types generated from its OpenAPI spec, docstrings, READMEs), from public source
repositories, and from search-engine excerpts of the docs. Field names taken from SDK types are
usually exact; behaviour (where a rule is enforced, whether DNS is filtered, plan limits) is less
certain. Each entry carries a confidence and says what was not verified. Nothing here has been
tried against a live sandbox yet: phase 0 of the plan does that.

- **A** (52): the provider adds the credential on the way out; the sandbox holds a placeholder or nothing.
- **B** (26): no injection, but outbound traffic can be limited to the router's broker.
- **C** (27): neither. Brokering still keeps the value out of the box; see the plan, section 2.
- **Unknown** (3): not enough evidence.

## Summary

| Provider | Cat. | Confidence | Egress can be limited to one host | Native injection | Only a secrets store (values reach the box) |
|---|---|---|---|---|---|
| [`agental`](#agental) | A | medium | yes | yes | no |
| [`archil`](#archil) | A | medium | yes | yes | no |
| [`azure-sandboxes`](#azure-sandboxes) | A | high | yes | yes | no |
| [`blaxel`](#blaxel) | A | medium | yes | yes | no |
| [`boat`](#boat) | A | medium | yes | yes | no |
| [`boxd`](#boxd) | A | high | yes | yes | no |
| [`boxlite`](#boxlite) | A | medium | yes | yes | no |
| [`briq`](#briq) | A | low | yes | ? | no |
| [`cathedral`](#cathedral) | A | medium | yes | yes | no |
| [`chalk`](#chalk) | A | medium | yes | yes | no |
| [`cloudflare`](#cloudflare) | A | medium | yes | yes | no |
| [`daytona`](#daytona) | A | medium | ? | yes | no |
| [`digitalocean`](#digitalocean) | A | high | yes | yes | no |
| [`docker-cloud`](#docker-cloud) | A | medium | yes | yes | no |
| [`e2b`](#e2b) | A | high | yes | yes | no |
| [`exedev`](#exedev) | A | high | no | yes | no |
| [`freestyle`](#freestyle) | A | high | yes | yes | no |
| [`groundbox`](#groundbox) | A | high | yes | yes | no |
| [`instabox`](#instabox) | A | medium | yes | yes | no |
| [`instavm`](#instavm) | A | medium | yes | yes | no |
| [`islo`](#islo) | A | medium | yes | yes | no |
| [`isorun`](#isorun) | A | medium | yes | yes | no |
| [`kosa8`](#kosa8) | A | high | yes | yes | no |
| [`langsmith`](#langsmith) | A | high | yes | yes | no |
| [`mandala`](#mandala) | A | high | yes | yes | no |
| [`miosa`](#miosa) | A | medium | yes | yes | no |
| [`modal`](#modal) | A | high | yes | yes | no |
| [`mosaic`](#mosaic) | A | medium | yes | yes | no |
| [`namespace`](#namespace) | A | medium | yes | yes | no |
| [`nanite`](#nanite) | A | low | ? | yes | no |
| [`northflank`](#northflank) | A | low | yes | yes | no |
| [`novita`](#novita) | A | medium-high | yes | yes | no |
| [`opensandbox`](#opensandbox) | A | high | yes | yes | no |
| [`orble`](#orble) | A | medium | yes | yes | no |
| [`platinum`](#platinum) | A | high | yes | yes | no |
| [`primeintellect`](#primeintellect) | A | high | yes | yes | no |
| [`promigence`](#promigence) | A | high | yes | yes | no |
| [`render`](#render) | A | medium | yes | yes | no |
| [`runloop`](#runloop) | A | medium | yes | yes | no |
| [`runta`](#runta) | A | high | yes | yes | no |
| [`runtime`](#runtime) | A | high | yes | yes | no |
| [`sandbox0`](#sandbox0) | A | high | yes | yes | no |
| [`smol`](#smol) | A | high | yes | yes | no |
| [`stateset`](#stateset) | A | medium | yes | yes | no |
| [`superserve`](#superserve) | A | high | yes | yes | no |
| [`tangle`](#tangle) | A | medium | yes | yes | no |
| [`tenki`](#tenki) | A | high | yes | yes | no |
| [`upstash`](#upstash) | A | high | yes | yes | no |
| [`vercel`](#vercel) | A | high | yes | yes | no |
| [`watasu`](#watasu) | A | medium | yes | yes | no |
| [`workpaper`](#workpaper) | A | low | ? | yes | no |
| [`zode`](#zode) | A | medium | no | yes | no |
| [`agent37`](#agent37) | B | medium | yes | no | no |
| [`agentbay`](#agentbay) | B | low | yes | no | no |
| [`beam`](#beam) | B | medium | yes | no | yes |
| [`cloudrun`](#cloudrun) | B | medium | yes | no | yes |
| [`createos`](#createos) | B | medium | yes | no | yes |
| [`docker`](#docker) | B | high | yes | no | no |
| [`dory`](#dory) | B | medium | yes | no | no |
| [`gke-agent-sandbox`](#gke-agent-sandbox) | B | medium | yes | no | yes |
| [`gmi`](#gmi) | B | medium | yes | no | no |
| [`hyperbrowser`](#hyperbrowser) | B | medium | yes | no | yes |
| [`keln`](#keln) | B | medium | yes | no | no |
| [`koyeb`](#koyeb) | B | medium | yes | no | yes |
| [`lambda-microvm`](#lambda-microvm) | B | medium | yes | no | yes |
| [`lizard`](#lizard) | B | medium | yes | no | yes |
| [`maritime`](#maritime) | B | medium | yes | no | yes |
| [`nodus`](#nodus) | B | medium | yes | no | yes |
| [`oblien`](#oblien) | B | medium | yes | no | no |
| [`openreward`](#openreward) | B | medium | yes | ? | no |
| [`pilldrops`](#pilldrops) | B | medium | yes | no | yes |
| [`quave`](#quave) | B | medium | yes | no | no |
| [`rayrun`](#rayrun) | B | medium | yes | no | no |
| [`sprites`](#sprites) | B | medium | yes | yes | no |
| [`tencent`](#tencent) | B | low | yes | no | no |
| [`tensorlake`](#tensorlake) | B | high | yes | no | no |
| [`thunder`](#thunder) | B | high | yes | no | no |
| [`volcengine`](#volcengine) | B | low | yes | no | no |
| [`baseten`](#baseten) | C | medium | no | no | yes |
| [`boxcompute`](#boxcompute) | C | medium | no | no | no |
| [`buddy`](#buddy) | C | medium | no | no | yes |
| [`celesto`](#celesto) | C | high | no | no | yes |
| [`cyqle`](#cyqle) | C | low | no | no | no |
| [`dedalus`](#dedalus) | C | medium | no | no | no |
| [`depot`](#depot) | C | medium | no | no | yes |
| [`eqvps`](#eqvps) | C | medium | no | no | yes |
| [`fly`](#fly) | C | medium | no | no | yes |
| [`inngest`](#inngest) | C | medium | no | no | yes |
| [`kubi`](#kubi) | C | low | ? | no | yes |
| [`lightcone`](#lightcone) | C | medium | no | no | no |
| [`machine0`](#machine0) | C | medium | no | no | no |
| [`morph`](#morph) | C | medium | no | no | yes |
| [`munito`](#munito) | C | medium | no | no | no |
| [`offstage`](#offstage) | C | low | no | no | no |
| [`openpond`](#openpond) | C | low | ? | no | yes |
| [`prized`](#prized) | C | low | ? | no | no |
| [`quivvo`](#quivvo) | C | medium | no | no | no |
| [`railway`](#railway) | C | high | no | no | yes |
| [`saas-sandbox`](#saas-sandbox) | C | medium | ? | no | no |
| [`sandboxer`](#sandboxer) | C | medium | no | no | yes |
| [`solari`](#solari) | C | medium | no | no | yes |
| [`tama`](#tama) | C | medium | no | no | yes |
| [`together`](#together) | C | high | no | no | no |
| [`vers`](#vers) | C | medium | ? | no | yes |
| [`voidrun`](#voidrun) | C | medium | ? | no | no |
| [`nirvana`](#nirvana) | unknown | low | ? | ? | no |
| [`openci`](#openci) | unknown | low | ? | ? | no |
| [`zipbox`](#zipbox) | unknown | low | ? | ? | no |

## Category A: the provider injects the credential

### agental

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** outbound mode: open / blocked / allowlist
- **Granularity:** allowlist is IPv4 addresses and ranges only (no names), max 100 addresses
- **Limit to one host:** yes
- **Set where:** Template outbound rule (full rule sent each time) and per-sandbox `allow` at create
- **Egress field:** Sandbox create `allow: [IPv4/CIDR]` (SDK); template rule; exact REST key unverified
- **Enforced:** Platform-side; not available in every region (`network_policy_unavailable` error)
- **Plan:** Region-dependent availability
- **Native injection:** yes
- **Mechanism:** A variable set with a list of hosts is kept out of the sandbox: commands see a stand-in, and the proxy on the server swaps the real value into HTTPS requests to those hosts. Value sealed client-side to agental's key.
- **Injection field:** Template secrets (`template.secrets.set(...)`, `set_hosts(name, [hosts])`), overridable per sandbox; REST shape unverified
- **Matches on:** Host (1-10 per variable, wildcards allowed, PSL names refused); HTTPS only
- **Status:** Documented in SDK READMEs (vendor), GA status not stated
- **CA and env:** Create takes no env (variables live on templates); adapter writes an env file. Root on Ubuntu 24.04 VM, so CA install possible.
- **Adapter today:** POST /v1/sandboxes { size, templateId, ttlSeconds, onTimeout:'delete', metadata } with Idempotency-Key; env written to ENV_FILE via PUT /files after running.
- **Adapter change:** Use a template (or per-sandbox override) secret OPENAI_API_KEY with hosts ['api.openai.com']; optionally per-sandbox `allow` for B with the proxy's IPv4.
- **Caveats:** agental.io docs not fetchable; based on SDK README mirrors on GitHub. Secrets are template-scoped, so per-request keys need per-sandbox override (if REST supports it) or a per-key template. B needs a static proxy IP.
- **Sources:** <https://github.com/agental-io/agental-typescript>, <https://github.com/agental-io/agental-python>, <https://agental.io/llms.txt>, <https://agental.io/openapi.json>

### archil

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** default allow|deny plus allow/deny lists
- **Granularity:** IPv4, CIDR, lowercase domain patterns with * anywhere; domains matched by TLS SNI or HTTP Host on any port; no port field
- **Limit to one host:** yes
- **Set where:** create body (POST /api/sandboxes network.egress) and runtime PUT /api/sandboxes/{sid}/network (full replacement, running sandboxes only)
- **Egress field:** network: { egress: { default: 'deny', allow: [ 'proxy.example.com' | { target: 'api.openai.com', transform: { headers: { Authorization: 'Bearer ...' } }, forward_url?: 'https://...' } ], deny?: [...] } }
- **Enforced:** outside the Firecracker VM (Archil egress proxy with 'Archil egress CA')
- **DNS:** with domain rules, TCP without a hostname is denied; UDP follows address rules and default (UDP/443 denied); DNS specifics not documented
- **Plan:** paid (Developer/Team) only: free plan gets a managed allowlist (registries, git hosts, OS mirrors, model provider APIs) and create/update with a policy is rejected with sandbox_network_plan_required
- **Native injection:** yes
- **Mechanism:** egress allow rule objects with transform.headers set outbound HTTPS headers (overwriting sandbox-supplied values) at Archil's egress proxy; optional forward_url sends permitted requests to your own HTTPS endpoint
- **Injection field:** network.egress.allow[].{target, transform:{headers}}
- **Matches on:** domain pattern (first matching domain rule wins); applies to plaintext HTTP on any port and TLS whose ALPN offers HTTP; header names arbitrary
- **Status:** in current API types (@archildata/api-types 0.0.114); launch date not verified
- **CA and env:** env on create (already passed). Transforms require the client to trust the Archil egress CA (some regions present a public cert for targets one label under the port domain). Root/sudo inside not verified.
- **Adapter today:** src/providers/archil.ts create(): POST {base}/api/sandboxes?wait=true {name, vcpu_count, mem_size_mib, image_id|base_image, env: spec.env, max_ttl_seconds, idle_ttl_seconds:0}; no network field.
- **Adapter change:** Add `network: { egress: { default: 'deny', allow: [{ target: 'api.openai.com', transform: { headers: { Authorization: 'Bearer ' + key } } }, ...] } }` to the create body; on free plans skip it (403 sandbox_network_plan_required) and report C (managed allowlist cannot be set).
- **Caveats:** Paid plans only; free-plan managed allowlist already includes model provider APIs, so on free plans the key cannot be protected. docs.archil.com unreachable and no web results; verified only from @archildata/api-types 0.0.114 OpenAPI types (generated from docs.archil.com/api-reference/openapi.yaml) and the disk 1.19.0 SDK typings.
- **Sources:** <https://registry.npmjs.org/@archildata/api-types>, <https://registry.npmjs.org/disk/-/disk-1.19.0.tgz>, <https://docs.archil.com/api-reference/openapi.yaml>

### azure-sandboxes

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** Allowlist or denylist with a default action (Allow/Deny) and ordered first-match rules. It is an HTTP(S) egress proxy with Allow/Deny/Transform/Rewrite actions, plus L3/L4 transportRules and TDS/PostgreSQL sections. enforcementMode is Enforced or Audit.
- **Granularity:** HTTP: host glob pattern, path, methods and scheme (path and method need TLS inspection 'Full'). Transport: TCP or UDP, IPv4 CIDR and port. Webhook hooks can decide dynamically.
- **Limit to one host:** yes
- **Set where:** Per sandbox at create (inline `egressPolicy`, or `egressPolicyId` naming a sandbox-group policy), and changeable at runtime with POST /sandboxes/{id}/egresspolicy. Named policies are group resources (/egressPolicies).
- **Egress field:** CreateSandboxRequest.egressPolicy = {http:{defaultAction:'Deny', rules:[{name, match:{host, path?, methods?, scheme?}, action:{type:'Allow'|'Deny'|'Transform'|'Rewrite', headers?:[...]}}], trafficInspection:'Full'}, transportRules:{defaultAction:'Deny', rules:[{action, protocol:'Tcp'|'Udp', destination:'<ipv4 cidr>', port}]}, enforcementMode:'Enforced'} (SDK @azure/containerapps-sandbox 2.0.0-beta.1, api-version 2026-09-01-preview)
- **Enforced:** Outside the sandbox: a host-side egress proxy in front of the microVM. In Full inspection, non-HTTP traffic is blocked unless transport rules allow it.
- **DNS:** Reportedly no: UDP DNS answers arrive in every sandbox and DNS over TCP fails (GitHub issue #1878, user report). An open Q&A asks whether DNS is policy-controlled. Assume DNS exfiltration is possible.
- **Plan:** None found beyond the sandbox group. Sandboxes are GA (Ignite 2026), but the egress and secrets surface is in the 2026-09-01-preview data-plane API and SDK 2.0.0-beta.1.
- **Native injection:** yes
- **Mechanism:** A Transform rule on the egress proxy sets a request header whose value comes from a sandbox-group secret (or a managed-identity token). The value is added outside the sandbox, so the sandbox never holds it.
- **Injection field:** 1) PUT /subscriptions/{s}/resourceGroups/{rg}/sandboxGroups/{g}/secrets/{secretId}?api-version=2026-09-01-preview with {values:{OPENAI_API_KEY:'<real key>'}}. 2) In egressPolicy.http.rules: {name:'openai', match:{host:'api.openai.com'}, action:{type:'Transform', headers:[{operation:'Set', name:'Authorization', valueRef:{secretRef:{secretId, secretKey:'OPENAI_API_KEY', format:'Bearer {value}'}}}]}}
- **Matches on:** Host glob + optional path, methods and scheme; first match wins. Header operations are Set, Insert and Remove. Any host is allowed.
- **Status:** Preview API (2026-09-01-preview, SDK 2.0.0-beta.1, published 2026-11-24) on a GA product. Transform rules need trafficInspection 'Full', so the proxy MITMs TLS with its own root ('ADC Egress Proxy Root CA'), which the sandbox must trust. Users report intermittent CA mismatches on long-lived and stop/resumed sandboxes (#1749), a 'no-sni.invalid' certificate when the SNI ends after byte 1024 of the ClientHello (#1826), and no way to trust private upstream CAs (#1894).
- **CA and env:** Env: `environment` on create (the adapter passes spec.env there today, so a real key would land in the sandbox). Category A needs only a placeholder env var. CA: under Full inspection Azure's own CA must be trusted in the sandbox; adding our MITM proxy behind it would stack two MITMs. For B, writes to the trust store work through PUT /files and executeShellCommand.
- **Adapter today:** PUT https://management.{region}.azuredevcompute.io/.../sandboxGroups/{g}/sandboxes?api-version=2026-02-01-preview with {sourcesRef.diskImage, resources, labels, environment: spec.env, lifecycle}. No egress policy and no secrets.
- **Adapter change:** Bump apiVersion to 2026-09-01-preview. Per sandbox, PUT /secrets/sbr-<routerId> {values:{<NAME>: resolvedValue}}, then add `egressPolicy` to azureCreateBody(): http.defaultAction 'Deny' (or 'Allow' if the user wants open egress), a Transform rule per secret host (header Set Authorization with valueRef.secretRef {secretId:'sbr-<routerId>', secretKey, format:'Bearer {value}'}), trafficInspection 'Full', and transportRules {defaultAction:'Deny', rules:[]}. Put a placeholder (not the key) in `environment`. Delete the secret in kill() and in the sweep.
- **Caveats:** learn.microsoft.com and sandboxes.azure.com were unreachable for direct fetch here. Field names come from the official npm SDK's generated models; behaviour comes from search excerpts of the docs and GitHub issues. Secrets live at the sandbox-group level, so use one secret per sandbox and clean them up. The router identity's Data Owner role can read secrets (peek) and rewrite policies; the sandbox has no Azure credential unless agentIdentity is set. Transform rules need Full TLS inspection and that CA trusted, so clients with pinned CA bundles (e.g. certifi in Python) may need REQUESTS_CA_BUNDLE/SSL_CERT_FILE pointed at the system store.
- **Sources:** <https://www.npmjs.com/package/@azure/containerapps-sandbox>, <https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-egress-policies>, <https://sandboxes.azure.com/docs/sandboxes/sandbox/egress>, <https://techcommunity.microsoft.com/blog/appsonazureblog/azure-container-apps-sandboxes-now-generally-available/4559125>, <https://github.com/microsoft/azure-container-apps/issues/1749>, <https://github.com/microsoft/azure-container-apps/issues/1826>, <https://github.com/microsoft/azure-container-apps/issues/1878>, <https://github.com/microsoft/azure-container-apps/issues/1894>, <https://learn.microsoft.com/en-us/answers/questions/6044376/azure-container-apps-jobs-sandboxes-broker-only-eg>

### blaxel

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (domain), plus an opt-in firewall lockdown
- **Granularity:** hostname and wildcard domain (*.s3.amazonaws.com) via spec.network.proxy.allowedDomains / forbiddenDomains (allowedDomains wins if both are set). Docs also mention HTTP method and URL-path rules. No IP/CIDR or port allowlist found for the proxy. Dedicated egress gateways (static IPs) are separate and in private preview.
- **Limit to one host:** yes
- **Set where:** create-sandbox body spec.network. network.proxy can be replaced later with SandboxInstance.updateNetwork (PUT sandbox). network.firewall.rulesets is create-time only; changing it on an existing sandbox is rejected.
- **Egress field:** spec.network = { proxy: { allowedDomains: ["api.openai.com"], forbiddenDomains?: [], bypass?: [], routing?: [ProxyTarget] }, firewall: { rulesets: ["proxy"] } }. spec.network.allowedDomains / forbiddenDomains at the top level are deprecated aliases.
- **Enforced:** Without the firewall, the proxy relies on HTTP_PROXY/HTTPS_PROXY env vars, so it is advisory only. With firewall.rulesets ["proxy"], Blaxel locks down egress so traffic can only go through its proxy, including tools that ignore the proxy vars. Exactly where the lockdown runs is not documented. The SDK lists 'iptables' as a kernel extraArg and has a LOCKDOWN_ERROR code, which suggests it may be in-VM netfilter set up by the platform. Blaxel sandboxes run as root. Unverified whether root inside the VM could undo it.
- **Plan:** Proxy and firewall are in public preview ('not recommended for production'). The firewall runs only on Mark 3.0 infrastructure, not on Carbon (Mark 3.1). The adapter already sends generation mk3.
- **Native injection:** yes
- **Mechanism:** The platform egress proxy MITMs outbound HTTPS. Sandbox setup sets HTTP_PROXY/HTTPS_PROXY/NO_PROXY and installs a CA. Per-destination routing rules inject headers or body fields whose values reference {{SECRET:name}}. Secrets are either inline on the rule (write-only, encrypted at rest, never returned) or workspace secrets (upsertSecret, also write-only). Docs say the raw value never reaches the sandbox runtime. A Blaxel SDK PR notes that sandbox-api points HTTP(S)_PROXY at a 'credential-injecting loopback shim' (http://localhost:<port>) inside the sandbox. Whether that shim holds the secret value or only forwards to the platform proxy is unverified.
- **Injection field:** spec.network.proxy.routing = [{ destinations: ["api.openai.com"], headers: { Authorization: "Bearer {{SECRET:openai}}" }, secrets: { openai: "<real key>" } }]
- **Matches on:** destination domains (wildcards; ["*"] = all), then inject headers and/or body fields
- **Status:** public preview
- **CA and env:** Yes. Env goes in spec.runtime.envs at create (the adapter already does this). With the native proxy, Blaxel installs its own CA and sets the proxy vars. For a router MITM proxy instead, write the CA via the sandbox filesystem API and run update-ca-certificates through /process (runs as root).
- **Adapter today:** /home/user/sandboxrouting/src/providers/blaxel.ts posts the create body itself (the calls @blaxel/core makes) to https://api.blaxel.ai/v0 with metadata.name and spec.{region, runtime:{image, memory, ports, envs, generation:'mk3', ttl}}. It passes env. It sets no spec.network.
- **Adapter change:** Add spec.network to the create body: { proxy: { allowedDomains: [<hosts the caller allows>, "api.openai.com"], routing: [{ destinations: ["api.openai.com"], headers: { Authorization: "Bearer {{SECRET:k0}}" }, secrets: { k0: <resolved op:// value> } }] }, firewall: { rulesets: ["proxy"] } }. Keep generation 'mk3' (Carbon/Mark 3.1 has no firewall). Set OPENAI_API_KEY in the sandbox to a dummy placeholder. Category B fallback: proxy.allowedDomains=[routerProxyHost] plus firewall rulesets ['proxy']. That chains through Blaxel's own MITM proxy, so prefer the native path.
- **Caveats:** Preview feature. Firewall is create-time only and Mark 3.0 only. The in-sandbox loopback shim is a possible place the secret could live, so confirm before claiming 'never enters the sandbox'. Without firewall rulesets the proxy is bypassable. Whether DNS/UDP are restricted is undocumented. docs.blaxel.ai could not be fetched from this session (blocked); field shapes come from @blaxel/core 0.3.42 generated types, doc claims from search snippets.
- **Sources:** <https://docs.blaxel.ai/Sandboxes/Proxy>, <https://docs.blaxel.ai/Sandboxes/Proxy-domains>, <https://docs.blaxel.ai/Sandboxes/Proxy-secrets-injection>, <https://docs.blaxel.ai/Infrastructure/Dedicated-egress-gateways>, <https://blaxel.ai/blog/sandbox-egress-control-outbound-allow-listing>, <https://github.com/blaxel-ai/sdk-typescript/pull/461>, <https://www.npmjs.com/package/@blaxel/core>

### boat

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** open / deny / allowlist (default follows the environment's policy, which is open when unset)
- **Granularity:** domain (TCP 443 by SNI, TCP 80 by Host), wildcard (*.github.com covers the apex and all subdomains), public IP or CIDR (all protocols and ports). No scheme/port/path. 1 to 100 entries.
- **Limit to one host:** yes
- **Set where:** create body (network), runtime PUT /sandboxes/{id}/network, or per environment (inherited). The API key needs the network.write action. In org environments with a policy, only owners/admins can override.
- **Egress field:** POST /api/v1/sandboxes { network: { mode: 'allow', allow: ['proxy.example'], inbound?: 'open'|'boat-only' } }
- **Enforced:** Outside the sandbox, by the host (FAQ: 'Boat enforces it outside the sandbox'). Create returns 409 network_policy_unsupported when no host can enforce it.
- **Plan:** none stated (trial: 2 concurrent, 2 h TTL)
- **Native injection:** yes
- **Mechanism:** AI credentials proxy plus credential profiles. Keys for openai-api-key, anthropic-api-key and other listed providers, or 'custom APIs' (name, secret, public HTTPS base URL), are stored in a credential profile (encrypted, never returned). With the account-wide proxy switch on, sandboxes get placeholder keys and <NAME>_BASE_URL pointing at Boat's proxy, which adds the real key in flight. In environments, proxyAiCredentials works only with safeForThirdParties:true. Per-sandbox blocking is available (setSandboxAiAccess). This is a base-URL gateway, not transparent MITM.
- **Injection field:** PUT /credential-profiles/{profile}/keys/openai-api-key {value}; custom API: SetCustomApiRequest {value, baseUrl}; enable the proxy (UpdateAiProxyRequest {enabled:true}); sandbox create {environment} where the environment sets credentialProfileId (+ safeForThirdParties/proxyAiCredentials)
- **Matches on:** per provider credential id or custom API base URL. Clients must use the injected *_BASE_URL.
- **Status:** shipped in public API v1 (@boatdev/sdk 1.15.0). Billing/pricing applies to proxied AI traffic (AiProxySettings.pricing).
- **CA and env:** Yes. env at create (the adapter passes spec.env). Files can be written under /home/user or /tmp; run update-ca-certificates via /commands (sudo not verified).
- **Adapter today:** /home/user/sandboxrouting/src/providers/boat.ts POSTs https://boat.dev/api/v1/sandboxes with {type, ttlSeconds, env, labels, environment: spec.nativeTemplate}. No network field and no credential profile.
- **Adapter change:** Category B: add network:{mode:'allow', allow:[routerProxyHost]} to the create body (domain only on 443/80, else an IP/CIDR). Category A: store the key in a dedicated credential profile (PUT /credential-profiles/{p}/keys/openai-api-key) or as a custom API, turn on the AI proxy, and create the sandbox in an environment bound to that profile. The OpenAI client then uses the injected placeholder key and base URL.
- **Caveats:** The native path stores the key in a persistent account/org profile and needs an account-wide proxy switch, which is heavier than per-sandbox injection and billed. Not transparent: it needs base-URL support in the client. docs.boat.dev was unreachable from this session; details come from @boatdev/sdk 1.15.0 OpenAPI-generated models and search snippets.
- **Sources:** <https://docs.boat.dev/faq>, <https://docs.boat.dev/cli-reference>, <https://docs.boat.dev/environments/access>, <https://docs.boat.dev/integrated-agents/keys>, <https://docs.boat.dev/api/v1>, <https://alchemy.run/boat/security/credential-profiles/>, <https://www.npmjs.com/package/@boatdev/sdk>

### boxd

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist (empty = unrestricted, ['none'] = nothing)
- **Granularity:** hostname, *.wildcard, public IPv4 address or CIDR. HTTP/HTTPS are admitted by hostname, everything else by address (addresses of allowlisted names are learned as the machine resolves them). Hosts of bound secrets are always admitted.
- **Limit to one host:** yes
- **Set where:** machine spec at create (spec.egress), or runtime machines.setEgressAllow(id, entries) / updateSpec. Takes effect within about a second.
- **Egress field:** machines.create({ spec: { egress: ['proxy.example'], secrets: ['OPENAI'] , ... } }) or machines.setEgressAllow(id, ['proxy.example']) (gRPC, no REST)
- **Enforced:** provider-side (admits by hostname for HTTP(S) and by address otherwise, which implies a host proxy/filter outside the KVM microVM). Not documented as in-guest.
- **Plan:** none stated
- **Native injection:** yes
- **Mechanism:** Domain-bound secrets. secrets.set(name, value, {domains, replaceIn}) means the machine only ever holds an opaque bxds_... placeholder. The real value is substituted into HTTPS requests to exactly those hosts on the way out, never over plain HTTP, and scrubbed back to the placeholder in responses. Placeholders are stable across rotation. replaceIn limits substitution to url/headers/body.
- **Injection field:** boxd.secrets.set('OPENAI_API_KEY', <key>, { domains: ['api.openai.com'], replaceIn: ['headers'], scope: 'unattached' }), then the machine spec lists secrets: ['OPENAI_API_KEY'] (create spec or updateSpec)
- **Matches on:** host (exact or *.wildcard), then request part (url/headers/body)
- **Status:** shipped in @boxd-sh/sdk 0.3.8 (status label not stated)
- **CA and env:** Yes. env at create (the adapter passes spec.env), file copy and exec. A CA can be installed (root assumed). The native secret path needs no router CA, since boxd does the substitution.
- **Adapter today:** /home/user/sandboxrouting/src/providers/boxd.ts calls @boxd-sh/sdk client.machines.create({name, image, env, labels, isolated:true, deleteAfter, region, config:{vcpu, memory}}) via gRPC :9443. No egress or secrets.
- **Adapter change:** Image-form create can't take egress or secrets (they live in the spec), so after create call machines.setEgressAllow(id, [...callerHosts]) and machines.updateSpec(id, {secrets:[name]}). Create the secret first with secrets.set(name, key, {domains:['api.openai.com'], replaceIn:['headers'], scope:'unattached'}). Alternatively switch to spec-based create. Category B fallback: setEgressAllow(id, [routerProxyHost]).
- **Caveats:** Secrets are org/user-level named objects (scope 'unattached' reaches only machines whose spec lists them), so the router needs unique names and cleanup. Secrets reach new shells/exec only after updateSpec. Whether isolated:true machines accept spec secrets was not verified (isolated blocks integrations, and the SDK suggests giving them an API key as a secret). The boxd.sh docs were unreachable; findings come from @boxd-sh/sdk 0.3.8 type docs.
- **Sources:** <https://www.npmjs.com/package/@boxd-sh/sdk>, <https://pypi.org/project/boxd/>, <https://boxd.sh/pricing>

### boxlite

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off plus allowlist (outbound.mode enabled|disabled, outbound.allowNet). An empty allowNet means unrestricted.
- **Granularity:** hostname, wildcard hostname, IPv4, IPv4 CIDR (validator message: 'expected a hostname, wildcard hostname, IPv4 or IPv4 CIDR'). No port granularity found.
- **Limit to one host:** yes
- **Set where:** box create options (network), and at runtime with box.network.updateOutbound({mode, allowNet})
- **Egress field:** SDK: network: { outbound: { mode: 'enabled', allowNet: ['proxy.example'] }, inbound?: {...} }. REST JSON: network.outbound.allow_net. Legacy network:{mode, allowNet} still accepted.
- **Enforced:** Outside the guest, in the host-side gvproxy userspace network stack (allow_net_filter.go). Both TCP and UDP to unmatched destinations are blocked ('allowNet TCP/UDP: blocked'). The guest cannot undo it with iptables.
- **Plan:** BoxLite Cloud has no standing free tier. Whether the cloud server applies every local option is partly unverified: the SDK marks network rate limits as local-only, but not allowNet or secrets.
- **Native injection:** yes
- **Mechanism:** secrets: the host gvproxy MITMs HTTPS with a per-box CA, which is appended to the guest's /etc/ssl/certs/ca-certificates.crt. It replaces a placeholder (default <BOXLITE_SECRET:name>) in requests to the secret's hosts with the real value, which per the SDK type 'never enters the guest VM'. Recent releases limit substitution to headers. PR #1596 (breaking; merge not confirmed) narrows it further to Authorization / X-API-Key / Api-Key, after issue #1500 showed body substitution could leak the key via reflection. Injection happens on HTTPS port 443 only. A non-empty allowNet automatically includes the secret's hosts (PR #1480).
- **Injection field:** secrets: [{ name: 'openai', value: <key>, hosts: ['api.openai.com'], headers: { Authorization: 'Bearer {value}' }, placeholder?: '<BOXLITE_SECRET:openai>' }]. The headers map is required and non-empty.
- **Matches on:** host list, then header templates
- **Status:** shipped in SDK 0.16.1 (open-source runtime). Support in BoxLite Cloud REST is inferred: the REST BoxOptions serialise 'secrets', and it is not in the local-only list. Medium confidence.
- **CA and env:** Env yes (env: [{key, value}] at create; the adapter passes it). Per third-party notes, BoxLite installs its own MITM CA into the guest bundle. Node needs NODE_EXTRA_CA_CERTS. For a router proxy, write the CA with box.copyIn/exec and run update-ca-certificates (guest user configurable; root by default in OCI images).
- **Adapter today:** /home/user/sandboxrouting/src/providers/boxlite.ts uses @boxlite-ai/boxlite JsBoxlite.rest(...).create({image, cpus, memoryMib, env:[{key,value}], autoStop}). It passes env. No network or secrets.
- **Adapter change:** Add to create(): secrets: [{ name: 'openai', value: <resolved key>, hosts: ['api.openai.com'], headers: { Authorization: 'Bearer {value}' } }], network: { outbound: { mode: 'enabled', allowNet: [<caller hosts>] } }. Set env OPENAI_API_KEY to the placeholder. Category B fallback: allowNet: [routerProxyHost].
- **Caveats:** Empty allowNet means open, so always set it. Substitution scope changed across releases (body/URL substitution was removed), so pin an SDK version and test. Secret injection is HTTPS:443 only. Cloud support for secrets is not verified live. docs.boxlite.ai was unreachable from this session; findings come from the SDK 0.16.1 types and README, strings in the native binary, and GitHub issue/PR titles via search.
- **Sources:** <https://www.npmjs.com/package/@boxlite-ai/boxlite>, <https://github.com/boxlite-ai/boxlite>, <https://github.com/boxlite-ai/boxlite/issues/1500>, <https://github.com/boxlite-ai/boxlite/pull/1516>, <https://github.com/boxlite-ai/boxlite/pull/1596>, <https://github.com/boxlite-ai/boxlite/pull/1480>, <https://github.com/jonaswre/boxlite-quick/issues/2>, <https://github.com/sidevworks/vscode-boxlite-cloud>, <https://docs.boxlite.ai/cloud/pricing>

### briq

**A**, confidence low. Checked 2026-12-04.

- **Egress control:** allowlist (empty list = deny all)
- **Granularity:** exact ASCII hostnames only (no wildcard, IP, port); 'Restrict outbound HTTPS on port 443'; max 100
- **Limit to one host:** yes
- **Set where:** create field (BriqSpec / recipe field)
- **Egress field:** POST /v1/briqs body `egress: {hosts: ["proxy.example.com"]}`
- **Enforced:** unknown ('requires a supporting runtime')
- **Plan:** Standalone sandboxes only; requires a supporting runtime
- **Native injection:** ?
- **Mechanism:** Env secrets can be bound to hosts and locations: env value `{secret: NAME, value, hosts: [...], locations: ["header"|"body"], scope: "team"|"boot"}`; `briq secrets` lists 'names, hosts and where they go; never a value'. Strongly suggests host-scoped substitution, but whether the sandbox only sees a placeholder is not stated in the CLI.
- **Injection field:** POST /v1/briqs body `env: {OPENAI_API_KEY: {secret: "NAME", value: "...", hosts: ["api.openai.com"], locations: ["header"]}}`; also POST /v1/secrets
- **Matches on:** host (exact or *.), location header/body
- **Status:** unverified
- **CA and env:** Yes: `env` at create; files PUT; custom OCI image allows baking the CA.
- **Adapter today:** POST /v1/briqs {recipe: "sandbox", name, size, image, env, sleep, wait}; no egress.
- **Adapter change:** A: pass the key as a host-bound env secret object (verify placeholder semantics first). B fallback: `egress: {hosts: [<proxy hostname>]}` with the proxy on port 443.
- **Caveats:** Egress is 443-only exact hostnames; unclear whether non-443 / UDP is blocked when egress is set and whether a CONNECT proxy on 443 passes (may be SNI-filtered). Injection semantics unverified. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@briq-cloud/cli/v/0.2.1>, <https://briq.cloud/docs/api/overview.md>, <https://api.briq.cloud/v1/openapi.json>

### cathedral

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** modes: internet | deny_all | allowlist (plus `none`, which has no interface). Changeable live.
- **Granularity:** hostnames and *.suffix wildcards (TCP 80/443 only, via SNI or Host at the hotel proxy; `host:443` opens TLS only); IPv4 addresses and CIDRs (every port). At most 256 entries. No IPv6. Private and link-local ranges are always dropped.
- **Limit to one host:** yes
- **Set where:** create `network`, then PUT /v1/sandboxes/{id}/network (needs an Idempotency-Key, or it answers 422). A create without a network fails closed to deny_all.
- **Egress field:** native: network:{mode:"allowlist", allow:["<proxy public IPv4>/32"]}. Client form (what ctcli sends): network:"allowlist", network_allow:[...].
- **Enforced:** outside the room: hotel nftables (ip+bridge), a hotel DNS resolver, and an egress proxy on the gateway. Rooms are runsc (gVisor) containers in an SEV-SNP VM. The room can't change the policy, and MAC/IP port binding stops spoofing.
- **DNS:** yes. All DNS goes to the hotel resolver, which answers allowed names only (NXDOMAIN; REFUSED under deny_all).
- **Plan:** prepaid credit; feature needs hotels with ROOM_EGRESS on (default)
- **Native injection:** yes
- **Mechanism:** Egress credentials (#304). The hotel egress daemon stores the secret and, on plain-HTTP requests from the room to a credential host, strips any header of that name, adds the value, and sends the request over TLS to port 443 with full certificate checks. No MITM CA: the room must call http://host. Port 443 from the room stays a TLS pass-through with no credential.
- **Injection field:** PUT /v1/secrets/<NAME> {value:"Bearer sk-..."} (the full header value). Policy: network:{mode:"allowlist", allow:["api.openai.com"], credentials:[{host:"api.openai.com", header:"Authorization", secret:"<NAME>"}]}.
- **Matches on:** one exact hostname per entry (it must be allowlisted), at most 16 per room; a single header
- **Status:** shipped in the cathedral-sandbox room kit and broker (PR #307). Exposure on the public cathedral.computer API isn't confirmed against its OpenAPI (unreachable from this session).
- **CA and env:** env_vars at create (the adapter sends them). Files only under /work, so writing a CA into /usr/local/share/ca-certificates may not be possible through the files API (an exec may be able to, as room root under gVisor). Native injection needs no CA, only OPENAI_BASE_URL=http://api.openai.com/v1.
- **Adapter today:** src/providers/cathedral.ts: POST /v1/sandboxes {required_hardware, template, image, network: options.network ?? "internet", lifetime_seconds, max_spend_usd, env_vars, labels}. Egress is open by default.
- **Adapter change:** Category A: PUT /v1/secrets/SBR_<HASH> {value:"Bearer <key>"} (once per key), then create with network {mode:"allowlist", allow:["api.openai.com"], credentials:[{host:"api.openai.com", header:"Authorization", secret:"SBR_<HASH>"}]}, env OPENAI_API_KEY=dummy and OPENAI_BASE_URL=http://api.openai.com/v1. Category B: network {mode:"allowlist", allow:["<proxy IPv4>/32"]}. A hostname entry only works on 80/443 and the hotel checks SNI/Host, so a CONNECT proxy needs an IP entry or a TLS-wrapped (https://) proxy on 443. Stop defaulting to "internet" when the caller asked for protection.
- **Caveats:** Credential injection needs clients to speak plain HTTP to the host. Clients that force HTTPS (most SDKs default to https://) need a base-URL override, and HTTP/2-only clients won't work. The upstream's response is passed unchanged, so a host that echoes headers leaks the value. Whether the stock e2b SDK path (sandbox.cathedral.computer) honours E2B allowOut is unknown. All evidence comes from the open-source broker and room-kit READMEs, not the hosted API docs.
- **Sources:** <https://github.com/cathedralai/cathedral-sandbox/blob/main/room-kit/README.md>, <https://github.com/cathedralai/cathedral-sandbox/blob/main/broker/README.md>, <https://github.com/cathedralai/cathedral-sandbox/blob/main/cathedral/sandbox_api.py>, <https://github.com/cathedralai/cathedral-sandbox/pull/307>, <https://github.com/cathedralai/cathedral-sandbox/issues/304>, <https://github.com/cathedralai/cathedral-sandbox/pull/294>, <https://github.com/cathedralai/cathedral-sandbox/pull/505>, <https://github.com/roykollensvendsen/dev-org/issues/341>, <https://cathedral.computer/openapi.json>

### chalk

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + CIDR denylist (NetworkPolicy); for HOST compute class missing/empty policy = deny all
- **Granularity:** hostname map allowed_hosts{host: rules}; CIDR allowed_routes with port ranges; denied_routes CIDRs (take precedence); per-rule match on path/method/query/header
- **Limit to one host:** yes
- **Set where:** create (ChalkContainerSpec.network_policy, field 16, in chalk.sandbox.v2.SandboxService/CreateSandbox spec)
- **Egress field:** spec.networkPolicy: {allowedRoutes: [], allowedHosts: {"proxy.example.com": {rules: []}}}
- **Enforced:** platform egress proxy on the host (HOST compute class, gVisor runtime); requests are matched/transformed at HTTP level, so Chalk terminates TLS. K8S compute class support not documented (SDK says scaling groups on Kubernetes do not support network_policy).
- **Plan:** none found
- **Native injection:** yes
- **Mechanism:** Placeholder substitution: sandbox env var holds '__chalk-secret-<uuid>'; NetworkTransformer.headers_secrets maps placeholder -> Chalk secret name; the network policy replaces the placeholder wherever it appears in outbound header values to the listed hosts. Secret value stored via chalk.server.v1.EnvironmentSecretsService/UpsertSecret (optionally scoped to the sandbox). SDK helper: Sandbox(...).add_credentials('api.openai.com', Secret...).
- **Injection field:** spec.networkPolicy.allowedHosts["api.openai.com"].rules[].transform[].headersSecrets {"__chalk-secret-xyz": "<chalk secret name>"} + spec.envVars {OPENAI_API_KEY: "__chalk-secret-xyz"}; secret via EnvironmentSecretsService/UpsertSecret {name, config:{literal:<value>}, scope}
- **Matches on:** destination host (exact or pattern) + optional path/method/query/header matchers; substitution only in ordinary header values (not authority/framing/hop-by-hop)
- **Status:** shipping in SDK chalkcompute 2.15.2 (GA status not stated)
- **CA and env:** Env yes (envVars). CA needed only for Category B; for A the platform proxy handles TLS. Files via exec fallback.
- **Adapter today:** src/providers/chalk.ts: Connect-JSON chalk.sandbox.v2.SandboxService/CreateSandbox with spec {name, image, entrypoint, tags, lifetime, resources, envVars, computeClass: COMPUTE_CLASS_K8S}; no network policy.
- **Adapter change:** Upsert a scoped secret (EnvironmentSecretsService/UpsertSecret), add spec.envVars[OPENAI_API_KEY] = placeholder and spec.networkPolicy.allowedHosts['api.openai.com'] = {rules:[{transform:[{headers:{}, headersSecrets:{<placeholder>: <secretName>}}]}]}. Likely requires switching computeClass to COMPUTE_CLASS_HOST, which breaks the adapter's unary ExecCommand (HOST exec is bidi-stream only).
- **Caveats:** docs.chalk.ai unreachable; evidence from PyPI chalkcompute 2.15.2 (_sandbox.py add_credentials, _containerspec.py NetworkPolicy, generated chalk/container/v1 protos). Main blocker: policy semantics documented for HOST containers; adapter uses K8S class. Connect-JSON field casing (networkPolicy, allowedHosts, headersSecrets) inferred from proto JSON names.
- **Sources:** <https://pypi.org/project/chalkcompute/2.15.2/>, <https://docs.chalk.ai/docs/compute/sandbox>, <https://docs.chalk.ai/docs/compute/securing-sandboxes>, <https://docs.chalk.ai/compute-docs/sandbox.md>

### cloudflare

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** enableInternet on/off plus per-host outbound interception, allowedHosts / deniedHosts (Container class)
- **Granularity:** hostname or ip:port for intercept handlers; hostnames for allowed/denied lists
- **Limit to one host:** yes
- **Set where:** inside the user's bridge Worker (Durable Object): ctx.container.start({enableInternet:false}) + interceptOutboundHttp(s)(addr, binding) / interceptAllOutboundHttp; Container class also has setAllowedHosts/setOutboundByHost at runtime
- **Egress field:** bridge contract today: POST /sandboxes {id, env, timeoutSec, internet}; would need e.g. {egress:{allow:[...]}, credentials:[{host, headers}]}
- **Enforced:** Cloudflare container network layer; outbound handlers run in the Workers runtime outside the container
- **DNS:** with enableInternet:false only intercepted/allowed traffic leaves; DNS behaviour not documented
- **Plan:** Workers Paid; requires @cloudflare/containers >= 0.3.0 / @cloudflare/sandbox >= 0.8.9 (2026-04-13 changelog)
- **Native injection:** yes
- **Mechanism:** Outbound Workers: interceptOutboundHttps(host, binding) routes the container's HTTPS for that host to Worker code, which adds the credential and fetch()es upstream. Each sandbox gets a unique ephemeral CA, placed in the container and trusted by default. The router's own bridge Worker would be the broker (holds the key in DO storage/props, never in the container).
- **Injection field:** Worker-side: ctx.container.interceptOutboundHttps('api.openai.com', binding) (workers-types Container) or Container.outboundByHost / setOutboundByHost(host, method, params)
- **Matches on:** anything the Worker code wants (host, path, method, headers) — fully programmable
- **Status:** GA (Sandboxes GA April 2026; changelog 2026-04-13)
- **CA and env:** env via container.start({env}); Cloudflare installs its own per-sandbox CA for intercepted HTTPS, so no router CA needed. Container image is the template Dockerfile (root by default).
- **Adapter today:** src/providers/cloudflare.ts create(): POST {CLOUDFLARE_SANDBOX_URL}/sandboxes {id, env: spec.env, timeoutSec, internet: options.internet ?? true}; templates/cloudflare-worker/src/index.ts calls ctx.container.start({env, enableInternet}) with no interception.
- **Adapter change:** Extend the bridge contract with {internet:false, allowHosts:[...], inject:[{host:'api.openai.com', headers:{Authorization:'Bearer ...'}}]}; in the Worker store inject rules in DO storage and call container.interceptOutboundHttps(host, <Worker entrypoint that adds headers>) before running code; bump template dep to verify API.
- **Caveats:** Brokering lives in the router-deployed Worker, so it needs a template change and redeploy by each user; the key transits to the user's own Worker over TLS. Verified interfaces in @cloudflare/workers-types and @cloudflare/containers 0.3.7; docs host unreachable (search snippets only).
- **Sources:** <https://developers.cloudflare.com/changelog/post/2026-04-13-sandbox-outbound-workers-tls-auth/>, <https://blog.cloudflare.com/sandbox-auth/>, <https://developers.cloudflare.com/sandbox/concepts/security/>, <https://developers.cloudflare.com/sandbox/sdk/guides/outbound-traffic/>, <https://registry.npmjs.org/@cloudflare/containers/-/containers-0.3.7.tgz>, <https://registry.npmjs.org/@cloudflare/workers-types>

### daytona

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** v0 API: networkBlockAll on/off, networkAllowList (CIDR), domainAllowList (hostnames) — per docs mutually exclusive; v2 API: network_policy {block_all, allow_cidrs, allow_domains, outbound_proxy}
- **Granularity:** hostname and *. wildcard; IPv4/CIDR; no ports
- **Limit to one host:** ?
- **Set where:** create body (POST /sandbox) and runtime (v0: PUT /sandbox/{idOrName}/network-settings; v2: PUT /sandboxes/{id}/network-policy with If-Match etag)
- **Egress field:** v0: domainAllowList: 'proxy.example.com' (comma-separated string), networkBlockAll: boolean, networkAllowList: 'a.b.c.d/32,...', outboundProxyUrl: string. v2: network_policy: { allow_domains: [...], allow_cidrs: [...], block_all, outbound_proxy: {url, credentials_secret} }
- **Enforced:** runner-side iptables applied to the sandbox container (SDK docstring for updateNetworkSettings); outboundProxyUrl + domainAllowList transparently redirects 80/443 at the network layer 'which cannot be bypassed from inside'. Code runs as root inside the container (Isolation doc).
- **DNS:** not documented
- **Plan:** Org-tier network limits apply on top and cannot be changed by admins; 'essential services' (package registries etc.) stay reachable even with an allowlist, so exactly-one-host is not achievable on lower tiers
- **Native injection:** yes
- **Mechanism:** Domain-scoped Secrets: the sandbox env var holds an opaque placeholder (dtn_secret_<id>); Daytona's outbound proxy terminates TLS with its own CA (/etc/rlp/ca.pem, bundle /etc/rlp/ca-bundle.pem) and substitutes the real value only in HTTPS request headers to the secret's allowed hosts. Cleartext HTTP is never substituted.
- **Injection field:** 1) POST /secret {name, value, hosts:['api.openai.com'], description?} (org-scoped, name unique). 2) create body: secrets: [{ 'OPENAI_API_KEY': '<secret name>' }]. Runtime replace via sandbox.replaceSecrets / PUT .../secrets. v2: secrets: [{name, env}] with allowed_domains on the secret.
- **Matches on:** host (exact or *. wildcard) of HTTPS requests; placeholder substituted in headers; omitting hosts leaves the secret unrestricted (router must always set hosts)
- **Status:** available in @daytona/sdk 2.8.0 (v0 namespace) and the new v2 API; no beta marker found
- **CA and env:** env on create (already passed); runs as root so a CA can be installed by a first command. Daytona's own proxy already MITMs with its CA (/etc/rlp/ca.pem) when secrets/proxy are in use; a router MITM CA would chain behind/compete with it — prefer native secrets.
- **Adapter today:** src/providers/daytona.ts create(): POST {api}/sandbox (v0 REST, app.daytona.io/api) with {snapshot|buildInfo, env: spec.env, labels, target, cpu, memory, ttlMinutes, autoStopInterval:0, autoDeleteInterval:0}; no network or secrets fields.
- **Adapter change:** Before create: POST /secret {name: 'sbr-<id>-openai', value: key, hosts: ['api.openai.com']}; in create body add secrets: [{OPENAI_API_KEY: 'sbr-<id>-openai'}] (and optionally domainAllowList: 'api.openai.com,...'); DELETE /secret/{id} on kill. Do not pass the key in env.
- **Caveats:** Secrets are org-level named objects, so the router must create/delete one per sandbox (or per key) and clean up on failure. A new v2 API (api.daytona.com, @daytona/sdk daytona.v2) exists alongside v0; the adapter speaks v0. Tier-based firewall: lower tiers restricted to essential services and cannot be widened; whether api.openai.com counts as essential not verified. Docs host daytona.io unreachable from this session; verified from @daytona/sdk 2.8.0 + @daytona/api-client 0.234.3 types and search snippets.
- **Sources:** <https://registry.npmjs.org/@daytona/sdk/-/sdk-2.8.0.tgz>, <https://registry.npmjs.org/@daytona/api-client/-/api-client-0.234.3.tgz>, <https://www.daytona.io/docs/en/v2/secrets/>, <https://www.daytona.io/docs/en/network-limits>, <https://www.daytona.io/docs/en/isolation>, <https://www.daytona.io/docs/en/typescript-sdk/secret/>

### digitalocean

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** Allowlist. Absent means unrestricted; `egress: none` or an empty list denies everything; a host list allows only those hosts. The server intersects the list with tenant and platform policy.
- **Granularity:** Hostnames (allow_hosts) and exact IPv4/IPv6 addresses (allow_ips, no CIDR). Ports aren't mentioned. Optionally the egress goes into a customer VPC (vpc_uuid/subnet_uuid, fixed at create).
- **Limit to one host:** yes
- **Set where:** Per session at create, in the environment spec. Live updates go through the session update (applies on the next connection; must be enabled for the team, else 403). A session created unrestricted with no URL-bound secrets can't gain an allowlist later.
- **Egress field:** YAML spec (application/x-yaml) on POST /v2/harness-runtime/sessions: `egress: {allow_hosts: [proxy.example.com], allow_ips: [203.0.113.10]}`, `egress: none`, or a bare host list. JSON envelope: egress {allow:[{host}], allowIps:[...], vpcUuid, subnetUuid, unrestricted}.
- **Enforced:** Outside the guest: an egress proxy in front of the microVM (DO blog). Sandbox commands run as root in /workspace.
- **DNS:** Unknown.
- **Plan:** None found. Live updates need the team feature. URL-bound secrets are rolling out progressively.
- **Native injection:** yes
- **Mechanism:** URL-bound (scoped) secrets. The value goes into DO's Secrets Manager. The sandbox gets only a short-lived handle under the same env-var name, and the egress proxy redeems the handle and attaches the real credential to requests matching the URL.
- **Injection field:** Environment spec `secrets: {OPENAI_API_KEY: {value: '<real key>', url: 'https://api.openai.com', scheme: 'bearer'}}`. scheme 'bearer' sends Authorization: Bearer <value>; 'raw' sends the value exactly as stored.
- **Matches on:** Exact hostname + optional path prefix, https only, no wildcards, IPs, ports or query. Up to 16 per session (storage mounts count against it). With an allowlist, the bound host is added to it automatically.
- **Status:** Documented, rolling out progressively. Where it isn't live, the agent gets a handle the destination rejects (auth failures). Not documented: whether the header can be anything but Authorization (e.g. Anthropic's x-api-key) and how the proxy's TLS interception is trusted inside the guest.
- **CA and env:** Env: spec env refuses credential-shaped names (the adapter writes an env file over exec instead), and plain `secrets` without url are injected as env, i.e. inside the sandbox. CA: commands run as root, so the CA can be written over /sandbox/exec and installed with update-ca-certificates. Category A needs no CA of ours.
- **Adapter today:** POST /v2/harness-runtime/sessions with a YAML spec {name, harness: none, size, template?, labels}, then writes spec.env to ENV_FILE with /sandbox/exec (stdin). No egress or secrets sections. kill deletes the session and its Environment Config.
- **Adapter change:** Extend digitaloceanSpec() to emit a `secrets:` map with {value, url, scheme} for each secret the router protects (from the resolved op:// value), and optionally `egress:` (allow_hosts / allow_ips or none). Keep those names out of the env file. If a secret targets a header other than Authorization, refuse or fall back to warning.
- **Caveats:** docs.digitalocean.com was unreachable for direct fetch. Field semantics come from DigitalOcean's public OpenAPI repo (specification/resources/agents/models/definitions.yml, 2026-12-03) and search excerpts of the secrets/egress/environment-spec pages. With allow_hosts, the platform unions in its default hosts (GitHub, DO registry, model endpoints), so 'exactly one host' only holds with an IP-only list (allow_ips without allow_hosts doesn't trigger the union). Deny-all can't combine with URL-bound secrets (400). Each create saves the secret in an Environment Config that the adapter already deletes on kill.
- **Sources:** <https://github.com/digitalocean/openapi/blob/main/specification/resources/agents/models/definitions.yml>, <https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/concepts/secrets/>, <https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/concepts/egress/>, <https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/reference/environment-spec/>, <https://docs.digitalocean.com/reference/api/reference/harness-runtime/>, <https://www.digitalocean.com/blog/how-digitalocean-manages-credentials-for-autonomous-agents>, <https://github.com/digitalocean/godo/pull/1241>

### docker-cloud

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** Allowlist/denylist: mode allowAll|denyAll with allowNetworks/denyNetworks, layered with the account's Docker governance policy (deny wins across layers).
- **Granularity:** Exact network names (host or host:port) or CIDRs. No method, path or protocol rules in cloud.
- **Limit to one host:** yes
- **Set where:** Per sandbox, inline at create (`networkPolicies`) or by referencing governance policies (`policyIds`), immutable afterwards. Account default through governance (sbx --cloud policy init deny-all, or app.docker.com).
- **Egress field:** POST /v1/sandboxes body `networkPolicies: [{mode:'denyAll', allowNetworks:['proxy.example.com:443'], denyNetworks:[]}]`
- **Enforced:** Outside the sandbox: Docker's proxy in front of each microVM (forward proxy for HTTP(S), transparent proxy for other TCP). The agent user is non-root with sudo in the VM, which doesn't help bypass the proxy.
- **DNS:** Per the local-sandbox security docs, yes: DNS goes through an internal resolver that enforces policy, UDP is off by default and ICMP is blocked. Not separately confirmed for cloud.
- **Plan:** Experimental. Pay-as-you-go with a card. Organization governance policy can't be edited with sbx.
- **Native injection:** yes
- **Mechanism:** Cloud secret store plus Docker's egress proxy. The sandbox gets a placeholder in an env var, and the proxy sets the header (e.g. Authorization: Bearer <secret>) on requests to the bound host. In cloud, the header is set by destination host; no placeholder has to appear in the request.
- **Injection field:** POST /v1/secrets {displayName, custom:{value, injection:{hosts:['api.example.com'], header:'Authorization', format:'Bearer %s', envVar:'EXAMPLE_API_KEY', placeholderTemplate?}}}, or for built-in services {displayName, serviceType:'openai', token:{value}}. Attach to a sandbox with POST /v1/sandboxes `features: {storedSecrets: {secrets:['secrets/<id>']}}` (account-scoped secrets also apply to every cloud sandbox).
- **Matches on:** Exact lowercase DNS hosts (max 10 per secret). No wildcards, IPs, ports or paths. Hosts already served by a managed integration (e.g. api.openai.com for 'openai') are rejected for custom secrets, so use the built-in serviceType. Routing, framing and cookie headers are rejected.
- **Status:** Experimental (Docker Sandboxes cloud). Injection happens in the forward proxy, so clients must use the platform's proxy settings. The proxy terminates TLS to inject, so the sandbox must trust Docker's CA; Docker images do, but trust in arbitrary imageRef images is unverified.
- **CA and env:** Env: create's `environment` is documented as non-secret metadata. The adapter writes spec.env to ENV_FILE with the files API after create. CA: write it over the files API and run update-ca-certificates with sudo. Category A needs no CA of ours, and a second MITM of ours would stack behind Docker's.
- **Adapter today:** POST connect.docker.com/sandboxes/v1/sandboxes {imageRef|image, resources, labels: spec.metadata, features.timeouts}, with an idempotency key. Env goes in a file afterwards. No networkPolicies and no storedSecrets.
- **Adapter change:** Per protected secret, POST /v1/secrets (custom, or serviceType for built-ins) named sbr-<routerId>-<name>, then add `features.storedSecrets.secrets` and optionally `networkPolicies:[{mode:'denyAll', allowNetworks:[...]}]` to the create body. Put only the placeholder name in env. Delete the secrets on kill and in the sweep. The token needs the secretsWrite permission.
- **Caveats:** docs.docker.com was unreachable for direct fetch. Verified from the docker/docs repo (content/reference/api/sandboxes/api.yaml and the cloud credentials/network-policy pages, commit of 2026-12-03). Whether a sandbox-level denyAll overrides an account-level allowAll isn't spelled out ('deny wins'; the effective policy is 'after layering and fail-closed defaults'), so verify with GET /v1/sandboxes/{id}/network-policies, or set the account default to deny-all once.
- **Sources:** <https://docs.docker.com/reference/api/sandboxes/api.yaml>, <https://docs.docker.com/ai/sandboxes/cloud/credentials/>, <https://docs.docker.com/ai/sandboxes/cloud/network-policy/>, <https://docs.docker.com/ai/sandboxes/security/isolation/>, <https://docs.docker.com/ai/sandboxes/security/defaults/>, <https://github.com/docker/docs/tree/main/content/manuals/ai/sandboxes/cloud>

### e2b

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist + denylist (allowOut wins over denyOut); also allow_internet_access on/off
- **Granularity:** allowOut: domain, *.wildcard domain, bare IP, CIDR. denyOut: IP/CIDR only (no domains). No port field.
- **Limit to one host:** yes
- **Set where:** create-sandbox body (POST /v2/sandboxes) and runtime PUT /sandboxes/{sandboxID}/network (full replacement; omitted fields cleared)
- **Egress field:** network: { allowOut: string[], denyOut: string[], dnsServers?: string[], rules?: {[host]: [{transform:{headers}}]}, egressProxy?: {address, username?, password?, tls?} }  (deny-all = denyOut:['0.0.0.0/0'])
- **Enforced:** outside the Firecracker VM (host firewall + E2B egress proxy); BYOP SOCKS5 tunnelling also happens on the host so code cannot see or route around it
- **DNS:** partly: when allowOut contains a domain, the dnsServers (8.8.8.8 by default) are fully allowed; pass dnsServers: [] to allow none. If allowOut holds only an IP (e.g. the proxy IP) no DNS server is opened. UDP (DNS, QUIC) is NOT tunnelled through egressProxy.
- **Plan:** none stated in the OpenAPI/SDK; egressProxy (BYOP) only on E2B Cloud/BYOC, not open-source e2b-dev/runtime
- **Native injection:** yes
- **Mechanism:** network.rules: per-domain header transforms applied by E2B's egress proxy outside the VM; HTTPS is MITM'd with a cert from E2B's CA (trusted in the sandbox) only for hosts with rules. Values can be literal strings or placeholders resolved by the proxy per request: Secret.fill('name') -> '${e2b.secrets.name}' (E2B secrets store) or IAM workload tokens '${e2b.identity.tokens.x}'.
- **Injection field:** network.rules = { 'api.openai.com': [ { transform: { headers: { Authorization: 'Bearer <key>' } } } ] }, plus the host in network.allowOut (rules do not grant egress)
- **Matches on:** host only (exact or leading *. wildcard, apex not matched by wildcard; exact beats longest wildcard; rule sets not merged). No path/method match. Any header name; overrides sandbox-supplied header. HTTPS only; plain HTTP gets no injection.
- **Status:** GA in SDK e2b 2.67.1 (no beta marker in OpenAPI); exact launch date not verified
- **CA and env:** envVars on create (already passed). Sandbox user 'user' has passwordless sudo, so a first command can write a CA to /usr/local/share/ca-certificates and run update-ca-certificates. Note E2B's own egress proxy MITMs hosts that have rules with E2B's CA; no conflict if the router uses native rules. If the router instead does B, egressProxy (SOCKS5, host-side, fails closed) lets it force all TCP through its proxy with no HTTPS_PROXY env at all (still needs our CA in-VM for MITM).
- **Adapter today:** src/providers/e2b.ts -> e2b-compatible.ts create(): POST {apiUrl}/v2/sandboxes with {templateID, metadata, envVars: spec.env, timeout}; no network field. e2b-compatible is shared by other E2B-API providers.
- **Adapter change:** Add `network: { allowOut: [...hosts], denyOut: ['0.0.0.0/0'], rules: { 'api.openai.com': [{ transform: { headers: { Authorization: 'Bearer ' + key } } }] } }` to the POST /v2/sandboxes body, gated by an e2bCompatible option so E2B-API clones that lack it are not sent the field. Do not put the key in envVars.
- **Caveats:** Rules match host only (no path). Network update replaces everything (omitted = cleared). DNS to 8.8.8.8 opened by default when allowOut has domains (fine for A since the key is never in the VM). Docs host e2b.dev was unreachable from this session; claims verified from the OpenAPI types and docs embedded in npm e2b@2.67.1 plus search snippets of docs.e2b.dev/secrets/inject.
- **Sources:** <https://registry.npmjs.org/e2b/-/e2b-2.67.1.tgz>, <https://docs.e2b.dev/network/internet-access>, <https://docs.e2b.dev/secrets/inject>, <https://docs.e2b.dev/api-reference/sandboxes/update-sandbox-network>, <https://docs.e2b.dev/network/byop>, <https://docs.e2b.dev/iam/workload-identity>

### exedev

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** on/off-style: egress policy 'all' or 'integrations' (only exe.dev metadata + integrations attached to the VM)
- **Granularity:** No host/CIDR allowlist; the only reachable destinations in 'integrations' mode are attached integrations (<name>.int.exe.xyz). Non-attached hosts fail at DNS resolution.
- **Limit to one host:** no
- **Set where:** create (`new --egress=integrations`, also on `cp`) and runtime (`egress <vm> integrations|all`)
- **Egress field:** POST https://exe.dev/exec body: `new --egress=integrations --integration=<name> ...`
- **Enforced:** exe.dev platform network outside the VM (DNS + egress at their edge); VM user has sudo/root inside but cannot reach non-integration hosts
- **DNS:** true
- **Plan:** paid plan (Personal 7-day trial); API token must allow the `integrations` and `egress` commands
- **Native injection:** yes
- **Mechanism:** HTTP Proxy integration: exe.dev stores the header server-side and adds it at its edge when the VM calls https://<name>.int.exe.xyz/..., forwarding to --target; overwrites any same-named header the VM sends, so the agent cannot read or substitute it. Optional --step-up approval, --for time-boxed attach, --strip-prefix.
- **Injection field:** `integrations add http-proxy --name=<n> --target=https://api.openai.com --bearer=<key>` (or --header=Name:value, repeatable) `--attach=vm:<vmname>`; later `integrations attach/detach <n> vm:<vm>`, `integrations remove <n>`
- **Matches on:** Per integration: one target origin, reached via its own hostname <name>.int.exe.xyz; path passthrough (optional strip-prefix); header injection only
- **Status:** GA
- **CA and env:** `new` accepts repeated --env KEY=VALUE and --setup-script; VM has sudo so a CA could be installed, but category A needs no CA (VM speaks TLS to *.int.exe.xyz with a public cert).
- **Adapter today:** Runs `new --sandbox --name=<n> [--image=...]` through POST https://exe.dev/exec; env is inlined per command; no egress or integration flags.
- **Adapter change:** Before/at create: `integrations add http-proxy --name=sbr-<id>-openai --target=https://api.openai.com --bearer=<resolved op:// value> --attach=vm:<name>` (or create first, then `new ... --integration=sbr-<id>-openai --egress=integrations`). Set OPENAI_BASE_URL=https://sbr-<id>-openai.int.exe.xyz/v1 and OPENAI_API_KEY=placeholder in --env. On kill: `integrations remove`. Mint the token with --cmds including integrations,egress.
- **Caveats:** Not transparent: code must use the integration hostname as base URL (calls to api.openai.com directly are not rewritten, and with --egress=integrations they fail). Integration names are account-wide, so per-sandbox names and cleanup are needed. A generic MITM proxy (category B) cannot be allowlisted since there is no host allowlist. Flags taken from PyPI exedev 0.7.0 (generated from the CLI) and exe.dev docs/blog snippets; exe.dev was unreachable directly.
- **Sources:** <https://exe.dev/docs/all>, <https://exe.dev/llms-full.txt>, <https://exe-staging.dev/docs/integrations-http-proxy>, <https://blog.exe.dev/http-proxy-secrets>, <https://blog.exe.dev/internet-disconnect>, <https://blog.exe.dev/step-up-integrations>, <https://exe.dev/deploy/agent-secrets>, <https://pypi.org/project/exedev/>

### freestyle

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist (allow-only rules, default deny)
- **Granularity:** Firewall rules: destination = VM, VPC, tunnel, CIDR range, or {public:true}, with optional port + protocol (port requires protocol). Domain-level egress is via TLS rules matched by SNI/Host (Outbound TLS), not by firewall rules. Ports 25/465/587 always blocked.
- **Limit to one host:** yes
- **Set where:** Create-time `firewall` block on POST /v5/vms (required at create); later via firewall.rules.create/list/get/delete (SDK) and TLS rules API
- **Egress field:** firewall: { rules: [{ action: 'allow', source: {}, destination: { cidr?: '1.2.3.4/32' | public: true, ... }, port?, protocol? }] }  (exact CIDR key name unverified: docs page unreachable)
- **Enforced:** Outside the guest: Freestyle edge/host network. Empty rule list = no egress except platform-delivered traffic (mapped domains, SSH). A client dialing an origin IP directly bypasses TLS steering but still needs a firewall grant, so it is blocked under an empty firewall.
- **Plan:** none found (VMs product, all plans)
- **Native injection:** yes
- **Mechanism:** Outbound TLS rules: the Freestyle edge terminates TLS for a named domain, applies a header transform (e.g. set `authorization: Bearer <key>`) and optional JSON patch, then re-originates to the real origin. Guest uses a placeholder key; header values are write-only (sealed at rest, read back as ***). Also S3/SigV4 signing transform and Postgres credential injection.
- **Injection field:** TLS outbound rule with `transform` (headers) and optional `match` { method: [...], path: { exact } } on a public-domain destination; created inline at VM create or via the TLS rules API (exact field names unverified)
- **Matches on:** Domain (SNI) selects the rule; optional `match` on method + exact path (query ignored). Unmatched requests are forwarded WITHOUT the transform (match does not deny). No per-path routing across multiple rules for one domain.
- **Status:** GA (documented in VM network docs + multiple provider guides: OpenAI, Anthropic, OpenRouter, HF, Firecrawl, Neon, Tigris, Keycard)
- **CA and env:** Freestyle installs its own CA in the VM when terminated TLS egress is configured (/usr/local/share/ca-certificates/freestyle-tls.crt, system bundle refreshed); Node needs NODE_EXTRA_CA_CERTS; Docker containers inside do not inherit it. Env: no create-time env field used by the adapter; env is passed per exec (`env` on /exec-await). Router could also write its own CA via fs write + exec update-ca-certificates (VM, root assumed but not verified).
- **Adapter today:** POST /v5/vms with snapshotId, metadata, ttlSeconds, autoDeleteSeconds:0, and `firewall` defaulting to { rules: [{ action:'allow', source:{}, destination:{ public:true } }] } (overridable via options.firewall). Env only per exec, not at create.
- **Adapter change:** Category A: replace the public-allow firewall default with { rules: [] } (or only what's needed) and add an outbound TLS rule for api.openai.com with a header transform `authorization: Bearer <resolved op:// value>`; set OPENAI_API_KEY to a placeholder in exec env. Category B fallback: firewall rule allowing only the proxy's CIDR /32 + tcp port (or a pass-through TLS route for the proxy domain).
- **Caveats:** docs.freestyle.sh / www.freestyle.sh were unreachable from this session (DNS blocked); facts come from search excerpts of freestyle.sh docs and blog, so exact JSON keys need confirming against https://api.freestyle.sh/openapi.json. Clients that pin certs break on terminated routes. Match does not deny, so a rule without match injects into every request to the domain (fine for OpenAI).
- **Sources:** <https://www.freestyle.sh/docs/vms/network/firewall>, <https://www.freestyle.sh/docs/vms/network/tls-outbound>, <https://www.freestyle.sh/docs/vms/network/tls>, <https://www.freestyle.sh/docs/guides/select-openai-models-and-inject-auth>, <https://www.freestyle.sh/blog/engineering/untrusted-python-without-production-credentials>, <https://www.freestyle.sh/blog/product/sandbox-networking-api-comparison>, <https://vercel.com/kb/guide/vercel-sandbox-vs-freestyle-vms>

### groundbox

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (deny wins)
- **Granularity:** hostnames, *.example.com wildcards, IPv4 addresses and networks (CIDR); ports not mentioned
- **Limit to one host:** yes
- **Set where:** create field and runtime update (PATCH /sandboxes/{id})
- **Egress field:** POST /sandboxes body `allow_hosts: [...]`, `deny_hosts: [...]`; PATCH /sandboxes/{id} same fields (null removes)
- **Enforced:** outside implied ('the box sets a header ... the value never enters the VM'; Firecracker VM per sandbox)
- **Plan:** not stated; secrets need API key scope secrets:use
- **Native injection:** yes
- **Mechanism:** secret_bindings: team secret bound to a host; the box (host) sets a header on the sandbox's HTTPS requests to that host (TLS interception), value never enters the VM; optional env placeholder for SDKs that insist on a key
- **Injection field:** PUT /secrets/{NAME} {value}; POST /sandboxes body `secret_bindings: [{host: "api.openai.com", secret: "NAME", header?: "Authorization", format?: "Bearer {value}", env_placeholder?: "OPENAI_API_KEY"}]` (max 10)
- **Matches on:** host (name or *.wildcard); header name + format
- **Status:** GA in SDK 0.6.0
- **CA and env:** Yes: `env` at create; files PUT; default user 'runner' has passwordless sudo, or `user: "root"`.
- **Adapter today:** POST /sandboxes {cpus, memory_gb, timeout_minutes, on_timeout, env, metadata, template, image}; no network or secrets.
- **Adapter change:** PUT /secrets/{name} (namespaced, delete at kill), then add `secret_bindings` (+ optionally `allow_hosts`) to create body.
- **Caveats:** Secrets are team-wide; router needs a unique name per key and cleanup. Sandbox has sudo, so in-guest controls are not trusted, but injection is on the host. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://pypi.org/project/groundbox/0.6.0/>, <https://www.npmjs.com/package/@groundbox/cli/v/0.6.0>, <https://groundbox.dev/docs/sandboxes.md>, <https://groundbox.dev/openapi.json>

### instabox

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off + allowlist (network policy: block outbound, or allow only listed domains and address ranges)
- **Granularity:** domains and address ranges (CIDR); port/UDP granularity not documented
- **Limit to one host:** yes
- **Set where:** At create (CLI `create --allow-domain`) and on a running machine without restart (`instabox network <machine> --block-outbound`)
- **Egress field:** unverified (docs page https://instabox.sh/docs/security/network-policy.md not retrievable); likely a network policy field on POST /v1/machines and a PATCH route
- **Enforced:** Not documented in what could be read; machine is a Firecracker microVM with its own root, so a host-side policy is likely but unverified
- **Plan:** Every plan, Linux machines only (changelog 2026-11-30)
- **Native injection:** yes
- **Mechanism:** Org Secrets: stored encrypted, the machine sees only a placeholder; an outbound proxy substitutes the real value into HTTPS request headers for the secret's allowed hosts.
- **Injection field:** Org secret: `secrets set NAME --host HOST [--ai PROVIDER]` (Secrets API at instabox.sh/docs/api/secrets.md); per-machine selection `--secrets all|none|NAMES` at create, or PATCH /v1/machines/{id}/secrets (from a third-party spike). Exact REST field names unverified.
- **Matches on:** Host only (repeatable --host; --ai adds a provider's API host). Without --host EVERY public HTTPS destination is allowed for the secret (must always set host). HTTPS headers only; no SigV4, DB passwords, SSH keys.
- **Status:** GA, announced 2026-10-24
- **CA and env:** Create accepts `env` (adapter uses it); docs warn env is readable inside the machine. Secret proxy CA is trusted in the machine (newer templates also add certutil so Chromium trusts it). Root available in the VM (guestUser cannot be root, but machine gives root/Docker), so router CA install via exec is possible.
- **Adapter today:** POST /v1/machines (x-api-key, idempotency-key) with templateId, vcpus, memMiB, env: spec.env, metadata, deleteAfterSeconds, maxRunMinutes; polls the Operation. No network or secrets fields.
- **Adapter change:** Category A: create/update an org Secret (value = resolved key, host api.openai.com) via the Secrets API, then select it on the machine at create (secrets selection field) and put the placeholder name, not the value, in env. Add the network policy (allow only needed domains) to stop placeholder misuse elsewhere. Org secrets are org-wide and need owner/admin rights: a per-sandbox key means creating a uniquely named secret per sandbox and deleting it after.
- **Caveats:** instabox.sh docs and OpenAPI not fetchable from this session; field names unverified. Secrets are org-scoped (admin-only to set), not per-create values. Network policy is brand new (2026-11-30).
- **Sources:** <https://instabox.sh/blog/secrets>, <https://instabox.sh/changelog>, <https://instabox.sh/docs/reference/cli>, <https://instabox.sh/docs/concepts>, <https://instabox.sh/docs/security/network-policy.md>, <https://instabox.sh/docs/api/secrets.md>, <https://github.com/dennisonbertram/cloudycloud/issues/9>

### instavm

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist
- **Granularity:** hostname (allowed_domains), IP/CIDR (allowed_cidrs), plus on/off toggles for HTTP (port 80), HTTPS (port 443) and package-manager mirrors (allow_public_repos); no arbitrary-port rules
- **Limit to one host:** yes
- **Set where:** create (POST /v1/vms field egress_policy, untyped JSON map in the SDK) and runtime (POST /v1/egress/session/{session_id} or /v1/egress/vm/{vm_id}; also PATCH VM egress_policy)
- **Egress field:** POST /v1/egress/session/{sid} {allow_public_repos:false, allow_http:false, allow_https:true, allowed_domains:["proxy.example"], allowed_cidrs:[]}; same shape under egress_policy on POST /v1/vms
- **Enforced:** not documented in what was reachable; VMs are microVMs and the policy is set from the control plane, so probably host-side, unverified. Whether code runs as root: not verified
- **Plan:** not stated in SDK; unverified
- **Native injection:** yes
- **Mechanism:** Secrets Vault: credentials stored in a vault; a 'service' binding says 'when this VM hits api.openai.com, inject credential OPENAI_KEY as a Bearer token'. A transparent MITM proxy substitutes the real value at TLS-write time; code in the VM sees only a placeholder name. Vaults are attached to a VM with vault_ids on POST /v1/vms
- **Injection field:** POST /v1/vaults {name}; POST /v1/vaults/{id}/credentials {name, value, credential_type:'api_key'}; POST /v1/vaults/{id}/services {host:'api.openai.com', auth_config:{type:'bearer', token:'<credential_name>'} | {type:'header', header:'X-API-Key', key:'<credential_name>'}} or POST /v1/vaults/{id}/services:from_template {template_ids:['openai']}; then POST /v1/vms {..., vault_ids:[...]}
- **Matches on:** host (exact); auth types bearer, api-key header (custom header name), url-path (token in the path, e.g. Telegram); placeholder sentinel name configurable
- **Status:** shipped in SDK (JS 0.17.0, Python 0.26.1); no beta label seen
- **CA and env:** Yes: env map accepted on POST /v1/sessions/session and POST /v1/vms (the adapter already sends it); files via /upload and commands via /execute, so a CA file plus update-ca-certificates can be run after boot.
- **Adapter today:** POST /v1/sessions/session {vcpu_count, memory_mb, vm_lifetime_seconds, metadata, env}, then POST /v1/vms?wait=true {session_id, ..., env, snapshot_id} with an Idempotency-Key. No egress_policy and no vault_ids are sent.
- **Adapter change:** Category A: per create (or per account, cached) make a vault + credential + service binding for the target host, then add vault_ids:[vaultId] to the POST /v1/vms body and put the placeholder name (e.g. OPENAI_API_KEY=OPENAI_KEY) in env. Optionally also send egress_policy {allow_public_repos:false, allow_http:false, allow_https:true, allowed_domains:['api.openai.com']}. Category B fallback: egress_policy with allowed_domains:[proxyHost] (or allowed_cidrs:[proxyIP/32]) and allow_public_repos:false.
- **Caveats:** The PyPI README says both 'Real values never leave the server' and 'the in-VM transparent MITM proxy'. If that proxy runs inside the guest, the real key is in guest memory and root code could read it. Confirm where the proxy runs before calling this true brokering. Vaults are org-level objects, so per-sandbox keys need a vault per sandbox or a cleanup step. The HTTP/HTTPS toggles are per scheme, not per port, so the router's proxy must listen on 80/443. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://www.npmjs.com/package/instavm>, <https://pypi.org/project/instavm/>, <https://github.com/BandarLabs/sandbox_client>, <https://instavm.io/docs/api>, <https://instavm.io/>

### islo

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist/denylist via gateway profile (default_action allow|deny + rules)
- **Granularity:** host_pattern, path_pattern, methods, rate_limit_rpm, priority
- **Limit to one host:** yes
- **Set where:** Gateway profile (API/CLI) referenced at sandbox create; islo.yaml `gateway_profile` or --gateway-profile
- **Egress field:** Sandbox create `gateway_profile: <id|name>`; POST /gateway/profiles/:profile_id/rules { host_pattern, action, path_pattern?, methods?, provider_key?, auth_strategy? }
- **Enforced:** Islo egress gateway outside the sandbox
- **Plan:** Paid plans only (no free plan)
- **Native injection:** yes
- **Mechanism:** Gateway swaps the real key for a placeholder on the way out; a rule with `provider_key` (e.g. openai) injects a stored integration credential. Custom services via POST /integrations/custom-services.
- **Injection field:** gateway rule `provider_key` + `auth_strategy` (schema not documented in excerpts)
- **Matches on:** host_pattern (+ optional path/method)
- **Status:** GA (CLI v0.23.0 changelog)
- **CA and env:** Create takes env (adapter uses it). Gateway CA presumably installed; router CA install via exec in ubuntu image.
- **Adapter today:** POST {compute}/sandboxes { name, request_id, image, vcpus, memory_mb, env, lifecycle { delete_after, auto_resume:'never' } }
- **Adapter change:** Create (or reuse) a gateway profile with default_action 'deny' and a rule host_pattern 'api.openai.com', action allow, provider_key; pass `gateway_profile` on sandbox create.
- **Caveats:** docs.islo.dev not fetchable; Apache Airflow docs say Islo is on/off only, which conflicts with the gateway-profile docs. Provider-key creation API and auth_strategy schema unverified.
- **Sources:** <https://islo.dev/>, <https://docs.islo.dev/changelog>, <https://docs.islo.dev/integrations/aws>, <https://docs.islo.dev/api-reference/gateway-profiles/create-gateway-rule>, <https://docs.islo.dev/api-reference/gateway-profiles/get-gateway-profile>, <https://docs.islo.dev/api-reference/integrations/create-custom-service>, <https://github.com/islo-labs/harbor-env>, <https://github.com/openclaw/crabbox/blob/main/docs/providers/islo.md>, <https://airflow.apache.org/docs/apache-airflow-providers-common-ai/stable/sandbox/index.html>

### isorun

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + denylist, or named network profile (locked-down, claude-code, openai)
- **Granularity:** CIDRs, hostnames, wildcards; allowed iff matches an allow rule and no deny rule (deny 0.0.0.0/0 + allow hosts pattern)
- **Limit to one host:** yes
- **Set where:** create field (profile and explicit lists are mutually exclusive)
- **Egress field:** POST /v1/runs body `network: {allow: [...], deny: ["0.0.0.0/0"]}` or `network_profile: "openai"`
- **Enforced:** host (reverse proxy on the host for injection; filtering per docs pages)
- **Plan:** not stated
- **Native injection:** yes
- **Mechanism:** Credential injection by a host reverse proxy: guest gets placeholder keys plus *_BASE_URL pointing at a proxy route on 169.254.169.254; proxy adds the real key upstream. Keyed by known service short-names.
- **Injection field:** POST /v1/runs body `credentials: {"openai": "sk-..."}` (keys: openai, anthropic, google, github, huggingface)
- **Matches on:** fixed service -> host map (api.openai.com, api.anthropic.com, generativelanguage.googleapis.com, api.github.com, api-inference.huggingface.co); endpoint rules for method/path
- **Status:** documented; SDK 1.0.3 README just says 'Credentials injected into the sandbox'
- **CA and env:** Create takes no env (adapter writes env file); files upload works; exec available for CA install.
- **Adapter today:** POST /v1/runs {image, vcpus, mem_mib, timeout}; env written to a file after start; no network or credentials.
- **Adapter change:** Add `credentials: {openai: <key>}` (only for supported services) and `network: {allow: ["api.openai.com"], deny: ["0.0.0.0/0"]}` or `network_profile: "openai"`. B fallback for other hosts: `network: {allow: [<proxy>], deny: ["0.0.0.0/0"]}`.
- **Caveats:** Only a fixed set of services; arbitrary hosts/custom base URLs unconfirmed. Relies on SDKs honoring *_BASE_URL. Evidence for injection comes from search snippets of the docs page, not a full read. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/isorun/v/1.0.3>, <https://isorun-docs.pages.dev/security/credential-injection>, <https://isorun-docs.pages.dev/security/network-filtering>, <https://isorun-docs.pages.dev/security/network-profiles>

### kosa8

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and/or denylist (internet on/off, allow, deny, presets); org default policy, optionally enforced as a ceiling
- **Granularity:** hostnames, '*.' wildcards, CIDRs; named presets (pypi, npm, ...). Ports not mentioned.
- **Limit to one host:** yes
- **Set where:** create (body.egress); runtime PUT/GET/DELETE /v1/sandboxes/{id}/egress; org default PUT /v1/org/egress {default, enforce}
- **Egress field:** POST https://api.kosa8.com/v1/sandboxes body: "egress": {"internet": false, "allow": ["proxy.example.com"], "deny": [], "presets": []}
- **Enforced:** host side (sealed microVMs; GET egress returns `enforced` and pass/deny counters, metrics 'read on the host'); not in-guest
- **Plan:** none stated for egress/secrets (SDK README mentions a free Starter plan; adapter header says plan required)
- **Native injection:** yes
- **Mechanism:** Org secrets with upstream binding: PUT /v1/secrets/{name} {value, upstream:'api.openai.com', header:'Authorization' (default), scheme:'Bearer', methods?, paths?, env?:{OPENAI_API_KEY:...}}; a sandbox created with secrets:['name'] holds only a placeholder, swapped for the value on the way out to `upstream`. Values never returned. Also an optional AI gateway (ai_gateway:true sets OPENAI_BASE_URL/KOSA8_AI_TOKEN).
- **Injection field:** create body "secrets": ["<name>"] + prior PUT /v1/secrets/<name>
- **Matches on:** upstream host + header name/scheme, optional methods and paths
- **Status:** shipping in @kosa8/sdk 0.11.1 (GA status not stated)
- **CA and env:** Env yes (`env`, already passed). For A no CA work needed. For B: files PUT /v1/sandboxes/{id}/files and exec can install a CA (root status not documented).
- **Adapter today:** src/providers/kosa8.ts: POST https://api.kosa8.com/v1/sandboxes with {name, template, image, size, region, ttl_s, env}; no egress or secrets.
- **Adapter change:** Before create: PUT /v1/secrets/<per-sandbox name, 1-32 [a-z0-9-]> {value, upstream:'api.openai.com', env:{OPENAI_API_KEY:<placeholder>}}; then add to create body secrets:[<name>] and egress:{internet:false, allow:['api.openai.com']}. Delete the secret after the sandbox is deleted (DELETE /v1/secrets/<name> returns stillHeldBy).
- **Caveats:** docs.kosa8.com / api.kosa8.com (OpenAPI) unreachable; evidence from npm @kosa8/sdk 0.11.1 (README + d.ts + chunk JS showing wire fields egress, secrets, /v1/secrets). Secrets are org-wide objects, so the router must namespace and clean them up. An org egress policy with enforce:true could cap per-sandbox policy.
- **Sources:** <https://www.npmjs.com/package/@kosa8/sdk/v/0.11.1>, <https://api.kosa8.com/openapi.json>, <https://docs.kosa8.com/guides/cloud.md>

### langsmith

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist or denylist (access_control in proxy_config); org-level 'restricted egress' overrides
- **Granularity:** hostnames incl. registrable-domain wildcards; rules can be restricted to scheme + port; deny_list blocks a host on all ports
- **Limit to one host:** yes
- **Set where:** Create and update (proxy_config); org policy at account level
- **Egress field:** POST /v2/sandboxes/boxes body `proxy_config: { rules: [...], access_control: { allow_list: [...] | deny_list: [...] } }`
- **Enforced:** Outside the sandbox: LangSmith auth/egress proxy (transparent, all TCP); refuses private/loopback/metadata addresses
- **Plan:** Non-Enterprise orgs are on 'restricted egress' by default (LangSmith-managed allowlist incl. model APIs; replaces caller access_control, disables no_proxy); unrestricted needs a support ticket
- **Native injection:** yes
- **Mechanism:** Sandbox auth proxy decrypts HTTPS to matched hosts and injects headers; sandbox trusts the proxy CA. Header types: workspace_secret (reference), opaque (write-only, encrypted, never returned), plaintext. Also callback-based dynamic credentials and AWS/GCP helpers.
- **Injection field:** proxy_config.rules[] = { name, match_hosts: [...], match_paths?: [...], match_headers?, headers: [{ name, type: 'opaque'|'workspace_secret'|'plaintext', value }], enabled }
- **Matches on:** Host (exact or *.registrable-domain), optional path, scheme/port, match_headers; first match wins
- **Status:** GA
- **CA and env:** Create takes env_vars; proxy CA preinstalled/trusted by sandboxes. Run config per exec takes env_vars.
- **Adapter today:** POST {endpoint}/api/v2/sandboxes/boxes { name, wait_for_ready:false, snapshot(_id), vcpus, mem_bytes, persistent:false, idle_ttl_seconds, delete_after_stop_seconds, env_vars: spec.env, labels }
- **Adapter change:** Add `proxy_config: { rules: [{ name:'openai', match_hosts:['api.openai.com'], headers:[{ name:'Authorization', type:'opaque', value:'Bearer <key>' }] }] }` and a placeholder OPENAI_API_KEY in env_vars.
- **Caveats:** docs.langchain.com not directly fetchable; facts from search excerpts of the auth-proxy page, CLI page, and changelog. Docs once disagreed about the default without access_control (PR fixed it: all hosts/all ports reachable).
- **Sources:** <https://docs.langchain.com/langsmith/sandbox-auth-proxy>, <https://docs.langchain.com/langsmith/sandbox-cli>, <https://docs.langchain.com/langsmith/sandboxes>, <https://docs.langchain.com/langsmith/changelog>, <https://www.langchain.com/blog/how-auth-proxy-secures-network-access-for-langsmith-agent-sandboxes>, <https://reference.langchain.com/javascript/langsmith/sandbox/SandboxAccessControl>

### mandala

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** forced egress proxy (no allowlist): `egress_proxy` sends ALL outbound TCP through a customer proxy, taken on the host, fails closed, no bypass list; UDP to the internet and ICMP dropped
- **Granularity:** single upstream proxy URL: http://host:port (CONNECT), https://host:port or socks5://host:port
- **Limit to one host:** yes
- **Set where:** create field and computer update (PATCH; setting replaced whole; open connections closed on change)
- **Egress field:** POST /api/v1/computers body `egress_proxy: {server: "http://proxy.example.com:3128", credentials_secret_id?: "csec-…"}`
- **Enforced:** Outside the guest: 'taken on the computer's host, so nothing inside the computer is configured and nothing there can opt out'. Guest has root.
- **DNS:** false
- **Plan:** Plan or credits to launch anything; https:// proxies or ones naming credentials answer 409 unsupported on hosts that cannot take them yet
- **Native injection:** yes
- **Mechanism:** Credential gateway bindings: the platform sends the stored secret upstream over verified TLS as `Authorization: Bearer` or `x-api-key` for requests under a path prefix and allowed methods. Inside the computer, code calls the binding's `baseUrl` with a placeholder key (e.g. ANTHROPIC_BASE_URL=<baseUrl>, ANTHROPIC_API_KEY=mandala-placeholder). A base-URL gateway, not transparent MITM. Separate plain secrets store (env/file delivery into the computer) also exists.
- **Injection field:** POST /api/v1/secrets {name, value} → csec-id; POST /api/v1/computers/{id}/credential-gateway {secret_id, origin:"https://api.openai.com", path_prefix:"/v1", methods:[...], auth_header?:"authorization"|"x-api-key"} → {baseUrl, placeholder}
- **Matches on:** exact https origin (port 443), path prefix at segment boundary, method list; max 8 bindings per computer
- **Status:** Shipping (SDK mandala-computer 0.26.0); needs an active paid plan or trial (403 otherwise)
- **CA and env:** No env at create (adapter writes an env file sourced per command); guest has root, so a CA can be written and update-ca-certificates run (needed only for the B path via egress_proxy).
- **Adapter today:** POST /computers {name, cpu, ram_mb, template?, ends_in_hours} with Idempotency-Key; env written to ENV_FILE after start; no secrets, egress_proxy or gateway.
- **Adapter change:** A: after create, POST /secrets (value) then POST /computers/{id}/credential-gateway {secret_id, origin, path_prefix, methods}, and put OPENAI_BASE_URL=<baseUrl> and OPENAI_API_KEY=<placeholder> in the env file; delete the binding and secret on kill. B (transparent, any client): create with `egress_proxy: {server: "http://<router-proxy>:port"}` and install the router CA.
- **Caveats:** The gateway only works for clients that honour a base-URL override (no redirects or WebSockets; 7 MiB request, 64 MiB response, 10 min). With egress_proxy, DNS is still resolved by the platform resolver (DNS exfiltration possible) and UDP is dropped. Clones do not inherit egress_proxy or bindings. A create with egress_proxy never uses the warm pool (slower start).
- **Sources:** <https://www.npmjs.com/package/mandala-computer>, <https://github.com/mandalacomputer/typescript-sdk/pull/172>, <https://glama.ai/mcp/servers/mandalacomputer/mcp/tools/create_credential_gateway_binding>, <https://mandala.computer/llms.txt>, <https://app.mandala.computer/api/docs/openapi.json>

### miosa

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** audit_only (default) / enforce allowlist; separate Network Policy API with unrestricted/allowlist/denylist/isolated
- **Granularity:** exact host, wildcard *.example.com, CIDR (IP literals), plus HTTP method and path glob, priority, warn_only
- **Limit to one host:** yes
- **Set where:** Tenant default + per-resource override via Egress API (PATCH /api/v1/egress/policies); per-computer Network Policy API; policy state also captured in template snapshots
- **Egress field:** Egress API policies/rules (separate calls after create, not a sandbox-create field); exact schema unverified
- **Enforced:** MIOSA egress proxy outside the workload (unlisted requests blocked and queued as Pending)
- **DNS:** isolated mode blocks all outbound except DNS and MIOSA internal traffic
- **Plan:** none documented
- **Native injection:** yes
- **Mechanism:** Encrypted credential vault: secret is bound to a sandbox and the workload sees a `miosa-tok-...` placeholder in its env; the egress proxy scans outbound requests for token prefixes and swaps the real value, scoped to the endpoint it belongs to. Audit log records swaps.
- **Injection field:** Egress API: create secret, then binding to sandbox (returns placeholder_token); exact paths unverified
- **Matches on:** Placeholder prefix in Authorization (non-standard headers skipped) + provider endpoint scope; scope priority sandbox > user > ... > tenant
- **Status:** Documented (GA status not stated)
- **CA and env:** Create takes `env`; proxy must MITM HTTPS to swap, CA handling not documented. Exec with env available.
- **Adapter today:** POST /api/v1/sandboxes { template_id, size, persistent:false, timeout_sec, idle_timeout_sec:0, env: spec.env, metadata } with idempotency key; polls until up.
- **Adapter change:** After create: create/bind a secret to the sandbox via the Egress API and set OPENAI_API_KEY to the returned placeholder (exec env or env file); switch the sandbox policy to enforce with an allow rule for api.openai.com (the default audit_only blocks nothing).
- **Caveats:** miosa.ai docs not fetchable; mechanism from search excerpts. Default audit_only means no enforcement unless switched. Two overlapping policy APIs; relationship undocumented.
- **Sources:** <http://miosa.ai/docs/api-reference/egress>, <http://miosa.ai/docs/security/network>, <http://miosa.ai/docs/api-reference/network-policy>, <http://miosa.ai/docs/cookbook/agent-with-secrets>, <http://miosa.ai/docs/security/troubleshooting>, <https://pypi.org/project/miosa/3.10.0/>

### modal

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** route-based OutboundPolicy (first match wins; must end with any() or any().block()); legacy blockNetwork / outboundCidrAllowlist / outboundDomainAllowlist (deprecated)
- **Granularity:** TLS route by SNI domain (*. wildcard, bare *), default tcp/443, ports configurable; HTTPS route (decrypted) by domain; IP route by CIDR (any port/transport)
- **Limit to one host:** yes
- **Set where:** create param (sandboxes.create(..., { outboundPolicy })), replaceable at runtime via Sandbox.setOutboundPolicy (allowTlsDecryption fixed at create)
- **Egress field:** outboundPolicy: new OutboundPolicy({ allowTlsDecryption: true, routes: [OutboundRoute.https({domains:['api.openai.com'], headerReplacements:[{secret, headers:{Authorization:'Bearer $OPENAI_API_KEY'}}]}), OutboundRoute.any().block()] })
- **Enforced:** outside the workload container (Modal runtime/gVisor network layer); secrets resolved outside the sandbox
- **DNS:** not documented (only TLS/HTTPS/IP routes; any().block() covers 'everything else')
- **Plan:** none stated
- **Native injection:** yes
- **Mechanism:** OutboundRoute.https headerReplacements: Modal decrypts matching HTTPS (per-sandbox CA it tries to make the sandbox trust) and sets headers whose values are templates over a named Modal Secret ($KEY), so the value never enters the sandbox. Older experimentalOutboundPolicy.withHeaderReplacement is deprecated (removed in JS 0.13.0 / Python 1.8.0).
- **Injection field:** outboundPolicy (OutboundPolicy proto: tls_decryption + routes[].https.header_replacements[{secret_id, headers}])
- **Matches on:** domain (exact or *. wildcard) on tcp/443; Host header must match SNI; header names any (each set once, replaces existing copies, case-insensitive); no path/method matching
- **Status:** header replacements in public beta; OutboundPolicy marked experimental
- **CA and env:** env and secrets on create (Modal Secrets passed via `secrets` are plain env vars — not brokering). Sandbox runs as root in gVisor; arbitrary registry images; a first exec can install a CA. Modal's own TLS decryption already installs a per-sandbox CA when allowTlsDecryption is on — use native routes rather than a second MITM.
- **Adapter today:** src/providers/modal.ts create(): modal npm SDK, m.sandboxes.create(app, image, {cpu, memoryMiB, timeoutMs, env: spec.env, encryptedPorts, regions}); no network option.
- **Adapter change:** Create a named secret first (JS SDK only has ephemeral fromObject, which docs say header replacement does not support yet; call cpClient.secretGetOrCreate with OBJECT_CREATION_TYPE_CREATE_OVERWRITE_IF_EXISTS or require a pre-made secret via fromName), then pass outboundPolicy: new OutboundPolicy({allowTlsDecryption:true, routes:[OutboundRoute.https({domains:['api.openai.com'], headerReplacements:[{secret, headers:{Authorization:'Bearer $OPENAI_API_KEY'}}]}), OutboundRoute.any().block()]}); delete the secret on kill.
- **Caveats:** Ephemeral secrets (Secret.from_dict/fromObject) not supported for header replacement yet (docs snippet) — needs named secret lifecycle. HTTP/2-only traffic incl. gRPC does not work through HTTPS routes. allowTlsDecryption disables memory snapshots. Experimental/beta API, renamed recently. modal.com unreachable from this session; verified against npm modal@0.12.0 typings + search snippets.
- **Sources:** <https://registry.npmjs.org/modal/-/modal-0.12.0.tgz>, <https://modal.com/docs/guide/outbound-policies>, <https://modal.com/docs/guide/sandbox-secret-injection>, <https://modal.com/docs/guide/sandbox-networking>, <https://modal.com/docs/guide/migrate-outbound-policy>, <https://modal.com/docs/sdk/js/latest/OutboundPolicy>

### mosaic

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allow_all / deny_all / custom allowlist + denylist + presets
- **Granularity:** allow: hostnames, *.wildcards (subdomains only), host:port, IPs/CIDRs; deny: IPs/CIDRs only; optional verify_sni checks TLS SNI on TCP/443 and closes UDP/443
- **Limit to one host:** yes
- **Set where:** create body `network` object and runtime POST /v1/sandboxes/{id}/network; GET /egress shows policy and refusals
- **Egress field:** network: { allow:['proxy.example.com:3128' or '<ip>/32'], deny:[...], mode:'deny_all'|'allow_all', verify_sni:true }
- **Enforced:** Mosaic host/gateway outside the Firecracker VM; default user in agent images is non-root `mosaic`, exec accepts a `user`
- **Plan:** none documented
- **Native injection:** yes
- **Mechanism:** HTTP-access grant (brokered credential): org secret stored once with PUT /v1/secrets/{name}; a per-sandbox grant lets the guest reach the host through a Mosaic proxy prefix with a grant token, and Mosaic injects the secret at the edge (service credential not guest-readable). Also Connections (policy with operations allowlist, secret_bundle auth, bearer/header/basic inject).
- **Injection field:** POST /v1/sandboxes/{id}/http-access {host:'api.openai.com', secret:'<name>', inject:{mode:'bearer'|'header'|'basic', header?, prefix?}, paths?, methods?, expires_in?} -> {proxy_prefix, token, ...}; DELETE /http-access revokes
- **Matches on:** destination host + optional path prefixes + methods; injection by bearer/header/basic
- **Status:** GA in SDK 0.15.9 (maturity not stated)
- **CA and env:** No create-time env (adapter writes an env file loaded by every command). Files API reaches a fixed set of directories; CA install would go through exec (user option) — unverified whether root is allowed.
- **Adapter today:** POST /v1/sandboxes {template|snapshot_id, shape, region, metadata, ttl_seconds} with Idempotency-Key; env written to ENV_FILE; unknown JSON fields are rejected. No network field.
- **Adapter change:** A: PUT /v1/secrets/sbr-<id>-openai {value}, then POST /v1/sandboxes/{id}/http-access {host:'api.openai.com', secret:'sbr-<id>-openai', inject:{mode:'bearer'}}; put OPENAI_BASE_URL=<proxy_prefix>/v1 (plus grant token as instructed) in ENV_FILE; optionally network:{allow:[<proxy prefix host>]} to stop exfil. B fallback: create body network:{allow:['<proxy host:port or IP/32>']}.
- **Caveats:** Brokering is not transparent: guest must call proxy_prefix, not api.openai.com. The grant token is guest-visible; whether it is usable from outside the sandbox is unverified. Facts from npm @mosaic-sandbox/sdk 0.15.9 (index.d.ts, compat/vercel.js credentialBroker note); sandbox.mosaicos.com unreachable directly.
- **Sources:** <https://sandbox.mosaicos.com/openapi.json>, <https://sandbox.mosaicos.com/>, <https://www.npmjs.com/package/@mosaic-sandbox/sdk>, <https://pypi.org/project/mosaic-sandbox/>

### namespace

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** modes DISABLED | ALLOW_ALL | ADVISORY (log only) | BLOCK, with ordered rules ALLOW / PROXY (via_domain) / INJECT
- **Granularity:** domains (match_domains, with *.wildcards). IP, CIDR and port matching aren't documented (unverified).
- **Limit to one host:** yes
- **Set where:** CreateInstance network_policy: inline `egress` (EgressPolicySpec) or `egress_policy_tag` (a workspace policy made with CreateEgressPolicy and updated with UpdateEgressPolicy)
- **Egress field:** networkPolicy:{egress:{mode:"BLOCK", rules:[{op:"ALLOW", matcher:{matchDomains:["proxy.example.com"]}}]}}
- **Enforced:** Namespace's platform network outside the micro-VM (the workload is a container inside the instance). Exact location unverified.
- **Plan:** unverified
- **Native injection:** yes
- **Mechanism:** INJECT rules set an HTTP header from a value resolved outside the workload: plaintext `value`, `from_secret_id` (Namespace Vault) or `from_endpoint` (an HTTP GET, cached once or until stale). Needs deep_packet_inspection:true (HTTP/HTTPS interception).
- **Injection field:** networkPolicy.egress:{mode:"BLOCK", deepPacketInspection:true, rules:[{op:"ALLOW", matcher:{matchDomains:["api.openai.com"]}}, {op:"INJECT", matcher:{matchDomains:["api.openai.com"]}, inject:{headerName:"Authorization", value:"Bearer sk-..."}}]}
- **Matches on:** domains only (match_domains)
- **Status:** present in the SDK protos (@namespacelabs/sdk 1.6.0) and documented at namespace.so/docs/security/egress-policy
- **CA and env:** Container envVars at create (the adapter sends them). Whether DPI's interception CA is installed automatically in the container is undocumented. If it isn't, the router writes it with RunCommandSync (the container user depends on the image).
- **Adapter today:** src/providers/namespace.ts: ComputeService/CreateInstance {shape, deadline, documentedPurpose, labels, containers:[{name:"sandbox", imageRef, args:[sleep infinity], envVars}]}. No networkPolicy.
- **Adapter change:** Add networkPolicy to CreateInstance. Category A: inline egress {mode:BLOCK, deepPacketInspection:true, rules:[ALLOW api.openai.com, INJECT Authorization with value or from_secret_id]} and a placeholder OPENAI_API_KEY env. Category B: {mode:BLOCK, rules:[ALLOW proxy domain]}. PROXY rules (via_domain) could also route api.openai.com through the router's proxy transparently.
- **Caveats:** namespace.so isn't reachable from this session; field names come from SDK-generated protobuf types and search snippets. Domain-only matching means the router's proxy needs a DNS name. The deprecated allowed_egress_domains is inline-only. The INJECT `value` is sent in the CreateInstance request (stored by Namespace); prefer from_secret_id or from_endpoint.
- **Sources:** <https://www.npmjs.com/package/@namespacelabs/sdk>, <https://namespace.so/docs/security/egress-policy>, <https://namespace.so/blog/protecting-your-workloads-with-egress-filtering>, <https://buf.build/namespace/cloud/docs/main:namespace.cloud.compute.v1beta>

### nanite

**A**, confidence low. Checked 2026-12-04.

- **Egress control:** unknown for the hosted API (the shuru runtime it is built on has a network.allow host list)
- **Granularity:** unknown (shuru: hostnames)
- **Limit to one host:** ?
- **Set where:** unknown; not in the create call the adapter uses ({name, env})
- **Egress field:** unknown
- **Enforced:** shuru-style host-side proxy outside the microVM (inferred)
- **Plan:** prepaid credits
- **Native injection:** yes
- **Mechanism:** Secrets 'stay outside': the key is stored with a list of allowed hosts via a PUT to a secrets endpoint; the sandbox sees only a stand-in/placeholder and the host-side proxy substitutes the real value on HTTPS requests to the listed hosts (same design as open-source shuru `--secret NAME=ENV@host1,host2`).
- **Injection field:** PUT {api}/v1/secrets/... {value, hosts:[...]} (exact route/shape unverified; not in npm @superhq/nanite 0.1.0)
- **Matches on:** destination host list; substitution of placeholder in request (shuru: headers incl. Basic auth)
- **Status:** documented on nanite.run homepage; maturity unknown
- **CA and env:** Create accepts env ({name, env}); exec takes env query params. A host-side MITM proxy is implied, so its CA must already be trusted in the guest (provider-managed).
- **Adapter today:** POST /v1/sandboxes {name, env}; exec via POST /v1/sandboxes/{name}/exec?env=K=V. No secret or network fields.
- **Adapter change:** PUT the resolved key to Nanite's secrets endpoint with hosts:['api.openai.com'], then pass the placeholder (not the value) as OPENAI_API_KEY in create env. Confirm whether secrets are account-wide or per sandbox and whether a create field binds them.
- **Caveats:** nanite.run docs unreachable (DNS blocked) and search returned only the homepage summary; route, field names, whether secrets are per-sandbox or account-wide, and any egress allowlist are UNVERIFIED. Read https://nanite.run/docs before implementing.
- **Sources:** <https://nanite.run/>, <https://superhq.ai/>, <https://github.com/superhq-ai/shuru>, <https://shuru.run/>, <https://www.npmjs.com/package/@superhq/nanite>

### northflank

**A**, confidence low. Checked 2026-12-04.

- **Egress control:** Allowlist. With no egress rules all outbound traffic is allowed; any rule turns it into an allowlist; denyAll blocks everything. Policies are team-level objects that select workloads by project and/or tags.
- **Granularity:** IP, CIDR, or hostname (hostname = TCP 443, hostname:port, hostname:* for all TCP), plus workload tags and projects.
- **Limit to one host:** yes
- **Set where:** A team-level network policy (POST /v1/network-policies or /v1/teams/{teamId}/network-policies) whose spec.restrictions selects tags/projects. Per sandbox only by giving each service a unique tag and creating a policy for it. Docs describe network policies for BYOC clusters.
- **Egress field:** CreateNetworkpolicyData = {name, spec:{restrictions:{tags:{enabled:true, items:['sbr-<id>'], matchCondition:'or'}, projects:{enabled:false, items:[]}}, egress:{denyAll?:true, allowTo:['proxy.example.com:443' | '203.0.113.10/32']}}} plus service `tags:['sbr-<id>']` on create (@northflank/js-client 0.13.1). Permission: Account > Networking > NetworkPolicies > Create.
- **Enforced:** Cluster network layer, outside the container (layer not documented). BYOC clusters can run gVisor or Kata (sandboxing.defaultSandbox).
- **DNS:** Unknown. Northflank's own blog recommends restricting DNS too, which suggests it isn't automatic.
- **Plan:** Docs place network policies on BYOC clusters. Unverified on Northflank's managed cloud and on the free 'Sandbox' plan the adapter targets.
- **Native injection:** yes
- **Mechanism:** Network-policy egressSecretInjection: the platform adds a header with the secret value to outbound requests for the listed hosts (product page: 'add to outbound requests at egress', value never enters the sandbox).
- **Injection field:** spec.egressSecretInjection = [{name:'openai', header:'Authorization', hosts:['api.openai.com'], value:'Bearer <real key>'}] in the network-policy create/patch body.
- **Matches on:** Host list + one header name. Value is literal (put any 'Bearer ' prefix in it). Path matching isn't offered.
- **Status:** In the public API client (0.13.1, 2026-12-02) and on the sandboxes product page. No docs page found. Availability outside BYOC and the TLS handling (it must MITM to add headers to HTTPS) are unverified.
- **CA and env:** Env: runtimeEnvironment on service create (the adapter passes spec.env there today). CA: write it over the exec WebSocket, with update-ca-certificates if the image runs as root (python:3.12-slim default does). Or use a custom image.
- **Adapter today:** POST /v1/projects/{p}/services/deployment {name, billing.deploymentPlan, deployment:{instances:1, external.imagePath, docker custom entrypoint sleep}, runtimeEnvironment: spec.env}, with exec over the command-exec WebSocket. No tags and no network policy.
- **Adapter change:** Add `tags:['sbr-<id>']` to the service body. Before create, POST /v1/network-policies with restrictions on that tag, egress allowTo (the secret hosts, or the proxy for B), and egressSecretInjection for each protected secret. Delete the policy in kill() and in the sweep. Gate it behind a provider option until verified on the account's cluster type, and fall back to C (warn) otherwise.
- **Caveats:** northflank.com was unreachable for direct fetch. Field shapes come from @northflank/js-client 0.13.1 typings; the semantics come from search excerpts of the network-policy docs and the product page. The secret value sits in a team-level policy object visible to team members with networking permissions. The existing adapter runs on the managed 'Sandbox' plan, where policies may not apply.
- **Sources:** <https://www.npmjs.com/package/@northflank/js-client>, <https://northflank.com/docs/v1/application/network/configure-network-policies>, <https://northflank.com/product/sandboxes>, <https://northflank.com/blog/how-to-design-networking-for-secure-ai-agent-sandboxes>, <https://northflank.com/docs/v1/application/network/configure-egress-ips>

### novita

**A**, confidence medium-high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (E2B-style), plus an on/off switch
- **Granularity:** allowOut: IP, CIDR, hostname. denyOut: IP/CIDR. In E2B's implementation hostnames match on TLS SNI (443) and the HTTP Host header (80) only; Novita's port behavior is unverified.
- **Limit to one host:** yes
- **Set where:** create body `network`, plus `allow_internet_access`. Runtime update exists in the SDK (SandboxNetworkUpdateOpts: allowOut/denyOut). Not supported on Novita's legacy domains (sandbox.novita.ai, us-01, us-ga-01, us-ga-1); the default us-phx-1.sandbox.novita.ai supports it.
- **Egress field:** POST /sandboxes {..., network:{allowOut:["<proxy ip or host>"], denyOut:["0.0.0.0/0"]}}
- **Enforced:** unverified. Novita's SDK is a fork of E2B's, and E2B enforces outside the microVM (an orchestrator tcpfirewall and nftables on the host); Novita doesn't document its own enforcement.
- **DNS:** unverified. In E2B, a domain in allowOut also allows the dnsServers (8.8.8.8 by default).
- **Plan:** none documented
- **Native injection:** yes
- **Mechanism:** Novita Secrets. An account-level secret {name, value, hosts} is created. A sandbox maps env vars to secrets, and the env var holds an opaque placeholder. Novita's outbound proxy swaps the placeholder for the real value only when the target host is in the secret's hosts, and tries to swap it back in responses.
- **Injection field:** POST /secrets {name, value, hosts:["api.openai.com"], description?} (PUT /secrets/{name} to update). Create sandbox with `secrets: {"OPENAI_API_KEY": "<secretName>"}` (SDK option secretEnvs).
- **Matches on:** hostnames, with *.prefix wildcards only; no path or port
- **Status:** GA in SDK novita-sandbox 2.1.6 (2026-12-02); docs pages exist
- **CA and env:** envVars at create (the adapter already sends them). The CA can be written through envd /files and installed with an exec; sandboxes run as user `user` with sudo in E2B-style templates (unverified on Novita). The HTTPS swap means Novita's proxy terminates TLS, so its CA must be trusted in the sandbox; whether Novita installs it automatically is undocumented.
- **Adapter today:** src/providers/novita.ts uses e2bCompatible: POST /v2/sandboxes {templateID, metadata, envVars, timeout}. No network and no secrets.
- **Adapter change:** Add an e2bCompatible option that adds `network` and `secrets` to the create body. Category A: on first use, upsert POST/PUT /secrets {name: sbr-<hash>, value, hosts:["api.openai.com"]}, then create with secrets:{OPENAI_API_KEY: name} and network:{allowOut:["api.openai.com"], denyOut:["0.0.0.0/0"]} so nothing else is reachable. Category B: network:{allowOut:[proxy], denyOut:["0.0.0.0/0"]}. Check that Novita's API accepts /v2/sandboxes with these fields; its SDK posts to /sandboxes.
- **Caveats:** docs.novita.ai couldn't be fetched (session network); the brokering claims come from web search snippets of docs.novita.ai/guides/sandbox-secret* and from the SDK source. E2B's newer `network.rules` (header transforms with ${e2b.secrets.X}) isn't in Novita's SDK types, so assume it isn't supported. Hosts are unrestricted by the secret itself, so pair it with allowOut/denyOut.
- **Sources:** <https://www.npmjs.com/package/novita-sandbox>, <https://docs.novita.ai/guides/sandbox-secret>, <https://docs.novita.ai/guides/sandbox-secret-sandbox-use>, <https://docs.novita.ai/guides/sandbox-secret-create>, <https://github.com/e2b-dev/infra/blob/main/spec/openapi.yml>, <https://github.com/e2b-dev/infra/tree/main/packages/orchestrator/pkg/tcpfirewall>, <https://e2b.dev/docs/sandbox/internet-access>

### opensandbox

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (ordered rules, defaultAction allow|deny)
- **Granularity:** FQDN, *.wildcard, IP, CIDR. TCP ports per rule (only with an IP/CIDR target or no target; a domain rule takes no ports). No UDP port scoping. DoT (853) is blocked.
- **Limit to one host:** yes
- **Set where:** create-time `networkPolicy`, changeable at runtime with GET/PUT/PATCH/DELETE /v1/sandboxes/{id}/networkpolicy. Server config `[egress] mode` (dns | dns+nft | forward), `egress.image` and `docker.network_mode="bridge"` must be set by the operator.
- **Egress field:** networkPolicy: {defaultAction:"deny", egress:[{action:"allow", target:"<proxy-ip>/32", ports:[3128]}]} (or target:"proxy.example.com")
- **Enforced:** An egress sidecar shares the sandbox's network namespace. It runs a DNS proxy, plus nftables in `dns+nft` mode. The main container is started with NET_ADMIN dropped (NET_RAW too in forward mode), so root in the workload can't change the rules. Plain `dns` mode enforces at the DNS layer only, so direct-IP connections are NOT blocked; use dns+nft.
- **DNS:** yes. All DNS goes to the sidecar's DNS proxy, which only answers allowed names. DoT/DoH are blocked in the newer profiles. IPv6 isn't handled by the iptables MITM redirect (fail closed only when configured).
- **Plan:** self-hosted. Needs Docker bridge mode or Kubernetes non-pooled. networkPolicy is rejected with gVisor (nftables are unsupported there), in host network mode, and with extensions.poolRef.
- **Native injection:** yes
- **Mechanism:** Credential Vault and Credential Proxy (OSEP-0012, implemented). The egress sidecar runs transparent mitmproxy on TCP 80/443 and a credential addon injects headers. The value is held in sidecar memory and never enters the app container. The response is redacted if the upstream echoes the value in headers.
- **Injection field:** create: credentialProxy:{enabled:true} plus networkPolicy (deny-default, with the bound host explicitly allowed). Then POST /v1/sandboxes/{id}/credential-vault {credentials:[{name:"openai", source:{type:"inline", value:"sk-..."}}], bindings:[{name:"openai", match:{hosts:["api.openai.com"], schemes:["https"]}, auth:{type:"bearer", credential:"openai"}}]}. Older servers expose this on the sidecar's own /credential-vault (endpoint port 18080). Sources can also be type `exchange` (a header-resolver endpoint).
- **Matches on:** exact hosts (array), scheme (https or http), methods, path globs. The binding host must be covered by an explicit allow rule. More than one matching binding fails closed.
- **Status:** implemented (1.1.0 to 1.3.0, server and SDKs at 1.3.0 as of 2026-11-30). Credential-bound TLS interception (OSEP-0023) is 'implementing', for Fast Sandbox.
- **CA and env:** Env is set at create (`env`; OPENSANDBOX_EGRESS_* keys are routed to the sidecar, not the workload). With credentialProxy.enabled the server installs the runtime-managed MITM CA bundle into the sandbox container itself. For category B, the router can write its own CA with execd /files/upload and run update-ca-certificates (the container user depends on the image, usually root).
- **Adapter today:** src/providers/opensandbox.ts (opensandboxCreateBody): {image|snapshotId, entrypoint, resourceLimits, timeout, env, metadata}. No networkPolicy and no credentialProxy.
- **Adapter change:** Add networkPolicy and credentialProxy to opensandboxCreateBody behind a capability flag. After waitForExecd, POST the vault to /v1/sandboxes/{id}/credential-vault (fall back to the sidecar's /credential-vault through endpoint 18080 and its headers). Category A: put a dummy OPENAI_API_KEY in env and leave HTTPS_PROXY unset. Category B fallback: networkPolicy deny-default allowing only the router proxy, with HTTPS_PROXY and the CA. The server operator must run `[egress] mode="dns+nft"`, `docker.network_mode="bridge"` and an egress image; detect a 400 and report it. Alternative for operators: `[egress] mode="forward"` with upstream_proxy pointing at the router's gateway relays every TCP connection by CONNECT, with no bypass (OSEP-0030).
- **Caveats:** Out-of-the-box server defaults (network_mode=host, egress mode=dns) do NOT enforce, so the router must confirm the operator's configuration (e.g. try creating with a networkPolicy and treat a 400 as unsupported). Incompatible with gVisor. The MITM CA path has issues with IPv6, cert-pinning clients and HTTP/2 edge cases. An upstream that echoes the value in a response body leaks it.
- **Sources:** <https://github.com/opensandbox-group/OpenSandbox/blob/main/specs/sandbox-lifecycle.yml>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/oseps/0012-credential-vault.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/oseps/0001-fqdn-based-egress-control.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/oseps/0023-credential-bound-tls-interception.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/oseps/0030-egress-upstream-proxy-forward-mode.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/server/configuration.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/server/opensandbox_server/services/docker/docker_service.py>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/server/opensandbox_server/services/validators.py>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/components/egress/docs/mitmproxy-transparent.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/egress-forward-mode.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/releases/1.2.0.md>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/releases/1.1.0.md>

### orble

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allow + deny rules, plus an 'allowlist only' mode that blocks everything else (Pro)
- **Granularity:** domains, wildcard domains (*.example.com), IPv4 addresses, CIDRs; ports not mentioned
- **Limit to one host:** yes
- **Set where:** runtime per box: GET|PUT /v1/boxes/{box}/egress (PUT replaces the whole policy; {} clears it). Not on the create call. Rules carry over to forks and snapshots.
- **Egress field:** PUT /v1/boxes/{box}/egress (exact JSON key names for block/allow/deny not published; unverified)
- **Enforced:** Provider side (box VM), not documented in detail; box user `agent` has passwordless sudo, so in-guest enforcement would be bypassable. Unverified.
- **Plan:** Pro ($20/month) for egress rules and secrets
- **Native injection:** yes
- **Mechanism:** Secrets (Pro): inside a box `$NAME` holds a placeholder (`orbph_…`, in /etc/environment and /etc/orble/secrets.env) that Orble swaps for the real value on outbound requests to the secret's hosts. Default header/format exist for OpenAI, Anthropic, GitHub and others. Optional HTTPS interception installs the account CA in affected boxes.
- **Injection field:** PUT /v1/secrets/{NAME} {value, hosts, header?, format?, boxes?, intercept?} (no boxes = every box); GET /v1/secrets; DELETE /v1/secrets/{NAME}
- **Matches on:** destination host list (first host also gets $NAME_URL); custom header name and format optional
- **Status:** Shipping on Pro; documented only via the CLI/console (REST routes recorded from the CLI by a third party)
- **CA and env:** No env at create (adapter writes an env file). Exec as `user: "root"` or the sudo-capable `agent` user, so a CA can be installed and update-ca-certificates run.
- **Adapter today:** POST /v1/boxes {name, size, from?}; env written to ENV_FILE after start and sourced by withEnvFile; no egress or secrets.
- **Adapter change:** Before create: PUT /v1/secrets/{ENVNAME} {value, hosts:["api.openai.com"], boxes:[boxName], intercept:true}. The box name is chosen by the router (sbrName), so it is known in advance. After create: PUT /v1/boxes/{name}/egress with an allowlist-only policy. Fallback B: an egress allowlist of just the proxy host.
- **Caveats:** Secret NAME is the env var name and is project-scoped, so two concurrent boxes needing different OPENAI_API_KEY values in one project would collide; use per-sandbox projects or accept one value per project. Pro plan needed. Whether interception is required for the swap on HTTPS (likely) is unclear. Official docs orble.tech/docs.md unreachable: REST shapes come from third-party plugin READMEs. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://orble.tech/pricing.md>, <https://orble.tech/business>, <https://github.com/thelaggingway/Orble-Helper>, <https://github.com/thelaggingway/bb-plugin-orble>, <https://www.npmjs.com/package/@orble/sdk>

### platinum

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (E2B-style), on/off, per-host rules
- **Granularity:** allowOut: IP, CIDR, hostname, *.wildcard. denyOut: addresses only. Hostnames match on SNI (443) and Host (80); other ports are filtered by address only. Allow wins over deny.
- **Limit to one host:** yes
- **Set where:** create body (`network`, `allow_internet_access`), applied to the VM's interface before boot. Runtime: POST /v1/sandboxes/{id}/network; GET shows the policy in force (owned and managed).
- **Egress field:** network:{allow_out:["<proxy>"], deny_out:["0.0.0.0/0"]}
- **Enforced:** outside the guest: the host applies it to the Cloud Hypervisor VM's interface (the host egress proxy does hostname filtering)
- **DNS:** unverified (with the residential proxy on, UDP other than DNS is dropped)
- **Plan:** prepaid credit; a warning field appears when a host is too old for hostname rules
- **Native injection:** yes
- **Mechanism:** Two ways. (1) Org secrets: POST /v1/secrets {name, value, allow:[exact hosts], headers:["authorization"], on_echo:"block"|"redact"}, then create with secrets:[name]. The control plane derives the egress and the header transform and applies them before first boot. Nothing lands in the guest: no env var, file or placeholder. (2) Inline network.rules {"api.openai.com":[{transform:{headers:{Authorization:"Bearer ..."}}}]}. Either way the host proxy terminates TLS for that host only, using a per-sandbox CA trusted inside the guest.
- **Injection field:** create: secrets:["<name>" | {secret, alias, header}] and/or network.rules; runtime: PUT /v1/sandboxes/{id}/secrets
- **Matches on:** secrets: exact hostnames, no wildcards; header names only (no body or query). rules: exact or *.wildcard host keys.
- **Status:** shipped in @platinum-dev/sdk 0.10.1 (2026-11-16); a binding reports armed | arming | unavailable
- **CA and env:** env at create (the adapter sends it). Files can be written with PUT /files. For native injection Platinum installs its own per-sandbox CA. For category B the router writes its CA and runs update-ca-certificates through /processes (the guest user is unverified).
- **Adapter today:** src/providers/platinum.ts: POST /v1/sandboxes?wait_for_state=running {name, template|image, cpu, ram_mb, env, metadata, region, auto_stop_minutes, auto_archive_days, auto_delete_days, backup_interval_min}. No network and no secrets.
- **Adapter change:** Category A: upsert an org secret (POST /v1/secrets {name:"sbr-<hash>", value, allow:["api.openai.com"], headers:["authorization"]}; on a value change use rotate), then create with secrets:["sbr-<hash>"] and network:{allow_out:["api.openai.com"], deny_out:["0.0.0.0/0"]}, plus env OPENAI_API_KEY=placeholder (SDKs refuse to start without one). Poll GET /v1/sandboxes/{id}/secrets until state=="armed". Category B fallback: network {allow_out:[proxy], deny_out:["0.0.0.0/0"]}.
- **Caveats:** The secret value is stored with Platinum (sealed). Echo protection is a tripwire, not a defence. The Daytona-compat fields (networkBlockAll, networkAllowList as CIDRs, domainAllowList, outboundProxyUrl in @daytonaio/sdk 0.234.3) are unverified on Platinum's Daytona-compatible surface: platinum.dev isn't reachable from this session. Use the native API.
- **Sources:** <https://www.npmjs.com/package/@platinum-dev/sdk>, <https://www.platinum.dev/docs/networking.md>, <https://www.daytona.io/docs/en/network-limits/>, <https://www.npmjs.com/package/@daytonaio/sdk>

### primeintellect

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist or denylist (mutually exclusive); '*' for all
- **Granularity:** exact hostname, leftmost '*.' wildcard, IPv4 address or IPv4 CIDR, optional :port or :low-high (domain entries only 80/443; other ports need IP/CIDR); no IPv6; max 1024 entries
- **Limit to one host:** yes
- **Set where:** create (network_allowlist / network_denylist / network_rules) and runtime PUT /api/v1/sandbox/{id}/egress-policy {allowlist, denylist, rules} (full replacement; GET shows applied vs desired generation)
- **Egress field:** POST https://api.primeintellect.ai/api/v1/sandbox body: "network_allowlist": ["proxy.example.com"] (plus "vm": true as the SDK sends)
- **Enforced:** outside the guest: 'VM layer' / the sandbox's node (hardware-isolated microVM)
- **Plan:** none found
- **Native injection:** yes
- **Mechanism:** Per-host HTTPS header substitution rules: network_rules {host: {headers: {Name: template}}} where templates reference platform secrets as ${prime.secrets.NAME}; platform secrets are stored once per user/team (POST /api/v1/secrets/ {name, value, teamId?}) and 'never enter the sandbox; the sandbox's node substitutes its value into the HTTPS request headers'. A set header replaces a same-name header the sandbox sent. A rule never grants egress (host must also be allowed).
- **Injection field:** create body "network_rules": {"api.openai.com": {"headers": {"Authorization": "Bearer ${prime.secrets.OPENAI_API_KEY}"}}}; CLI --inject-header
- **Matches on:** destination host (exact or one-label '*.' wildcard, DNS names only); max 32 hosts, 8 KiB headers, 10 secrets per host
- **Status:** shipping (prime-sandboxes 0.5.21, prime CLI 0.31.0); docs list 'header secret injection'
- **CA and env:** Env yes (environment_vars; separate per-sandbox `secrets` field is plain env, not brokering). Node MITMs TLS for rule hosts; whether its CA is pre-trusted in arbitrary images is not stated in the SDK (assume platform handles it; verify). Files via gateway /upload.
- **Adapter today:** src/providers/primeintellect.ts: POST https://api.primeintellect.ai/api/v1/sandbox with {name, docker_image, cpu_cores, memory_gb, timeout_minutes, environment_vars, labels, idempotency_key, team_id?}; no network fields and no `vm: true`.
- **Adapter change:** Upsert platform secret (POST /api/v1/secrets/ {name: UPPER_SNAKE, value}); add to create body: vm: true, network_allowlist: ['api.openai.com'], network_rules: {'api.openai.com': {headers: {Authorization: 'Bearer ${prime.secrets.<NAME>}'}}}; do not put the key in environment_vars (optionally set OPENAI_API_KEY to a dummy so SDKs start).
- **Caveats:** docs.primeintellect.ai unreachable (search snippet of /sandboxes/cli confirms 'network isolation' and 'header secret injection ... from outside the sandbox'); wire details from PyPI prime-sandboxes 0.5.21 models.py/sandbox.py and prime 0.31.0 CLI. Platform secret names are account/team-global: namespace and delete. Egress features documented for VM sandboxes ('VM is the only runtime').
- **Sources:** <https://pypi.org/project/prime-sandboxes/0.5.21/>, <https://pypi.org/project/prime/0.31.0/>, <https://docs.primeintellect.ai/sandboxes/cli>, <https://docs.primeintellect.ai/api-reference/sandboxes.md>, <https://api.primeintellect.ai/api/v1/sandbox/openapi.json>

### promigence

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** none / on (default 'egress') / allowlist
- **Granularity:** hostnames with leading *. wildcard; resolved names -> permitted addresses for TTL (address-level fence gated on names, not TLS-level; a host sharing an IP with an allowed one is reachable); no ports
- **Limit to one host:** yes
- **Set where:** create (run) field; runtime can only cut egress to none (POST /v1/sandboxes/{id}/network)
- **Egress field:** POST /v1/runs body `network: "none" | "egress" | {"allow": ["host", ...]}`
- **Enforced:** provider runtime (outside guest implied: refusals/lookups counted by the platform, GET /v1/sandboxes/{id}/network reports refused_hosts/refused_lookups)
- **DNS:** true
- **Plan:** not stated; error codes network_policy_unsupported / secret_binding_unsupported suggest some locations lack support
- **Native injection:** yes
- **Mechanism:** Host-bound stored secrets: sandbox env var holds a placeholder and the platform gives a provider-side URL per host (`urls`, plus auto-set base-URL vars such as OPENAI_BASE_URL / ANTHROPIC_BASE_URL). Requests sent through that URL whose configured header carries the placeholder are authenticated with the real value; value never enters the sandbox when raw: 'refused'. Requests sent straight to the real host are not authenticated (reverse-proxy, not transparent MITM).
- **Injection field:** POST /v1/secrets {name, value, hosts: ["api.openai.com"], headers?, raw: "refused", scan_responses?}; then run body `secrets: [{name, as: "OPENAI_API_KEY", mode?: "placeholder"}]`
- **Matches on:** host (exact or *.), request header (default authorization, x-api-key, api-key, x-goog-api-key); body/query use not available yet
- **Status:** beta product (private beta, SDK 0.1.0-beta.27); feature present in OpenAPI models
- **CA and env:** Run takes no plain env (adapter writes an env file); files PUT works; CA install via exec needs root (code `sandbox_no_root` exists for non-root snapshots). Not needed for category A.
- **Adapter today:** POST /v1/runs {snapshot, count:1, tier, timeout_ms, labels}; env written to a file after start; no network or secrets.
- **Adapter change:** Before the run: POST /v1/secrets with hosts + raw:'refused' (unique name per sandbox/key, delete at kill); add `secrets: [{name, as: "OPENAI_API_KEY"}]` to the run body; optionally `network: {allow: ["api.openai.com", ...]}`. Category-B fallback: `network: {allow: [<proxy host>]}`.
- **Caveats:** Secrets are org/project-wide objects, so the router must namespace and clean them up. Code can still USE the key against bound hosts (warning api_key_value). SDK expects base-URL style routing; tools that hard-code api.openai.com without honoring OPENAI_BASE_URL get unauthenticated calls. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@promigence/sdk/v/0.1.0-beta.27>, <https://www.promigence.ai/openapi.json>, <https://www.promigence.ai/pricing.md>

### render

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allow-all | deny-all | allow-list
- **Granularity:** hostname, exact match, wildcard only as leftmost label; protocol https only (allow-list blocks all non-HTTPS traffic)
- **Limit to one host:** yes
- **Set where:** create body only (no update endpoint in the API; snapshots inherit the source policy)
- **Egress field:** networkPolicy: { type: 'allow-list', rules: [ { domain: 'api.openai.com', protocol: 'https' } ] }  (or { type: 'deny-all' })
- **Enforced:** outside the Firecracker VM per Render blog ('outside broker'); exact layer not documented in the spec
- **DNS:** not documented; non-HTTPS protocols are blocked under allow-list
- **Plan:** Sandboxes are public beta (since 2026-11-04); credential creation requires a workspace admin
- **Native injection:** yes
- **Mechanism:** Sandbox-group credentials: Render injects a stored secret into matching outbound HTTPS requests (port 443) from sandboxes in the group; values never returned by the API
- **Injection field:** POST /v1/sandbox-groups/{sandboxGroupId}/credentials { id, domain: 'api.openai.com', value, enabled?, methods?, paths?, injection: { type: 'header'|'basic'|'cookie'|'query', name: 'Authorization', template: 'Bearer ${SECRET}' } }; sandbox created with sandboxGroupId
- **Matches on:** exact public DNS hostname (no IPs, ports, wildcards), optional methods and path patterns (* / **); header/basic/cookie/query injection; routing/connection headers not allowed; max 25 credentials per group
- **Status:** public beta (Render Sandboxes)
- **CA and env:** env on create (already passed). How Render's broker presents certificates (own CA in the VM?) not verified — docs unreachable. Exec has no env/cwd fields (adapter inlines them).
- **Adapter today:** src/providers/render.ts create(): POST https://api.render.com/v1/sandboxes {ownerId, sandboxGroupId (from options), name, plan, timeoutSeconds, idleTimeoutSeconds, env: spec.env, buildName}; no networkPolicy.
- **Adapter change:** Add `networkPolicy: { type: 'allow-list', rules: [{ domain: 'api.openai.com' }, ...] }` to the create body; ensure a group credential exists via POST /v1/sandbox-groups/{groupId}/credentials (or a per-run group) before create.
- **Caveats:** Credentials are group-scoped, not per-sandbox, and admin-only: per-request keys need a dedicated sandbox group or a shared credential; the API confirms saving, not that injection is active for a given sandbox. Policy cannot be changed after create. Beta. render.com unreachable; verified against @renderinc/sdk 1.13.0 generated OpenAPI schema + search snippets.
- **Sources:** <https://registry.npmjs.org/@renderinc/sdk/-/sdk-1.13.0.tgz>, <https://render.com/docs/sandboxes-creating>, <https://render.com/blog/introducing-render-sandboxes>

### runloop

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist via NetworkPolicy objects (allow_all false = deny by default)
- **Granularity:** hostname with wildcards (allowed_hostnames: ['github.com','*.npmjs.org']) and IPv4 CIDR with optional per-port rules (allowed_cidrs: [{cidr, ports:[{port:443}]}]). Flags: allow_agent_gateway, allow_mcp_gateway, allow_devbox_to_devbox, allow_runloop_mirrors.
- **Limit to one host:** yes
- **Set where:** Create a NetworkPolicy first (POST /v1/network-policies), then reference it at devbox create through launch_parameters.network_policy_id. It can also be applied to blueprints and snapshot resumes. Policies are updatable. Default cap is 100 policies per account.
- **Egress field:** launch_parameters.network_policy_id = <id of policy {name, allow_all:false, allowed_hostnames:['proxy.example'], allow_agent_gateway:true}>
- **Enforced:** Outside the devbox: Cilium network policy (SDK changelog) with DNS-level enforcement per the security page.
- **DNS:** true
- **Plan:** Provider is winding down. Transition support ended 2026-11-13, and api.runloop.ai stopped resolving on 2026-11-21 (adapter header). Off by default in the router.
- **Native injection:** yes
- **Mechanism:** Agent Gateway: an explicit gateway, not a transparent MITM. A GatewayConfig gives the upstream endpoint plus an auth_mechanism (header with key / bearer / basic) and up to 8 custom_headers; system configs 'openai' and 'anthropic' exist. At devbox create, gateways maps an env prefix to {gateway, secret}. The devbox gets <PREFIX>_URL (the gateway URL) and <PREFIX> (an opaque token bound to that devbox, which expires with it). Code calls the gateway URL with the token, and the gateway applies the real key server-side. The NetworkPolicy must set allow_agent_gateway:true. Tokens can also be minted later with POST /v1/devboxes/{id}/create_gateway_token.
- **Injection field:** devbox create body: gateways: { 'GWS_OPENAI': { gateway: 'openai', secret: '<secret name or id>' } }, with the secret created via the Runloop secrets API
- **Matches on:** one upstream endpoint per gateway config. The client must use the gateway base URL (OPENAI_BASE_URL=$GWS_OPENAI_URL, OPENAI_API_KEY=$GWS_OPENAI).
- **Status:** GA (beta label removed per SDK changelog). Moot while the API host is down.
- **CA and env:** Yes. environment_variables at create (the adapter passes them). file_mounts / exec can write a CA. The devbox user is configurable through launch_parameters.user_parameters (root possible).
- **Adapter today:** /home/user/sandboxrouting/src/providers/runloop.ts POSTs /v1/devboxes/create_and_await_running with blueprint_name, environment_variables, metadata and launch_parameters {keep_alive_time_seconds, resource_size_request/custom sizes}. No network_policy_id and no gateways.
- **Adapter change:** Create (or reuse) a secret and a NetworkPolicy {allow_all:false, allowed_hostnames:[...callerHosts], allow_agent_gateway:true}. Add launch_parameters.network_policy_id and gateways:{GWS_OPENAI:{gateway:'openai', secret}}. Export OPENAI_BASE_URL=$GWS_OPENAI_URL and OPENAI_API_KEY=$GWS_OPENAI in the sandbox env. Category B fallback: allowed_hostnames:[routerProxyHost] or allowed_cidrs with port.
- **Caveats:** Not transparent: the client must be pointed at the gateway URL, which suits OpenAI SDKs but not arbitrary tools. Secrets and policies are account-level objects. The service appears to be shut down (DNS for api.runloop.ai fails), so everything here is unverified against a live API. docs.runloop.ai was unreachable from this session; fields come from @runloop/api-client 3.0.0 types and changelog.
- **Sources:** <https://docs.runloop.ai/docs/network-policies>, <https://docs.runloop.ai/api-reference/network-policies/create-a-networkpolicy>, <https://docs.runloop.ai/docs/devboxes/ai-gateways>, <https://runloop.ai/blog/protect-api-keys-with-agent-gateway>, <https://runloop.ai/blog/network-policies-release>, <https://runloop.ai/security-2>, <https://docs.runloop.ai/docs/transitions/overview>, <https://www.npmjs.com/package/@runloop/api-client>

### runta

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist or denylist (default: denylist with empty list = allow all)
- **Granularity:** hostnames and wildcard host patterns ('*.example.com' matches subdomains only, not the apex); not URLs; no port or CIDR fields in the SDK
- **Limit to one host:** yes
- **Set where:** create (egress_policy on POST /v2/runtimes) and runtime (PATCH /v2/runtimes/{id}?expected_revision=N {egress_policy}); CLI 'runta egress set'
- **Egress field:** egress_policy: {mode:'allowlist', allowed_hosts:['api.openai.com']}  (denylist form: {mode:'denylist', denied_hosts:[...]})
- **Enforced:** Provider egress gateway outside the runtime (the same gateway injects secrets). Isolation type and whether code runs as root are not documented in what was reachable.
- **Plan:** none stated (trial accounts included)
- **Native injection:** yes
- **Mechanism:** 'Secret stubs': a tenant secret is stored once, then a runtime-scoped secret_configuration entry tells the egress gateway to add a header built from the secret to matching outbound requests. The value never enters the runtime.
- **Injection field:** PUT /v2/secrets/{name} {value, cache_ttl_secs}; then on POST /v2/runtimes (or PATCH) secret_configuration:[{secret_id:'<id>', egress_rules:[{host_pattern:'api.openai.com', path_pattern:'/v1/*', action:'header', name:'Authorization', value_template:'Bearer ${secret}'}]}] (entries may also carry env/files projections)
- **Matches on:** host pattern + optional path pattern; action 'header' with a header name and a value template
- **Status:** GA in the v2 API; the official SDK class is described as 'manages default secret-injection stubs'
- **CA and env:** Env yes (environment_variables on create; names starting RUNTA_ are reserved). Files can be uploaded through the REST file routes and commands run over the exec WebSocket, so a CA file plus update-ca-certificates is possible (root not verified).
- **Adapter today:** POST /v2/runtimes {name, environment_variables, resources:{requests:{vcpus, memory_mib}}, image, auto_shutdown_policy, auto_delete_policy} with an Idempotency-Key. No egress_policy or secret_configuration is sent (the API default denylist = open).
- **Adapter change:** Category A: PUT /v2/secrets/sbr-<id>-openai {value} (delete it in kill), then add secret_configuration:[{secret_id, egress_rules:[{host_pattern:'api.openai.com', path_pattern:'/*', action:'header', name:'Authorization', value_template:'Bearer ${secret}'}]}] to the create body and put a dummy OPENAI_API_KEY in environment_variables. Optionally add egress_policy {mode:'allowlist', allowed_hosts:[...]} to lock the destinations down.
- **Caveats:** Placeholder syntax differs by source: the docs' Secret Stubs page shows '${credential}', while the vendor's own fennec client (runta-dev/fennec, Dec 2026) requires '${secret}' in value_template. Test both. The TLS handling (how the gateway terminates HTTPS and whether a CA is pre-installed in images) was not found. The gateway must MITM to add headers, so custom images may need its CA. No port or CIDR egress rules. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://runta.com/docs/runtime/secrets-and-secret-injection/>, <https://runta.com/docs/getting-started/credential-injection/>, <https://runta.com/docs/reference/api/operations/createruntime/>, <https://runta.com/docs/reference/api/operations/patchruntime/>, <https://runta.com/docs/runtime/egress/>, <https://runta.com/docs/reference/cli/egress/>, <https://runta.com/docs/reference/sdk/typescript/api/shared/secret-models/>, <https://www.npmjs.com/package/@runta/runta-sdk>, <https://github.com/runta-dev/fennec/blob/main/internal/runta/provider_binding.go>, <https://github.com/runta-dev/fennec/blob/main/internal/runta/providers.go>

### runtime

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist (deny wins); empty allow = nothing
- **Granularity:** host, *.wildcard, IP, CIDR, IPv6 in []; optional :port (host names default to 80+443)
- **Limit to one host:** yes
- **Set where:** create field and runtime update
- **Egress field:** POST /v2/sandboxes body `network: {allowOutbound: ["proxy.example.com:8080"], denyOutbound: [...]}`; PUT /v2/sandboxes/{id}/network
- **Enforced:** outside ('past the walls every machine has'; egress proxy on host)
- **Plan:** not stated
- **Native injection:** yes
- **Mechanism:** Hidden secrets (default): machine sees a placeholder in envName; the egress proxy replaces it (or sets a header) only on HTTPS to the secret's hosts; optional method/path rules, git push and GraphQL limits. Visible secrets are plain env/file (not brokering).
- **Injection field:** PUT /v2/secrets/{name} {value, hosts: ["api.openai.com"], envName: "OPENAI_API_KEY", header?, format?, scope: {labelsAny: [{...}]}, policies: {rules: [{methods, paths}]}}; POST /v2/sandboxes body `secrets: ["name"]`
- **Matches on:** host (name or *.), credential headers or named header, optional method + path rules
- **Status:** GA (SDK 1.2.0, API version 2026-10-27)
- **CA and env:** Yes: `env` and `files` at create; user `runtime` with passwordless sudo or `root`.
- **Adapter today:** POST /v2/sandboxes {name, vcpu, memoryGB, labels, env, deleteAfterSeconds, from}; no network or secrets.
- **Adapter change:** PUT /v2/secrets/{sbr-name} with hosts and scope.labelsAny matching the sandbox's router label, then add `secrets: [name]` to create (and `network.allowOutbound` if desired). Delete secret at kill.
- **Caveats:** Secret scope defaults to every machine in the org and sandbox `secrets` defaults to all admitted secrets: router must set both to avoid leaking keys across sandboxes. Hidden value max 8192 chars, single line. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/withruntime/v/1.2.0>, <https://withruntime.com/docs/reference/sandboxes.md>, <https://api.withruntime.com/v2/openapi.json>

### sandbox0

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist and denylist: mode 'allow-all' | 'block-all' as the fallback, plus ordered trafficRules (first match wins)
- **Granularity:** domains, CIDRs, ports (port/endPort/protocol) and classified app protocols (http, tls, ssh, dns, udp, ...); protocolRules add HTTP method/path and MCP tool filtering
- **Limit to one host:** yes
- **Set where:** sandbox claim config.network, template spec.network, runtime GET/PUT /api/v1/sandboxes/{id}/network
- **Egress field:** POST /api/v1/sandboxes {template, config:{network:{mode:'block-all', egress:{trafficRules:[{name:'proxy', action:'allow', domains:['proxy.example.com'], ports:[{port:443, protocol:'tcp'}]}]}}}}
- **Enforced:** Outside the sandbox. The node-local ctld network runtime enforces it; the sandbox is a gVisor userspace network stack. Policy updates close existing TCP/UDP sessions, and cloud metadata endpoints are always blocked.
- **DNS:** true
- **Plan:** none stated
- **Native injection:** yes
- **Mechanism:** Egress auth. A credential source (team-scoped, write-only) is bound to the sandbox via network.credentialBindings with a projection (http_headers, or placeholder_substitution where the sandbox sees only an opaque placeholder that ctld replaces in the header/query/body). network.egress.credentialRules says where it applies. For HTTPS, tlsMode 'terminate-reoriginate' makes ctld MITM the TLS, and Sandbox0 exposes its MITM CA as SANDBOX0_NETWORK_MITM_CA_FILE and sets common TLS env vars to a combined bundle.
- **Injection field:** POST /api/v1/credential-sources {name, resolverKind:'static_headers', spec:{staticHeaders:{values:{token:'sk-...'}}}}; claim config.network.credentialBindings:[{ref:'openai', sourceRef:'<name>', projection:{type:'http_headers', httpHeaders:{headers:[{name:'Authorization', valueTemplate:'Bearer {{ .token }}'}]}}}] + config.network.egress.credentialRules:[{credentialRef:'openai', protocol:'https', tlsMode:'terminate-reoriginate', domains:['api.openai.com'], ports:[{port:443}], failurePolicy:'fail-closed'}]
- **Matches on:** domains + ports + protocol, optionally httpMatch (methods, exact paths, path prefixes, query and header matchers)
- **Status:** documented in the public docs and OpenAPI; credential-sources API GA in SDK 0.10.x
- **CA and env:** Env yes (config.env_vars on claim). Files through the files API, commands through cmd contexts. With native MITM the platform installs its own CA bundle env, so the router needs no CA of its own for Category A.
- **Adapter today:** POST /api/v1/sandboxes {template, config:{env_vars, hard_ttl, resources:{memory}}}. No network config.
- **Adapter change:** Category A: POST /api/v1/credential-sources (one per sandbox, deleted at kill), then add config.network {mode:'allow-all' or 'block-all', credentialBindings:[...], egress:{credentialRules:[...], trafficRules:[...]}} to the claim and put a placeholder OPENAI_API_KEY in env_vars (or use placeholder_substitution so the SDK sends the placeholder). Category B is also possible via trafficRules allowing only the proxy host/port.
- **Caveats:** Credential sources are region- and team-scoped named objects, so they need cleanup. Body substitution needs a known Content-Length and an uncompressed body under 1 MiB. Wildcard domain syntax wasn't confirmed in the docs. The default resolve cache is 5 min (rotation invalidates it actively).
- **Sources:** <https://sandbox0.ai/docs/sandbox/network>, <https://sandbox0.ai/docs/sandbox/credential/egress-auth>, <https://sandbox0.ai/docs/sandbox/credential>, <https://sandbox0.ai/docs/sandbox/proxy>, <https://github.com/sandbox0-ai/sdk-js/blob/main/openapi.yaml>, <https://github.com/sandbox0-ai/sandbox0/blob/main/docs/sandbox/network/page.mdx>, <https://github.com/sandbox0-ai/sandbox0/blob/main/docs/credential/egress-auth/page.mdx>, <https://pkg.go.dev/github.com/sandbox0-ai/sandbox0/manager/pkg/egressauthstore>

### smol

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** blocked / open / allowlist (hosts + CIDRs)
- **Granularity:** exact hostnames or *. subdomain wildcards (not bare domain), CIDR ranges; no ports
- **Limit to one host:** yes
- **Set where:** create field and runtime (running cloud machine takes a new allow list at once; switching to/from allow-all needs stop)
- **Egress field:** POST /v1/machines body `network: {mode: "allowCidrs", hosts: [...], cidrs: ["203.0.113.10/32"]}`
- **Enforced:** host (virtio-net backend 'enforces allow lists on the host'); host names are resolved/enforced at DNS inside the machine, so CIDR entries are the stronger form
- **DNS:** true
- **Plan:** not stated
- **Native injection:** yes
- **Mechanism:** Stored credentials: guest env var holds a placeholder; the node substitutes the value only in headers of HTTPS requests to the credential's hosts; machine never holds it. Updatable live.
- **Injection field:** PUT /v1/credentials/{name} {envVar: "OPENAI_API_KEY", hosts: ["api.openai.com"], value}; POST /v1/machines body `credentials: ["name"]`
- **Matches on:** exact hosts (no wildcards), headers only, HTTPS only (methods filter local only)
- **Status:** GA (in OpenAPI and smolmachines 1.38.1)
- **CA and env:** Yes: `env` at create; files PUT; exec as root by default (per-command user optional).
- **Adapter today:** POST /v1/machines {name, source, resources, env, labels, network: {mode: "open"}, ttlSeconds}; then start.
- **Adapter change:** PUT /v1/credentials/{sbr-name} then add `credentials: [name]`; optionally switch `network` to {mode: "allowCidrs", hosts: ["api.openai.com"]}. Delete credential at kill.
- **Caveats:** Credentials are account-wide by name: updating a value reaches every machine bound to it, so use unique names. Adapter header cites npm `smolvm`, which is an empty placeholder package; the real SDK is npm `smolmachines`. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/smolmachines/v/1.38.1>, <https://smolmachines.com/docs/cloud/lifecycle-storage-networking>, <https://smolmachines.com/openapi.json>

### stateset

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + denylist; org policy (allow_all, allowed_domains, denied_domains, allowed_ports) plus a per-sandbox override that can only narrow it
- **Granularity:** hostnames, '*.domain' wildcards, IPs and CIDRs (per-sandbox override); destination ports at org level; the whitepaper says sandbox egress is limited to 80/443 and DNS
- **Limit to one host:** yes
- **Set where:** create field egress (per sandbox), PATCH /sandbox/{id}/egress (live), org-wide PUT /settings/egress
- **Egress field:** POST /api/v1/sandbox/create {..., egress:{allow:['proxy.example.com'], deny:[]}}
- **Enforced:** Outside the sandbox. A Kubernetes NetworkPolicy denies direct TCP and allows only DNS and the egress-proxy port (15001); the proxy fails closed. The per-sandbox override is 'enforced by the egress proxy whatever the deployment's monitor/enforce mode'. gVisor isolation.
- **DNS:** false
- **Plan:** not stated; the per-sandbox override can't widen the org policy
- **Native injection:** yes
- **Mechanism:** Two options. (1) Egress credential gateway: the sandbox calls $STATESET_EGRESS_GATEWAY_URL/<host>/<path> over plain HTTP; the gateway originates TLS to <host> and adds the header from an org secret of scope 'egress', which is never injected into the sandbox. This is a reverse proxy, not a transparent one, so the base URL must point at the gateway. (2) inference option: the sandbox gets OPENAI_BASE_URL/ANTHROPIC_BASE_URL pointing at the controller's LLM gateway plus a sandbox-scoped token as OPENAI_API_KEY; the gateway signs calls with the org secret.
- **Injection field:** POST /api/v1/secrets {name, value, scope:'egress', allowed_hosts?}; create body credentials:[{host:'api.openai.com', header:'authorization', format:'Bearer {secret}', secret:'<secret name>', path_prefix?}] or inference:{openai:{secret_name:'OPENAI_API_KEY'}}; live: PATCH /sandbox/{id}/egress {credentials}
- **Matches on:** host (exact or '*.domain') + optional path_prefix; one header with a {secret} format template
- **Status:** shipped in @stateset/sandbox-sdk 2.18.0 (governance / EGRESS_CREDENTIALS.md); no beta label
- **CA and env:** Env yes (env on create). Files go through /sandbox/{id}/files and commands through execute. gVisor sandbox; root not verified.
- **Adapter today:** POST /api/v1/sandbox/create {cpus/memory, resource_class:'dedicated', timeout_seconds, env, image|template} with an Idempotency-Key. No egress, credentials or inference fields.
- **Adapter change:** Category A: create an org secret of scope 'egress' (POST /secrets, name per sandbox, deleted at kill), then send credentials:[{host:'api.openai.com', header:'authorization', format:'Bearer {secret}', secret}] and set OPENAI_BASE_URL='$STATESET_EGRESS_GATEWAY_URL/api.openai.com/v1' with a dummy OPENAI_API_KEY in env. For OpenAI/Anthropic/Google specifically, use inference:{openai:{secret_name}}. Add egress:{allow:['api.openai.com']} to stop direct exfiltration paths.
- **Caveats:** The gateway is NOT a transparent MITM: clients must use the gateway URL, so arbitrary tools that hardcode api.openai.com won't get the key, and the router must rewrite base URLs. Org secrets are org-wide objects (name collisions, cleanup). For Category B the router's proxy must be on 80/443. Its traffic goes through StateSet's own egress proxy, so a CONNECT to a third-party proxy may not work. Unverified. The source repo (stateset/stateset-sandbox) is private; claims come from SDK types and the StateSet whitepaper. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://www.npmjs.com/package/@stateset/sandbox-sdk>, <https://pypi.org/project/stateset-sandbox/>, <https://stateset.com/blog/ai-agent-sandbox-whitepaper>, <https://api.sandbox.stateset.app/openapi.json>, <https://sandbox.stateset.app/llms.txt>

### superserve

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist + denylist (allow_out / deny_out); private, link-local and loopback always blocked
- **Granularity:** allow_out: IPs, CIDRs and domains, with wildcards *.example.com matching subdomains at any depth but not the apex. deny_out: IPs/CIDRs only. Allow wins over deny on overlap. No port rules documented.
- **Limit to one host:** yes
- **Set where:** create field `network` and runtime update (PATCH via Sandbox.update / updateById; 409 while paused)
- **Egress field:** POST /sandboxes body `network: {allow_out: ["proxy.example.com"], deny_out: ["0.0.0.0/0"]}`
- **Enforced:** Outside the guest: the SDK says an 'in-host daemon' swaps tokens at egress; a network log records allow/deny verdicts per connection.
- **DNS:** true
- **Plan:** None stated
- **Native injection:** yes
- **Mechanism:** Team Secrets: the sandbox sees a stand-in proxy token in an env var, and the in-host daemon swaps it for the real credential on outbound requests to the secret's allowed hosts. Provider shortcuts (e.g. openai, anthropic) preset auth and hosts. Audit log per request.
- **Injection field:** POST /secrets {name, value, provider? | auth:{type:bearer|basic|api-key|custom, header?, prefix?, username?, headers?} | {perHost:[...]}, hosts}; create field `secrets: {ENV_VAR: secretName}`; POST/DELETE /sandboxes/{id}/secrets/{envKey} at runtime
- **Matches on:** upstream host list per secret (or perHost rules); header per auth type
- **Status:** GA in SDK 0.14.1
- **CA and env:** Yes: `env_vars` at create; files and commands via the data plane, so the router can write a CA file and run update-ca-certificates. Not needed for category A.
- **Adapter today:** POST /sandboxes {name, from_template, timeout_seconds, auto_delete_seconds:0, metadata, env_vars: spec.env}; no network or secrets.
- **Adapter change:** POST /secrets {name:`sbr-<id>-OPENAI_API_KEY`, value, provider:"openai"} (or auth+hosts), then create with `secrets: {OPENAI_API_KEY: thatName}` and `network: {allow_out:["api.openai.com", dns resolver], deny_out:["0.0.0.0/0"]}`; delete the secret on kill.
- **Caveats:** A deny-all also blocks DNS: allow 1.1.1.1 or 8.8.8.8 with domain rules. Never deny *.superserve.ai. A doc PR notes allow_out alone without deny may restrict only HTTP/HTTPS, so always pair it with deny_out 0.0.0.0/0. Official docs host unreachable; confirmed from the SDK source and the GitHub SKILL.md.
- **Sources:** <https://www.npmjs.com/package/@superserve/sdk>, <https://github.com/superserve-ai/superserve/blob/main/skills/superserve/SKILL.md>, <https://docs.superserve.ai/sandbox/networking>, <https://docs.superserve.ai/sdk-reference/sandbox>, <https://github.com/superserve-ai/superserve/pull/491>, <https://github.com/superserve-ai/superserve/pull/586>

### tangle

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** modes open | strict (allowlist) | blocked, on the native API. The E2B-compat route the adapter uses has only allow_internet_access (bool).
- **Granularity:** domains (allowDomains strings, or {domain, allowPrivateIps:[CIDR]}). Whether IP literals are allowed is unverified. includeImplicitDomains toggles the platform's implicit domains.
- **Limit to one host:** yes
- **Set where:** native POST /v1/sandboxes `egressPolicy` at create; runtime box.egress.update(). The E2B route: allow_internet_access only.
- **Egress field:** egressPolicy:{mode:"strict", allowDomains:["proxy.example.com"], includeImplicitDomains:false}
- **Enforced:** per the SDK docs: 'enforced by the sandbox-side iron-proxy (layer-7 HTTP/HTTPS filter) plus a host firewall chain that funnels the sandbox through it', so the host firewall is outside the box. A sandbox with no policy gets the platform default (strict with implicit domains on production hosts).
- **Plan:** prepaid credit
- **Native injection:** yes
- **Mechanism:** proxySecrets: a stored secret (secretRef key) is presented by the egress proxy as bearer, basic, header or query for matching hosts, methods and paths. The box env var (envName) holds only a placeholder (opaque or JWT-shaped). Bare `secrets` names default to box env delivery (NOT brokered) unless saved policy chooses proxy custody.
- **Injection field:** native create: proxySecrets:[{hosts:["api.openai.com"], envName:"OPENAI_API_KEY", secretRef:{kind:"secret-ref", key:"<stored name>"}, presentation:{type:"bearer"}}]; the secret is stored first through the team/user secrets API (upsertSecret(teamId, name, value, {hosts, header})).
- **Matches on:** hosts list, optional methods and paths
- **Status:** in SDK @tangle-network/sandbox 1.0.831 (2026-12-04); not in the /e2b compat routes as far as known
- **CA and env:** envVars at create (the adapter sends them). Files are writable with POST /e2b/sandboxes/{id}/files (5 MiB max). Whether the iron-proxy's CA is preinstalled in the box is unverified (it's needed for HTTPS presentation).
- **Adapter today:** src/providers/tangle.ts uses Tangle's E2B-compat routes: POST /e2b/sandboxes {templateID, metadata, envVars, timeout, allow_internet_access:true}.
- **Adapter change:** The /e2b route can only toggle allow_internet_access, and false would also cut the proxy, so B or A needs the native POST /v1/sandboxes. Category B: egressPolicy {mode:"strict", allowDomains:[proxyHost], includeImplicitDomains:false}. Category A: upsert the stored secret, then a native create with proxySecrets [{hosts:["api.openai.com"], envName:"OPENAI_API_KEY", secretRef:{kind:"secret-ref", key}, presentation:{type:"bearer"}}] and egressPolicy strict allowing only the bound hosts. Check that a natively created sandbox id works with the /e2b process and file routes; if not, use the runtime endpoint as the SDK does.
- **Caveats:** sandbox.tangle.tools/openapi.json isn't reachable from this session. Field names come from the published SDK's type definitions, not the server spec. The 'sandbox-side iron-proxy' wording leaves it unclear whether part of the filter runs inside the guest; the host chain is what makes it non-bypassable. Since revealSecret exists, the account owner can read stored values (not the box).
- **Sources:** <https://www.npmjs.com/package/@tangle-network/sandbox>, <https://sandbox.tangle.tools/openapi.json>, <https://sandbox.tangle.tools/llms.txt>

### tenki

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allowlist (default allow-all; allowOutbound:false blocks all)
- **Granularity:** exact hostname, '*.' (one label) and '**.' (any depth) wildcards, IPv4 CIDR, extra TCP ports (allowedPorts, up to 64), publicEgress tcp/udp ports. With interceptHttps, per-request httpRules (domains, methods, exact/prefix/RE2 path).
- **Limit to one host:** yes
- **Set where:** CreateSession body (inline), or named workspace egress policies pinned by name at create (merged; later edits don't change the session)
- **Egress field:** CreateSession { allowOutbound: true, egress: { allowDomains: ["proxy.example"], allowCidrs?: [], interceptHttps?: bool, httpRules?: [], allowedPorts?: [], publicEgress?: {tcpPorts, udpPorts} }, egressPolicies?: ["name"], secretPolicies?: ["name"] } (proto tenki.sandbox.v1, egress = field 39)
- **Enforced:** Outside the guest: the platform egress proxy plus a controlled DNS resolver check resolved names, TLS SNI and the HTTP Host. Connections may only reach addresses an allowed name resolved to, or allowed CIDRs. Without interceptHttps, other ports stay open to the addresses of allowed names, and domain fronting on a shared CDN is possible.
- **DNS:** true
- **Plan:** Workspaces that never bought credits get RESTRICTED network: only common developer services on ports 80/443/22. allowCidrs is rejected there, and allowDomains can only narrow that list. A router proxy host would be dropped unless the workspace has purchased credits.
- **Native injection:** yes
- **Mechanism:** Two mechanisms. (1) 'Transparent HTTPS secrets': create workspace secrets plus a secret policy, then select it at create with secretPolicies. Code in the sandbox sends 'Authorization: Bearer secrets://API_TOKEN'. The egress proxy terminates TLS with a managed CA the guest trusts and substitutes the value. Unavailable resolvers fail closed. (2) Session injection credentials: client.createWithInjectionCredentials([new InjectionCredentialInput(name, bytes, rules)]). The value is bytes sent to the control plane, and the guest sends secrets://NAME in the configured header. This one is gated per workspace by the flag 'sandbox-session-credentials', default off. Both use the interceptor's MITM.
- **Injection field:** secretPolicies: ["<policy>"] on CreateSession, with WorkspaceSecretsService policies.create(name, [{origin:'https://api.openai.com', methods:['POST'], pathPrefix:'/v1/', header:'Authorization', secrets:['OPENAI_API_KEY']}]). Or the CreateSessionWithInjectionCredentials RPC with rules {origin, methods, pathPrefix, header}.
- **Matches on:** origin (scheme+host), HTTP methods, path prefix, then one location per rule: a header, a queryParameter or a jsonPointer
- **Status:** secret policies documented in SDK 1.9.0 README (GA status not stated); session injection credentials gated per workspace (off by default)
- **CA and env:** Yes. Env goes in CreateSession.env (the adapter passes it). With interceptHttps, Tenki installs its CA at /usr/local/share/ca-certificates/tenki-egress.crt and sets NODE_EXTRA_CA_CERTS / SSL_CERT_FILE / REQUESTS_CA_BUNDLE. For a router proxy, write the CA with WriteFile and run update-ca-certificates through Run. The guest user is 'tenki' (sudo not verified).
- **Adapter today:** /home/user/sandboxrouting/src/providers/tenki.ts calls SandboxService.CreateSession (Connect JSON) with allowInbound:true, allowOutbound:true, env, cpuCores, memoryMb, maxDuration, registryRef/snapshotId and disableTailnet:false. It sets no egress or secretPolicies.
- **Adapter change:** Native path: before create, upsert a workspace secret (e.g. OPENAI_API_KEY) and a secret policy {origin:'https://api.openai.com', header:'Authorization', secrets:[name]} through WorkspaceSecretsService. Then add secretPolicies:[policy] and egress:{allowDomains:['api.openai.com', ...callerHosts], interceptHttps:true} to CreateSession, and set env OPENAI_API_KEY='secrets://OPENAI_API_KEY' (the SDK will send 'Bearer secrets://...'). Category B fallback: egress:{allowDomains:[routerProxyHost]} (+ allowedPorts if the proxy is not on 443/80).
- **Caveats:** Workspace secrets/policies persist at workspace level, not per session, so the router has to name and clean them up. Restricted-network workspaces can't reach an arbitrary proxy host. Interception is HTTP/1.1 only, WebSockets get 501, and the JVM needs a manual truststore import. An upstream that echoes credentials can leak the value. luxor.ai docs were unreachable from this session; claims come from the @tenkicloud/sandbox 1.9.0 README and types.
- **Sources:** <https://www.npmjs.com/package/@tenkicloud/sandbox>, <https://luxor.ai/docs/sandbox/sdk>, <https://github.com/LuxorLabs/tenki-sdk-es>

### upstash

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allow-all (default) / deny-all / custom allowlist
- **Granularity:** allowedDomains (exact, lowercase, wildcard *.x.com does not match apex) and allowedCidrs / deniedCidrs (deny wins); private ranges always blocked
- **Limit to one host:** yes
- **Set where:** Create field; runtime update via box.updateNetworkPolicy for regular boxes (reportedly not for EphemeralBox)
- **Egress field:** POST /v2/box body `network_policy` { mode: 'custom', allowed_domains: [...], allowed_cidrs: [...] } (SDK: networkPolicy { mode, allowedDomains, allowedCidrs }); snake_case REST names per search excerpt
- **Enforced:** Outside the container (host network stack / proxy); box is a hardened container, not a VM
- **Plan:** none documented (developer preview)
- **Native injection:** yes
- **Mechanism:** Attach Headers: a host-side TLS-intercepting proxy adds configured headers to matching outbound HTTPS requests; the value never appears in env, files or process memory in the box.
- **Injection field:** POST /v2/box body `attach_headers` (SDK attachHeaders: map host pattern -> headers, e.g. { 'api.openai.com': { Authorization: 'Bearer ...' } }); account-level global headers merged, per-box overrides
- **Matches on:** Host pattern, HTTPS port 443 only; no path/method matching; HTTP/2 to matched hosts downgraded to HTTP/1.1; fixed at create
- **Status:** Documented (Box is developer preview)
- **CA and env:** Create takes env_vars (adapter uses it). Proxy CA trust for attach_headers is handled by the platform (not explicitly documented). Root/sudo in box not documented.
- **Adapter today:** POST /v2/box { ephemeral:true, size, ttl, runtime, env_vars: spec.env }. No network_policy or attach_headers.
- **Adapter change:** Add `attach_headers: { 'api.openai.com': { Authorization: 'Bearer <key>' } }` and keep OPENAI_API_KEY as a placeholder in env_vars; optionally `network_policy: { mode: 'custom', allowed_domains: [...] }`. For B: network_policy custom with only the proxy domain/CIDR.
- **Caveats:** upstash.com unreachable from this session; facts from search excerpts of upstash.com/docs/box pages. Exact JSON shape of attach_headers values inferred from SDK examples. Ephemeral boxes may not support policy updates.
- **Sources:** <https://upstash.com/docs/box/overall/attach-headers>, <https://upstash.com/docs/box/overall/network-policy>, <https://upstash.com/docs/box/overall/ephemeral-box>, <https://upstash.com/docs/box/overall/security>, <https://vercel.com/kb/guide/vercel-sandbox-vs-upstash-box>, <https://vercel.com/kb/guide/migrate-from-upstash-box-to-vercel-sandbox>

### vercel

**A**, confidence high. Checked 2026-12-04.

- **Egress control:** allow-all | deny-all | custom allowlist (domains + subnets.allow/deny)
- **Granularity:** domain (SNI-based, TLS only) with * wildcard; CIDR allow/deny (deny takes precedence); no port field. Per-domain rules can further match path/method/query/headers and answer with a fixed response.
- **Limit to one host:** yes
- **Set where:** create body (POST /v3/sandboxes networkPolicy), update on running session (POST /v2/sandboxes/sessions/{sessionId}/network-policy) and PATCH /v2/sandboxes/{name}
- **Egress field:** networkPolicy: 'deny-all' -> {mode:'deny-all'}; custom: { allow: { 'api.openai.com': [ { transform: [ { headers: { authorization: 'Bearer ...' } } ] } ] }, subnets?: { allow?: [], deny?: [] } }
- **Enforced:** host-side firewall outside the Firecracker microVM (cannot be modified from inside)
- **DNS:** deny-all blocks DNS too; domain rules only admit TLS with SNI (plain HTTP blocked). Literal-IP / custom-resolver traffic inside an allowed subnet bypasses SNI filtering and brokering; domain fronting (SNI != Host) not blocked by default.
- **Plan:** all firewall features on Hobby since 2026-08-05 (previously Pro/Enterprise)
- **Native injection:** yes
- **Mechanism:** credentials brokering via `transform` rules in the network policy: the host firewall terminates TLS only for domains with transform/forwardURL rules (per-sandbox CA mounted at /usr/local/share/ca-certificates/vercel-proxy-ca.pem and added to the system bundle), sets/overwrites headers, re-encrypts upstream. Header values never enter the VM (API returns them as <redacted>). Alternative: forwardURL to your own HTTPS proxy.
- **Injection field:** networkPolicy.allow[domain][].transform[].headers (wire legacy shape: injectionRules[{domain, headers, match}])
- **Matches on:** domain (+ optional match on path exact/startsWith/regex, method, query, request headers); any header names; overwrites sandbox-set headers; HTTPS only
- **Status:** GA (changelog 'Safely inject credentials in HTTP headers'); SDK @vercel/sandbox 5.1.0
- **CA and env:** env on create (already passed). Default user vercel-sandbox with sudo available (runCommand sudo:true), so a CA can be installed; but Vercel already injects its own per-sandbox CA for brokered domains, so a second router MITM is unnecessary. Containers run inside the VM must trust the mounted CA themselves.
- **Adapter today:** src/providers/vercel.ts create(): POST https://vercel.com/api/v3/sandboxes (image) or /v2/sandboxes (runtime) ?teamId=, body {projectId, ports, timeout, resources:{vcpus}, image|runtime, env: spec.env, tags, persistent:false}; no networkPolicy.
- **Adapter change:** Add `networkPolicy: { allow: { 'api.openai.com': [{ transform: [{ headers: { authorization: 'Bearer ' + key } }] }], ...otherAllowedDomains: [] } }` to the create body (v3 confirmed via SDK; v2 runtime path unverified). Optionally subnets.deny for raw-IP egress.
- **Caveats:** SNI-only matching: domain fronting possible, raw IPs in subnets.allow bypass brokering (irrelevant to key secrecy because the key never enters the VM). A category-B fallback would need the proxy reached over TLS with SNI (HTTPS proxy) or via subnets.allow with a static IP, since plain HTTP CONNECT is not SNI. vercel.com unreachable from this session; verified against @vercel/sandbox 5.1.0 source + search snippets of docs.
- **Sources:** <https://registry.npmjs.org/@vercel/sandbox/-/sandbox-5.1.0.tgz>, <https://vercel.com/docs/sandbox/concepts/firewall>, <https://vercel.com/changelog/safely-inject-credentials-in-http-headers-with-vercel-sandbox>, <https://vercel.com/changelog/full-sandbox-egress-firewall-now-available-on-hobby-plan>, <https://vercel.com/blog/a-sandbox-without-a-network-boundary-is-only-half-a-sandbox>, <https://vercel.com/docs/sandbox/concepts/runtimes>

### watasu

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + denylist (E2B-style): allow_out, deny_out, allow_internet_access, allow_package_registry_access, egress_profile(s), network_class
- **Granularity:** entries such as 'pypi.org:443' (host:port), IPs/CIDRs ('169.254.169.254', ALL_TRAFFIC = '0.0.0.0/0'); exact matching rules unverified
- **Limit to one host:** yes
- **Set where:** create body (top-level network fields) and runtime PUT /sandboxes/{id}/network (atomic replace)
- **Egress field:** POST /v1/sandboxes {..., allow_internet_access:false, allow_out:["proxy.example.com:443"], deny_out:["0.0.0.0/0"]} or rules-based allow
- **Enforced:** Provider egress layer (unverified; docs host unreachable)
- **Plan:** Unknown
- **Native injection:** yes
- **Mechanism:** Per-host network `rules` with `transform.headers`: the egress layer adds or overrides headers (e.g. authorization) on requests to that host, so the sandbox never holds the key. SDK README example: rules {'api.example.com': [{transform:{headers:{authorization:'Bearer token'}}}]} with allowOut: rules.keys().
- **Injection field:** create/PUT network body `rules: {"api.openai.com": [{transform: {headers: {authorization: "Bearer sk-…"}}}]}`
- **Matches on:** destination host key; header injection only (no path matching in the SDK types)
- **Status:** Present in @watasu/sdk 0.1.77; documentation status unverified
- **CA and env:** Yes: `envs` at create; commands over the process WebSocket can write a CA and run update-ca-certificates (user privileges unverified).
- **Adapter today:** POST /v1/sandboxes {team, template, timeout, lifecycle:{on_timeout:"kill", auto_resume:false}, metadata, envs: spec.env}; no network fields.
- **Adapter change:** Add `rules: {"api.openai.com": [{transform:{headers:{authorization:`Bearer ${key}`}}}]}`, `allow_out: ["api.openai.com"]` and `deny_out: ["0.0.0.0/0"]` (or allow_internet_access:false) to the create body. Fallback B: allow_out = [proxyHost].
- **Caveats:** By analogy with E2B, a rule likely does not grant egress by itself, so list the host in allow_out too. Whether HTTPS header injection requires a Watasu CA in the guest is unknown. Header values are stored in the sandbox's network config (readable via GET?), so check that reads redact them. docs.watasu.io/sandboxes/networking.md unreachable. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/@watasu/sdk>, <https://docs.watasu.io/sandboxes/networking.md>, <https://docs.rs/watasu/latest/watasu/>

### workpaper

**A**, confidence low. Checked 2026-12-04.

- **Egress control:** none for ordinary computers. Vault computers deny unknown hosts and allow only approved vault policy routes (host:port + methods + paths).
- **Granularity:** host + port + HTTP methods + paths (vault policies only)
- **Limit to one host:** ?
- **Set where:** create only (vault option on POST /v1/computers; existing computers can't opt in)
- **Egress field:** POST /v1/computers {name, mode:'full', templateID, timeout, metadata, vault:{policies:['<policy id>']}}
- **Enforced:** Host-enforced ('Host-enforced credential vault ... The host injects the provider credential. Unknown hosts are denied'). Each computer is a VM with its own kernel.
- **Plan:** Needs an operator-enabled deployment/host ('Requires an enabled operator deployment')
- **Native injection:** yes
- **Mechanism:** Vault v1. Approved policies map a host/port/header to a provider credential. Code in the computer uses the published placeholder in the configured header and the host swaps in the real credential. Policies and credentials are approved by a human at vault.workpaper.co; agents can only request access (POST /v1/vault/requests/{computer}).
- **Injection field:** create vault:{policies:[ids]}; GET /v1/vault/policies (routes + placeholders); POST /v1/vault/requests/{computerID} {name, scope:{host, port, auth:'bearer'|'X-Api-Key'|'Api-Key', methods, paths}, credential?}
- **Matches on:** host + port + methods + paths; auth types bearer / X-Api-Key / Api-Key header
- **Status:** v1, operator opt-in. Doesn't support resume, snapshot, fork or streaming responses.
- **CA and env:** No env on create. The adapter PUTs an env file via /v1/computers/{id}/files and commands source it. A CA file can be written the same way and update-ca-certificates run via exec (root not verified).
- **Adapter today:** POST /v1/computers {name, mode:'full', templateID, timeout:3600, metadata}, then PUT env file. No vault option.
- **Adapter change:** Only if the user has pre-approved vault policies: let the router pass vault:{policies:[...]} from a provider option and set the placeholder as the env key. The real key (or op:// ref) can't be sent through the API, so automatic per-create brokering isn't possible. Without vault, treat as C (warn).
- **Caveats:** Vault policies need human approval at vault.workpaper.co and an operator-enabled host, and the public SDK has no API for uploading a credential. For the router's 'pass the key at create time' flow this behaves like C. Vault v1 breaks pause/resume (which the adapter uses), snapshots and streaming responses. Docs host (docs.workpaper.co) unreachable; claims come from npm workpaper 0.4.0 README and types.
- **Sources:** <https://www.npmjs.com/package/workpaper>, <https://docs.workpaper.co/llms-full.txt>

### zode

**A**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found (no network/egress field in API models)
- **Limit to one host:** no
- **Set where:** n/a
- **Enforced:** n/a
- **Native injection:** yes
- **Mechanism:** Environment secrets: 'Sandboxes never see the value: the egress vault swaps it in on requests to allowedHosts only.' Secrets live in an Environment that the sandbox is created against.
- **Injection field:** POST /v1/environments {name}; PUT /v1/environments/{id}/secrets/{NAME} {value, allowed_hosts: ["api.openai.com"]}; POST /v1/sandboxes?environment=<id or name>
- **Matches on:** host allowlist per secret; header/path matching and placeholder format not documented in SDK
- **Status:** GA in SDK 0.3.0 (no beta marker)
- **CA and env:** Create has no env field (adapter writes an env file via exec); no file API (exec fallback). Environment variables are an alternative env channel. CA install possible via exec if root.
- **Adapter today:** POST /v1/sandboxes {name, vcpus, ram_mb, region, image}; env written via exec to a file; no environment or network.
- **Adapter change:** Create a per-sandbox (or per-key) environment, PUT the secret with allowed_hosts, then add query `environment=<id>` on POST /v1/sandboxes; delete the environment after kill.
- **Caveats:** No egress controls, so if the vault is not used there is no B fallback (C). Placeholder variable name/format and whether the vault MITMs TLS transparently are not documented in the SDK; verify against docs.zode.dev. Secrets are read 'at the start of every session'. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@zodedev/sdk/v/0.3.0>, <https://pypi.org/project/zode/0.2.0/>, <https://docs.zode.dev/pricing.md>

## Category B: egress can be locked to the broker

### agent37

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist or deny-all (default open)
- **Granularity:** IPv4 addresses and CIDR ranges (up to 100 entries, normalised to /32 or network address) apply to all ports. Domain names are also accepted per Agent37 blog posts, but apply only to HTTPS on port 443.
- **Limit to one host:** yes
- **Set where:** instance create body, or later with PATCH /v1/instances/{id}. The policy survives stop/start/sleep/resize/backup/restore, and forks inherit it.
- **Egress field:** POST /v1/instances { network: 'deny-all' | { allow: ['203.0.113.7/32', 'proxy.example'] } }
- **Enforced:** provider-side, applied to gVisor and VM instances. Inbound, exec and SSH keep working. Exact layer not documented; gVisor's netstack and host rules are outside the workload.
- **DNS:** true
- **Plan:** none stated
- **Native injection:** no
- **Mechanism:** none found. Template build --secret is Docker build-time secrets only.
- **Status:** n/a
- **CA and env:** Yes. env at create (the adapter passes spec.env). CA via exec and update-ca-certificates (root not verified; gVisor templates).
- **Adapter today:** /home/user/sandboxrouting/src/providers/agent37.ts POSTs https://api.agent37.com/v1/instances with {template, resources:{cpu, memory}, env, region, auto_sleep:false}. No network field.
- **Adapter change:** Add network: { allow: ['<routerProxyIP>/32'] }. Use an IP/CIDR entry when the proxy is not on 443. A domain entry works only for 443. Also set HTTPS_PROXY env and install the CA via exec.
- **Caveats:** 'deny-all' also blocks DNS. With an IP-only allowlist, DNS may also be blocked, so give the proxy as an IP. Under a domain allowlist the managed api.agent37.com must be included for managed-model workers. www.agent37.com docs were unreachable from this session; fields come from search snippets of instance-network.md and blog posts, not a fetched OpenAPI.
- **Sources:** <https://www.agent37.com/docs/agents-api/instance-network>, <https://www.agent37.com/docs/agents-api/instances/create>, <https://www.agent37.com/blog/opencode-sandbox>, <https://www.agent37.com/blog/codex-sandbox>, <https://www.agent37.com/docs/llms-full.txt>

### agentbay

**B**, confidence low. Checked 2026-12-04.

- **Egress control:** Console only. The AgentBay security white paper describes an admin 'security group' policy (direction, allow/deny, priority, protocol, port, IP/CIDR) and a domain access policy for sandbox outbound traffic. Image settings have an 'IP whitelist' mode that redirects listed domains to a custom IP:port. Nothing in the session-create API.
- **Granularity:** Security group: IP/CIDR + protocol + port. Domain access policy: domain (details unverified).
- **Limit to one host:** yes
- **Set where:** Account/workspace level in the Wuying/AgentBay console (and per image for the IP-whitelist redirect). It can't be set per session: CreateMcpSession has no egress field. Its NetworkId only binds the session to a 'beta network' that sends its egress out through a machine you bind with Alibaba's rick-cli.
- **Egress field:** None per session. (CreateMcpSession has NetworkId for the beta network redirection, McpPolicyId for MCP tool policy, and VpcResource.)
- **Enforced:** Security groups are enforced by Alibaba's cloud network outside the session (per the white paper). Sessions get no public IP and no open ports by default.
- **DNS:** Unknown.
- **Plan:** Unknown. Needs the console administrator.
- **Native injection:** no
- **Mechanism:** None found.
- **Status:** n/a
- **CA and env:** CreateMcpSession takes no env, so the adapter inlines env into each shell call (nothing persists). Proxy vars would have to go in that inline prefix or in a profile written by a first command. CA: write it with a shell call and run update-ca-certificates if the image's shell user is root (unknown for code_latest), or use a custom image.
- **Adapter today:** CreateMcpSession {ImageId, Labels, Timeout, MaxRuntime, LoginRegionId}, form-encoded with the akm- key in the body. Commands run through the `shell` MCP tool with env inlined. No network options.
- **Adapter change:** No per-session field to add. To offer B: document a one-time console security-group rule (deny all outbound, allow proxy-ip:443), then add HTTPS_PROXY and the CA through a first shell call. The router can't verify the rule over the API, so it should keep warning unless the user declares it. NetworkId redirection (beta) could send all egress through a router-controlled host, but it needs Alibaba's rick-cli running there. Untested.
- **Caveats:** help.aliyun.com and alibabacloud.com were unreachable for direct fetch. The console features come from search excerpts of the AgentBay security white paper and the image-settings page. SDK checked: agentbay-ai/wuying-agentbay-sdk main (2026-11-03). Don't confuse it with Alibaba's separate ACS Agent Sandbox, which has FQDN egress policies.
- **Sources:** <https://help.aliyun.com/zh/agentbay/agentbay-security-white-paper>, <https://help.aliyun.com/zh/agentbay/image-settings>, <https://github.com/agentbay-ai/wuying-agentbay-sdk/blob/main/typescript/src/api/models/CreateMcpSessionRequest.ts>, <https://github.com/agentbay-ai/wuying-agentbay-sdk/blob/main/docs/guides/common-features/advanced/network.md>

### beam

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** blockNetwork on/off, or allowList (everything else blocked)
- **Granularity:** Sandbox docs: CIDR ranges (max 10 per sandbox; pod docs/blog say 64, bare IPv4/IPv6 allowed); Python SDK ref also lists hostnames/wildcard domains (hostname rules apply to TLS and HTTP only; other TCP needs IP/CIDR). Proxied private destinations stay blocked even if listed.
- **Limit to one host:** yes
- **Set where:** create (Sandbox config) and runtime (POST /api/v1/gateway/pods/{containerId}/network/update via sandbox.updateNetworkPermissions)
- **Egress field:** new Sandbox({ ..., allowList:['<proxyIP>/32'] }) (blockNetwork must be false/omitted)
- **Enforced:** beta9 worker host networking outside the container (inferred; not documented in detail). Container processes run as root by default.
- **Plan:** paid ($20/mo entry plan)
- **Native injection:** no
- **Mechanism:** Platform secrets (`secrets:[{name}]`) are injected as ENV VARS into the container
- **Injection field:** secrets: SecretVar[]
- **Matches on:** n/a
- **Status:** GA
- **CA and env:** Create takes env ['K=V']; image build steps or exec can write a CA and run update-ca-certificates (root container).
- **Adapter today:** @beamcloud/beam-js Sandbox({name,cpu,memory,image,env,keepWarmSeconds,gpu}).create(); no network option.
- **Adapter change:** Add allowList:['<proxyIP>/32'] to the Sandbox config (CIDR is the documented-safe form); router proxy must have a public IP.
- **Caveats:** Doc pages disagree on the entry cap (10 vs 64) and on hostname support; use CIDR. docs.beam.cloud unreachable directly; JS SDK 1.1.6 comment says allowList is CIDR ranges.
- **Sources:** <https://docs.beam.cloud/v2/sandbox/networking>, <https://docs.beam.cloud/v2/pod/networking>, <https://docs.beam.cloud/v2/reference/py-sdk>, <https://www.beam.cloud/blog/sandbox-ai-generated-code>, <https://www.npmjs.com/package/@beamcloud/beam-js>

### cloudrun

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** Sandbox level: all-or-nothing (`sandbox run --allow-egress`; default is no network at all). Instance level (optional): Direct VPC egress with egress=ALL_TRAFFIC sends the instance's traffic into your VPC, where VPC firewall rules (allow/deny, priority) apply.
- **Granularity:** --allow-egress: none (on/off). VPC firewall rules: IP/CIDR + protocol/port, targeted by network tag on the instance; FQDN only through Cloud NGFW firewall-policy FQDN objects (not checked here). Direct VPC egress does not support Cloud NGFW Enterprise inspection (URL filtering/TLS).
- **Limit to one host:** yes
- **Set where:** --allow-egress: per sandbox, decided by the router's execd (SBR_ALLOW_EGRESS on the instance). vpcAccess: per instance in the create body. Firewall rules, the subnet and (if the proxy is public) Cloud NAT: once per project/VPC.
- **Egress field:** Today: containers[0].env SBR_ALLOW_EGRESS ('0' drops --allow-egress). VPC route: Instance.vpcAccess = {networkInterfaces:[{network, subnetwork, tags:['sbr-sandbox']}], egress:'ALL_TRAFFIC'} on POST /v2/projects/{p}/locations/{r}/instances (in the v2 discovery doc, rev 20261108).
- **Enforced:** Outside the sandbox. With egress off, gVisor gives the sandbox no route and no DNS. The VPC firewall is enforced by Google's network, outside the instance. Code in the sandbox runs as root on gVisor, which grants nothing outside it.
- **DNS:** Egress off: no DNS at all (tested by a third party). With --allow-egress: DNS works. On the VPC route, VPC firewall rules don't filter the metadata/Cloud DNS resolver, so blocking DNS exfiltration needs Cloud DNS response policies (not verified).
- **Plan:** Cloud Run instances and sandboxes are Preview; instances are offered only in some regions (not us-central1, us-east1 or europe-west1). The VPC route needs a subnet for Direct VPC egress, plus Cloud NAT if the proxy has a public IP.
- **Native injection:** no
- **Mechanism:** None. Cloud Run secrets (Secret Manager mounted as env or volume) reach the container, and the sandbox inherits neither its env nor its metadata credentials. The router's own execd runs in the container outside the sandbox, so it could hold the key and inject it itself (a router-built broker, not a provider feature).
- **Status:** n/a
- **CA and env:** Env: execd passes SBR_ENV to `sandbox run -e`, so HTTPS_PROXY/HTTP_PROXY/NO_PROXY/NODE_USE_ENV_PROXY can be added there. CA: the sandbox sees the template image's filesystem read-only, as a snapshot taken at start, with a writable overlay (--write). So bake the proxy's public CA cert into templates/cloud-run-sandbox (update-ca-certificates in the Dockerfile), or write it as root through the overlay at start. The router controls the image, so this restricts nothing. Third-party tests found that public IPv6 fails even with egress on, and that the sandbox can read every file the container wrote to disk before the sandbox started.
- **Adapter today:** POST run.googleapis.com/v2/projects/{p}/locations/{r}/instances creates one instance with a sandboxLauncher container, from the execd image in templates/cloud-run-sandbox. The request env goes in SBR_ENV (base64 JSON), which execd passes to `sandbox run -e`. Egress is ON by default (`--allow-egress`); options.allowEgress=false turns it off. No vpcAccess.
- **Adapter change:** Option 1 (no cloud setup, strongest): keep sandbox egress OFF (SBR_ALLOW_EGRESS=0) and extend execd with a stdin/stdout bridge, as cloud-run-sandbox-experiments built. A listener inside the sandbox forwards only to the router's proxy, through execd outside it. execd could even add the Authorization header itself. This changes templates/cloud-run-sandbox/execd.mjs. Option 2: keep --allow-egress, add vpcAccess {networkInterfaces:[{network, subnetwork, tags:['sbr-sandbox']}], egress:'ALL_TRAFFIC'} to cloudRunInstanceBody(), and have one-time firewall rules (deny 0.0.0.0/0 egress for tag sbr-sandbox, allow proxy-ip/32 tcp:443 at a higher priority). Whether sandbox traffic follows the instance's vpcAccess is unverified.
- **Caveats:** docs.cloud.google.com was unreachable from this session (direct fetch blocked). Claims about the sandbox CLI and VPC come from search-result excerpts of those pages and from a third-party experiment (pmgledhill102/cloud-run-sandbox-experiments, re-verified 2026-11-09), so they are unverified against the live docs. Instance vpcAccess is in the API schema, but its interaction with sandboxLauncher sandboxes is untested. Firewall rules must target the subnet range or network tag, because Cloud Run IPs are ephemeral. The firewall is per project, not per sandbox. The sandbox CLI logs command lines and -e values, so never pass the real key as env.
- **Sources:** <https://run.googleapis.com/$discovery/rest?version=v2>, <https://docs.cloud.google.com/run/docs/reference/sandbox-cli>, <https://docs.cloud.google.com/run/docs/code-execution>, <https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc>, <https://docs.cloud.google.com/run/docs/securing/security>, <https://github.com/pmgledhill102/cloud-run-sandbox-experiments>, <https://github.com/pmgledhill102/cloud-run-sandbox-experiments/blob/main/article.md>

### createos

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (empty / null / ['*'] = allow all, no denylist)
- **Granularity:** host, *.wildcard host, IP, with an optional :port per rule (e.g. 'pypi.org:443'). A bare host allows all ports.
- **Limit to one host:** yes
- **Set where:** create body, and at runtime with PUT /v1/sandboxes/{id}/egress (replace; hostname changes may take time to propagate). Also on fork.
- **Egress field:** POST /v1/sandboxes { egress: ['proxy.example:443'] }
- **Enforced:** Per CreateOS's reply on Product Hunt: host-side iptables per-VM chain (IP/CIDR/port) plus a transparent proxy reading SNI/Host for domain rules on 80/443. An earlier claim said eBPF. Either way it is outside the Firecracker guest (not verified in official docs).
- **Plan:** none stated. Egress bytes are metered against a bandwidth quota.
- **Native injection:** no
- **Mechanism:** none. 'envs' are stored server-side but injected into every exec, so the sandbox can read them.
- **Status:** n/a
- **CA and env:** Yes. envs at create are applied to every exec (the adapter passes spec.env). Write the CA with PUT /sandboxes/{id}/files and run update-ca-certificates via /exec (Firecracker VM, root assumed).
- **Adapter today:** /home/user/sandboxrouting/src/providers/createos.ts POSTs https://api.sb.createos.sh/v1/sandboxes with {shape, rootfs, envs}, polls until running, and execs via /sandboxes/{id}/exec. No egress.
- **Adapter change:** Add egress: ['<routerProxyHost>:<port>'] to the create body, plus envs HTTPS_PROXY/HTTP_PROXY/NO_PROXY. Then upload the CA and run update-ca-certificates before handing over the sandbox.
- **Caveats:** Hostname rules rely on SNI/Host inspection on 80/443, so an IP-literal proxy or a proxy on another port should be given as ip:port. Propagation delay on updates. Whether DNS is restricted is unknown. Docs host (nodeops.network/createos) was not fetched; details come from @nodeops-createos/sandbox 0.8.5 types/README and search snippets.
- **Sources:** <https://nodeops.network/createos/docs/Sandbox/REST-API/Egress>, <https://www.npmjs.com/package/@nodeops-createos/sandbox>, <https://www.producthunt.com/posts/1198012>, <https://createos.sh/docs/Sandbox/Limits/>

### docker

**B**, confidence high. Checked 2026-12-04.

- **Egress control:** none by the provider itself; the router owns the Docker host, so it can build an allowlist of one peer with Docker networking
- **Granularity:** network-level: which containers share a Docker network; the proxy container is the only peer on the sandbox's network
- **Limit to one host:** yes
- **Set where:** router-built at create: `docker network create --internal sbr-<id>`, then `docker run --network sbr-<id>` (both CLI flags)
- **Egress field:** docker run --network <internal-net> --cap-drop NET_ADMIN --cap-drop NET_RAW (plus `docker network create --internal`)
- **Enforced:** outside the container: the host kernel's bridge and iptables. An --internal network gets no NAT or default route out. NET_ADMIN is not in Docker's default capability set, so container root cannot change routes. Drop NET_RAW as well.
- **DNS:** partly. The internal network has no route out, so UDP/53 to outside resolvers is dropped. Whether Docker's embedded resolver (127.0.0.11) forwards external names on an internal network varies by version (unverified). Mitigation: pass `--dns 0.0.0.0` or leave it alone, because the proxy resolves names for HTTPS_PROXY clients.
- **Plan:** none (local)
- **Native injection:** no
- **Mechanism:** none in Docker Engine. Docker Sandboxes (`sbx`, a different product) has a host-side credential proxy, but the docker adapter doesn't use it.
- **Status:** n/a
- **CA and env:** Yes. `-e` sets env at create (HTTPS_PROXY, HTTP_PROXY, NO_PROXY, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, REQUESTS_CA_BUNDLE). The CA can be bind-mounted read-only at create (`-v ca.pem:/usr/local/share/ca-certificates/sbr.crt:ro`) or written with writeFile. Containers run as root by default, so `update-ca-certificates` works on Debian-based images.
- **Adapter today:** src/providers/docker.ts runs `docker run -d --rm --init` with --cpus/--memory, optional --runtime (runsc), -P/-p for ports, and `-e K=V` for every spec.env entry. It sets no --network (default bridge, full egress) and no cap drops.
- **Adapter change:** When a secret-protected run is asked for: (1) `docker network create --internal --label sandboxrouting=1 sbr-<id>`; (2) start the proxy container (or reuse a shared one) on the default bridge and `docker network connect sbr-<id> <proxy>` with alias `sbr-proxy`; (3) start the sandbox with `--network sbr-<id> --cap-drop NET_ADMIN --cap-drop NET_RAW --security-opt no-new-privileges`, -e HTTPS_PROXY=http://sbr-proxy:3128 (and HTTP_PROXY, NO_PROXY=localhost,127.0.0.1), and the CA mounted plus its env vars; (4) remove the network on kill. Use one internal network per sandbox so sandboxes can't reach each other. Run the proxy as a container, not a host process, because whether the host gateway is reachable from an --internal network varies by version. Optional: `--runtime runsc` (gVisor).
- **Caveats:** Container isolation is weaker than a microVM, so a kernel escape bypasses everything (gVisor helps). Never pass --privileged, --network host or --cap-add NET_ADMIN. Podman and Colima support --internal. Docker Desktop and OrbStack behave the same for bridge networks, but check each. Since the router holds the key and enforces the boundary itself, this is as strong as category A in practice.
- **Sources:** <https://docs.docker.com/reference/cli/docker/network/create/>, <https://forums.docker.com/t/internal-network-between-containers-without-external-network-access/41751>, <https://docs.docker.com/engine/containers/run/#runtime-privilege-and-linux-capabilities>, <https://docs.docker.com/ai/sandboxes/security/credentials/>

### dory

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (mode open | allowlist | none)
- **Granularity:** `allow: string[]`; entry format (hostname vs CIDR, wildcards, ports) not stated in the SDK's OpenAPI types; unverified. Always blocked regardless of mode: SMTP ports 25/465/587/2525, private/internal ranges, the operator's ranges, mining pools and all IPv6.
- **Limit to one host:** yes
- **Set where:** create body field `network` and runtime PUT /computers/{id}/network (applied within 15 s, replaces mode+allow atomically)
- **Egress field:** POST /v1/computers body `network: {mode: "allowlist", allow: ["<proxy host>"]}`; PUT /v1/computers/{id}/network same shape
- **Enforced:** Outside the guest: provider network/host level (policy is control-plane state, applies within 15 s, setup scripts run 'under the computer's network policy'; egress bytes metered at CE's public addresses). Guest has root (exec `user: "dev" | "root"`). Exact layer not documented.
- **Plan:** None stated (prepaid credit required for any use)
- **Native injection:** no
- **Mechanism:** none. Create `env` is documented as 'guest-readable configuration, not a vault'.
- **CA and env:** Yes: create takes `env` (<=64 entries, 32 KB, persists across stop/start); a `setup` first-boot script (runs as dev) plus exec as `user: "root"` can install a CA into /usr/local/share/ca-certificates and run update-ca-certificates.
- **Adapter today:** POST {DORY_API_URL}/computers?wait=..&wait_for=ready with {size, name, image, desktop:false, timeout_seconds, on_timeout:"stop", env: spec.env, metadata}; no network field.
- **Adapter change:** Add `network: {mode: "allowlist", allow: [proxyHost]}` to the create body (or PUT /computers/{id}/network before first exec); put HTTPS_PROXY/HTTP_PROXY/NO_PROXY and the CA path in `env`; install the CA via exec as root. Verify whether `allow` takes hostnames or only IP/CIDR and whether DNS stays reachable in allowlist mode.
- **Caveats:** Allow-entry syntax and DNS behaviour unverified (docs host dory.run unreachable). IPv6 always blocked (good). Web search hits for 'Dory' (augani.github.io/dory) are a different product. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/dory-run>, <https://dory.run/api/openapi.yaml>, <https://dory.run/docs/pricing/>

### gke-agent-sandbox

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** Allowlist: a Kubernetes NetworkPolicy the controller makes per SandboxTemplate. The 'Managed' secure default allows the public internet (0.0.0.0/0, ::/0) minus RFC1918 and 169.254.0.0/16. Custom egress rules replace the default, and an empty egress list denies all.
- **Granularity:** Standard NetworkPolicyEgressRule: ipBlock CIDR, pod/namespace selectors, protocol and port. FQDN only through GKE FQDNNetworkPolicy (Dataplane V2, GKE >= 1.26.4) or Cilium FQDN policies. No L7 rules.
- **Limit to one host:** yes
- **Set where:** Per SandboxTemplate (one shared NetworkPolicy named <template>-network-policy), set by whoever owns the cluster, normally once. A SandboxClaim can't carry network rules. The router could create its own extra NetworkPolicy per claim, selecting the pod label agents.x-k8s.io/claim-uid. NetworkPolicies are additive, though, so a per-claim policy can only widen what the template allows, and it needs RBAC on networking.k8s.io/networkpolicies.
- **Egress field:** SandboxTemplate.spec.networkPolicy.egress = [{to:[{ipBlock:{cidr:'<proxy-ip>/32'}}], ports:[{protocol:'TCP', port:443}]}], with spec.networkPolicyManagement 'Managed' (extensions.agents.x-k8s.io/v1beta1). SandboxClaim has no network field.
- **Enforced:** Outside the sandbox: the CNI on the node (GKE Dataplane V2/Calico/Cilium) enforces it on the pod's interface. Root in the pod (and gVisor on GKE Sandbox nodes) can't change node-level policy. It needs NetworkPolicy enforcement enabled on the cluster.
- **DNS:** Not by default: the secure default points pod DNS at public resolvers (Google/Cloudflare) and allows it. With custom egress rules that leave out port 53, DNS is blocked, and the proxy (reached by IP) does the resolving. The repo's claude-code-sandbox example recommends exactly this.
- **Plan:** Your own cluster with agent-sandbox extensions and NetworkPolicy enforcement. FQDN rules need GKE Dataplane V2 (--enable-fqdn-network-policy).
- **Native injection:** no
- **Mechanism:** None. The examples inject keys from a Kubernetes Secret as env, which puts the secret in the sandbox. The repo instead recommends an in-cluster model proxy that holds the key, with the sandbox's NetworkPolicy allowing only that proxy's ClusterIP.
- **Status:** n/a
- **CA and env:** Env: the adapter writes an env file over sandboxd exec, because claim spec.env needs the template's envVarsInjectionPolicy and forces a cold start; HTTPS_PROXY etc. can go in that file. CA: write it over sandboxd exec (update-ca-certificates if the template runs as root), bake it into the warm-pool image, or mount a ConfigMap in the template. The run-as user depends on the template.
- **Adapter today:** POST {k8s}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{ns}/sandboxclaims {warmPoolRef, lifecycle.shutdownTime}, then waits for Ready and writes spec.env to ENV_FILE with ExecuteWithLimits through the sandbox-router. No network options.
- **Adapter change:** Nothing changes in the claim. Document a one-time SandboxTemplate.spec.networkPolicy that allows egress only to the router proxy's IP and port (plus nothing on 53). Optionally the router checks for it by reading <template>-network-policy before trusting the template. Then add HTTPS_PROXY/HTTP_PROXY and the CA (file + update-ca-certificates, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE) in the env-file step. The proxy can run in-cluster, reached by ClusterIP.
- **Caveats:** Egress is per template, not per sandbox, so a protected and an unprotected sandbox need different warm pools or templates. Supplying spec.networkPolicy replaces all secure defaults, including the ingress rule for the sandbox-router (TCP 8080/9090), which has to be kept. FQDN policies can't target ClusterIP Services. Verified from kubernetes-sigs/agent-sandbox main at commit 8e2f984 (2026-12-03).
- **Sources:** <https://github.com/kubernetes-sigs/agent-sandbox/blob/main/extensions/api/v1beta1/sandboxtemplate_types.go>, <https://github.com/kubernetes-sigs/agent-sandbox/blob/main/examples/policy/network-policy-management/README.md>, <https://github.com/kubernetes-sigs/agent-sandbox/blob/main/examples/claude-code-sandbox/README.md>, <https://github.com/kubernetes-sigs/agent-sandbox/blob/main/examples/demo-cilium-egress/README.md>, <https://docs.cloud.google.com/kubernetes-engine/docs/how-to/fqdn-network-policies>

### gmi

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (default open; opt-in deny-all-except-allowlist)
- **Granularity:** hostname (exact or '*.' wildcard) via allowed_hostnames; IPv4 CIDR via allowed_cidrs (single address as /32). No port field.
- **Limit to one host:** yes
- **Set where:** create-sandbox call (egress_control must be set at create; cannot be enabled later); allowlist replaceable at runtime via POST /sandboxes/{id}/actions {action:'update_egress_policy'} while running
- **Egress field:** POST https://console.gmicloud.ai/api/v2/sandboxes body: "egress_control": true, "egress": {"allowed_hostnames": ["proxy.example.com"], "allowed_cidrs": []}. Empty/omitted egress with egress_control=true = no outbound at all.
- **Enforced:** not documented (platform-side per SDK: update result 'applied' is 'immediate' or 'eventual', and sandbox.egress shows configured policy 'not proof it is enforced'). Commands can run as root (exec takes user='root'), so an in-sandbox iptables layer would be bypassable; assume outside but unverified.
- **Plan:** none found (early-access product)
- **Native injection:** no
- **Mechanism:** none found; env_vars only (plain env in sandbox)
- **Status:** n/a
- **CA and env:** Yes: env_vars at create (adapter already passes spec.env); CA file can be written via data-plane POST /files and update-ca-certificates run via /executions with user 'root'.
- **Adapter today:** src/providers/gmi.ts: raw REST POST {base}/sandboxes with {template_id, timeout, env_vars, metadata, product?, idc_name?} + Idempotency-Key; no network option.
- **Adapter change:** Add to create body: egress_control: true, egress: { allowed_hostnames: [<proxy host>], allowed_cidrs: [] } (or allowed_cidrs ['<ip>/32'] if the proxy is addressed by IP). Optionally verify with GET /sandboxes/{id} after create.
- **Caveats:** Official docs host (docs.gmicloud.ai, incl. the OpenAPI spec the adapter was written from) was unreachable from this session; findings come from the official GMI Sandbox SDK (PyPI gmi-sandbox-sdk 1.3.0 README + client.py). Enforcement layer, DNS/UDP handling and whether hostname rules are SNI/DNS-based are undocumented. The older gmi-agentbox-sdk 0.1.0b8 has no egress fields.
- **Sources:** <https://pypi.org/project/gmi-sandbox-sdk/1.3.0/>, <https://pypi.org/project/gmi-agentbox-sdk/>, <https://docs.gmicloud.ai/agentbox-api/sandbox/overview.md>, <https://docs.gmicloud.ai/api-spec/sandbox_api.yaml>

### hyperbrowser

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + denylist (E2B-style)
- **Granularity:** allowOut: IPv4 address, IPv4 CIDR, exact domain or wildcard domain; denyOut: IPv4/CIDR only (no domains). Allow wins over deny. No port field found.
- **Limit to one host:** yes
- **Set where:** create-sandbox body and runtime update (PUT /sandbox/{id}/network, partial patch, no restart)
- **Egress field:** POST /sandbox body: allowInternetAccess:false, allowOut:["<proxy host or IP>"], denyOut:[] (a domain in allowOut is rejected unless allowInternetAccess=false or 0.0.0.0/0 is in denyOut)
- **Enforced:** Provider-side for Firecracker microVMs (policy is a control-plane object applied per sandbox and editable live from the API); exact layer (host netfilter vs proxy) not documented. Root inside sandbox not verified.
- **Plan:** none documented; gvisor-cpu runtimeClass and macOS/GPU are separate
- **Native injection:** no
- **Mechanism:** Sandbox `secrets`, `vault` and `onePassword` (op:// fields read with an op_token secret) deliver values as ENV VARS to the image's startup command; sandbox is flagged containsSecrets. Browser-session `credentials` fill is for cloud browsers, not sandboxes. No header injection at egress.
- **Injection field:** secrets / vault / onePassword on create (needs secrets.use scope; not with gvisor-cpu)
- **Matches on:** n/a
- **Status:** GA (SDK 1.6.0)
- **CA and env:** Create takes no generic env (adapter writes an env file via the runtime file API and sources it per command). CA: write PEM via /files/write and run update-ca-certificates through /exec (likely root in Firecracker image; unverified). Also set NODE_EXTRA_CA_CERTS/SSL_CERT_FILE/REQUESTS_CA_BUNDLE in the env file.
- **Adapter today:** POST {api}/sandbox with imageName, vcpus, memMiB, timeoutMinutes, region; polls until active; env written to ENV_FILE afterwards. No network fields.
- **Adapter change:** Add to create body: allowInternetAccess:false, allowOut:[proxyHostOrIp] (denyOut:[]). Optionally PUT /sandbox/{id}/network to tighten after setup. Write CA + HTTPS_PROXY/HTTP_PROXY/NO_PROXY into ENV_FILE.
- **Caveats:** Docs host hyperbrowser.ai was unreachable from this session (DNS blocked); facts come from the npm SDK @hyperbrowser/sdk 1.6.0 types (SandboxNetworkPolicy, updateNetwork -> PUT /sandbox/{id}/network) and search snippets of the docs. Whether domain rules are SNI- or DNS-based, and whether DNS/UDP are restricted, is unverified. Hyperbrowser's 1Password integration is tempting but injects the plaintext into the sandbox env.
- **Sources:** <https://www.hyperbrowser.ai/docs/sandboxes/networking>, <https://www.hyperbrowser.ai/docs/api-reference/update-sandbox-network-policy>, <https://www.hyperbrowser.ai/docs/api-reference/create-new-sandbox>, <https://www.hyperbrowser.ai/docs/sandboxes/create>, <https://www.npmjs.com/package/@hyperbrowser/sdk>

### keln

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off + allowlist + denylist
- **Granularity:** domains, IPv4 addresses or IPv4 CIDRs; deny wins over allow; no port field
- **Limit to one host:** yes
- **Set where:** create field `network` and runtime update (sandbox.update replaces the policy whole)
- **Egress field:** POST /v1/sandboxes body `network: {internet: false, allow: ["proxy.example.com"], deny?: []}`
- **Enforced:** Provider side (microVM per sandbox); exact layer not documented
- **DNS:** true
- **Plan:** None stated
- **Native injection:** no
- **Mechanism:** none found in @keln.ai/sdk 0.1.0
- **CA and env:** Yes: `env` at create; commands take a `user` option and files can be written, so the CA can be installed (root availability unstated).
- **Adapter today:** POST https://sandbox.keln.ai/v1/sandboxes {template|image, cpu, memory_mb, timeout_s, env: spec.env, metadata}; no network field.
- **Adapter change:** Add `network: {internet: false, allow: [proxyHost]}` to the create body; add HTTPS_PROXY/HTTP_PROXY/NO_PROXY and the CA path to env; install the CA after start.
- **Caveats:** `internet: false` blocks DNS too ('DNS included'), so the proxy host must resolve another way: allow by IP, or rely on the proxy doing DNS (CONNECT by hostname works because the proxy resolves). Whether domain allow entries work without DNS is unclear. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/@keln.ai/sdk>, <https://docs.keln.ai/sandboxes/>, <https://docs.keln.ai/api/sandboxes/>

### koyeb

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** Deny-all with an optional allowlist (or block all).
- **Granularity:** IP/CIDR only (bare IPs become /32 or /128). No hostnames or ports.
- **Limit to one host:** yes
- **Set where:** Per sandbox, in the service definition at create. Can be changed later by updating the service (update_network_policy), which redeploys it.
- **Egress field:** POST /v1/services definition.network_policy = {egress:{mode:'EGRESS_POLICY_MODE_DENY_ALL', allow_list:[{cidr:'203.0.113.10/32'}]}} (block-all: same mode without allow_list) (@koyeb/sandbox-sdk 1.2.0 lib/cidr.js buildNetworkPolicy)
- **Enforced:** Platform side, outside the container (assumed, since the policy is part of the service definition; the enforcement layer isn't documented). SANDBOX services can also be `privileged`.
- **DNS:** Unknown. If DNS still resolves under deny-all, DNS exfiltration remains possible (untested).
- **Plan:** Sandboxes are public preview, on the paid Starter plan (card).
- **Native injection:** no
- **Mechanism:** None. Koyeb Secrets are interpolated into env ({{ secret.name }}), i.e. delivered into the sandbox.
- **Status:** n/a
- **CA and env:** Env: definition.env on create (HTTPS_PROXY etc.). CA: definition.config_files can drop a file at create (e.g. /usr/local/share/ca-certificates/sbr.crt), then a first exec runs update-ca-certificates. The default koyeb/sandbox image's user is unverified.
- **Adapter today:** POST /v1/apps, then POST /v1/services {app_id, definition:{name, type:'SANDBOX', docker.image (koyeb/sandbox), instance_types, regions, ports 3030/3031, routes, env:[SANDBOX_SECRET, ...spec.env], mesh, scalings}, life_cycle.delete_after_create}. No network_policy.
- **Adapter change:** Add definition.network_policy = {egress:{mode:'EGRESS_POLICY_MODE_DENY_ALL', allow_list:[{cidr:'<proxy static IP>/32'}]}}, HTTPS_PROXY env, and the CA through config_files + a first exec. The router's proxy needs a static IP. Check that the executor (ingress through Koyeb's edge) still works under deny-all egress.
- **Caveats:** www.koyeb.com was unreachable for direct fetch. The field shape comes from the official SDK (1.2.0, 2026-11-24, which the adapter's 1.1.0 predates) and a koyeb-cli PR. IP-only, so a proxy behind a CDN or an autoscaled IP won't fit. DNS and enforcement layer unverified.
- **Sources:** <https://www.npmjs.com/package/@koyeb/sandbox-sdk>, <https://github.com/koyeb/koyeb-sandbox-sdk-js/blob/main/README.md>, <https://github.com/koyeb/koyeb-python-sdk/blob/main/docs/sandbox.md>, <https://github.com/koyeb/koyeb-cli/pull/353>

### lambda-microvm

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** The default is open public-internet egress. Attaching a customer-managed VPC egress network connector routes outbound traffic through your VPC, where security groups, NACLs and route tables apply (allowlist via security-group outbound rules).
- **Granularity:** Security group: IP/CIDR (or prefix list / SG reference) + protocol + port. FQDN filtering only with AWS Network Firewall / Route 53 Resolver DNS Firewall in the VPC.
- **Limit to one host:** yes
- **Set where:** The connector is an account/region resource, created once (it can be made programmatically with lambda-core CreateNetworkConnector). It is attached per MicroVM on RunMicrovm (`egressNetworkConnectors`), or per image at build time. The security group belongs to the connector, so per-sandbox rules would mean one connector per policy.
- **Egress field:** RunMicrovm body `egressNetworkConnectors: ['<connector ARN>']`. Connector: lambda-core CreateNetworkConnector {Name, Configuration:{VpcEgressConfiguration:{SubnetIds, SecurityGroupIds, NetworkProtocol:'IPv4'|'DualStack', AssociatedComputeResourceTypes:['MicroVm'], ElasticIpConfiguration?}}}
- **Enforced:** Outside the VM: VPC security groups and NACLs on the connector's ENIs, in AWS's network. Root in the Firecracker VM can't change them.
- **DNS:** Not verified for MicroVMs. In a VPC, queries to the Amazon-provided resolver aren't filtered by security groups, so stopping DNS exfiltration needs Route 53 Resolver DNS Firewall.
- **Plan:** No plan tier. Needs a VPC, subnets and a security group, a NAT gateway if the proxy is on the internet (a connector gives no internet access itself), and an operator role with EC2 permissions for the connector.
- **Native injection:** no
- **Mechanism:** None. runHookPayload is documented as a place for 'secret references', and the execution role can read Secrets Manager, but either way the secret is fetched into the VM.
- **Status:** n/a
- **CA and env:** Env: runHookPayload (max 16 KiB) goes to the image's /run hook, and execd applies it to every command, so HTTPS_PROXY etc. can be added there. CA: bake it into templates/aws-lambda-microvm (router-built image, node:22-bookworm-slim with ca-certificates; no USER line, so it runs as root), or write it over execd's PUT /files and run update-ca-certificates.
- **Adapter today:** RunMicrovm POST /2025-09-09/microvms {imageIdentifier, ingressNetworkConnectors: options.ingressConnectors, egressNetworkConnectors: options.egressConnectors, runHookPayload: JSON {env}, maximumDurationInSeconds, clientToken}. The egress connector is already passed through from options.egressConnectors.
- **Adapter change:** Small: when a sandbox asks for protection, require options.egressConnectors (or a new LAMBDA_MICROVM_EGRESS_CONNECTOR env), and refuse to call it protected without one. Add HTTPS_PROXY/HTTP_PROXY/NO_PROXY and CA env to the runHookPayload env, and the CA file to the image or a first write. Document the one-time setup: VPC, subnet, SG outbound allowing only proxy-ip/32:443 (or the proxy inside the VPC), and the connector.
- **Caveats:** docs.aws.amazon.com was unreachable for direct fetch. The default-open behaviour and the connector behaviour come from search excerpts of the MicroVM networking page and the CLI reference; field names come from @aws-sdk/client-lambda-microvms and client-lambda-core 3.1184.0. A blog reports that a connector with no NAT and no SG outbound rules leaves the VM no way out, which suggests the connector replaces the default internet path (not confirmed in official docs).
- **Sources:** <https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html>, <https://docs.aws.amazon.com/cli/latest/reference/lambda-core/create-network-connector.html>, <https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html>, <https://www.npmjs.com/package/@aws-sdk/client-lambda-microvms>, <https://www.npmjs.com/package/@aws-sdk/client-lambda-core>, <https://dev.to/sascha-ms/lambda-microvms-run-ai-code-safely-in-a-sandbox-3g8n>

### lizard

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off + allowlist (allowedHosts implies internetAccess:false)
- **Granularity:** hostname or *.domain on ports 80/443 only; IPv4 address or CIDR on every port; up to 50
- **Limit to one host:** yes
- **Set where:** create only (whole life, incl. resumes/forks); not with container volume or snapshot
- **Egress field:** POST /api/sandboxes body `internetAccess: false, allowedHosts: ["proxy.example.com" | "203.0.113.10/32"]`
- **Enforced:** not stated (Firecracker microVM); blocks outbound TCP, UDP, DNS, ping when off
- **DNS:** true
- **Plan:** not stated
- **Native injection:** no
- **Mechanism:** none for sandboxes (lizard.secrets are deploy-service env vars)
- **Status:** n/a
- **CA and env:** Yes: `envs` at create; files POST (base64) writes CA; exec can run update-ca-certificates (template build steps run as root).
- **Adapter today:** POST /api/sandboxes {template, projectId, size, timeoutMs, envs, metadata, region}; no network fields.
- **Adapter change:** Add `internetAccess: false, allowedHosts: [<proxy>]` to create; proxy on 443/80 if named by hostname, else list its IP/32 for any port; env HTTPS_PROXY in `envs`.
- **Caveats:** With a hostname entry, DNS to 8.8.8.8 is opened (possible DNS exfil channel); with only IPs DNS stays closed - prefer proxy IP/32. Not available with snapshot-based creates. Older servers may not support it (SDK deletes and throws). Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@lizard-build/sdk/v/1.0.28>, <https://lizard.build/docs/platform/limits/#sandbox-egress>

### maritime

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (egress: all | none | allowlist)
- **Granularity:** exact hostnames or *.domain wildcards; no IP/CIDR or port syntax documented for sandboxes
- **Limit to one host:** yes
- **Set where:** create field, and runtime update (PATCH via sandbox update)
- **Egress field:** POST /v1/sandboxes body `network: {egress: "allowlist", hosts: ["proxy.example.com"]}` (also `network` on update)
- **Enforced:** unknown (Firecracker microVM; layer not stated in SDK)
- **Plan:** not stated
- **Native injection:** no
- **Mechanism:** none; account `secrets` are encrypted-at-rest env vars delivered into the sandbox/agent
- **Injection field:** maritime.secrets.set({name,value}) / env
- **Status:** n/a
- **CA and env:** Yes: create takes `env`; data-plane file PUT can write the CA file; commands via data plane can run update-ca-certificates (root not confirmed).
- **Adapter today:** REST POST {api}/v1/sandboxes with name, from, vcpu, memoryMib, env, metadata, timeLimitSeconds, keepAwake; no network field.
- **Adapter change:** Add `network: {egress: "allowlist", hosts: [<proxy hostname>]}` to the create body; pass HTTPS_PROXY/HTTP_PROXY in `env`; write CA via files route and run update-ca-certificates.
- **Caveats:** Hostname-only allowlist: proxy must be reachable by DNS name; port handling, DNS/UDP and enforcement layer not documented in the SDK. The separate `agents` product has a richer InternetPolicy (domains, wildcards, IPv4/CIDR, deny) but that is not the sandbox API. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/maritime-sdk/v/0.13.0>, <https://pypi.org/project/maritime/0.13.0/>, <https://maritime.sh/pricing>

### nodus

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** Deny / AllowList / Open (+ curated presets)
- **Granularity:** DNS names or *.suffix only (max 128), no IP/CIDR; allowlist mode works only for HTTP/HTTPS clients honoring proxy env vars, ports 80/443 only, no direct external sockets
- **Limit to one host:** yes
- **Set where:** create manifest spec.network.egress
- **Egress field:** spec.network.egress: { policy:'AllowList', allow:['proxy.example.com'] }
- **Enforced:** Provider egress proxy + no direct sockets, outside the user-space-kernel container; only offerings with restrictedEgress=true enforce it. Images run as root unless they name a user.
- **DNS:** true
- **Plan:** prepaid credit; offering class must report supports.restrictedEgress
- **Native injection:** no
- **Mechanism:** Sandbox `secrets` mount as env vars and 0400 files under /run/secrets (store only). Nodus Agent BYOK (apiKeySecret) and nodus.llm loopback inference proxy are for Nodus-managed agents/inference, not arbitrary egress.
- **Injection field:** spec.secrets / env valueFrom.secretKeyRef
- **Matches on:** n/a
- **Status:** GA
- **CA and env:** Create takes env list; files/exec available; root by default so update-ca-certificates works.
- **Adapter today:** POST .../namespaces/{project}/sandboxes manifest with image, resources, env, placement, network.egress.policy (options.egress ?? 'Open'), lifecycle, ingress. Already sets the field.
- **Adapter change:** Set network.egress {policy:'AllowList', allow:['<proxy hostname>']}. Because Nodus sets its own HTTP(S)_PROXY and only tunnels 80/443, the router proxy must be reachable by DNS name on 443 and chained: either expose it as an HTTPS (TLS) proxy reached through Nodus's CONNECT, or use base-URL mode (OPENAI_BASE_URL=https://<router-proxy>/openai) with the router injecting the key.
- **Caveats:** Overwriting HTTPS_PROXY would bypass Nodus's proxy and then fail (no direct sockets); needs proxy chaining or base-URL rewriting. Not every offering enforces restrictedEgress. Facts from PyPI nodus-compute 1.0.98 models (Egress, OfferingSupports.restrictedEgress, SandboxCreateSpec) and the agent-sandboxes guide snippet.
- **Sources:** <https://nodus-compute.ai/docs/guides/agent-sandboxes/>, <https://www.nodus-compute.ai/docs>, <https://pypi.org/project/nodus-compute/>

### oblien

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off (`allow_internet`) plus an allowlist (`egress`, max 50 entries, active only when internet is on). Separately, BYOP `outbound_mode: "custom"` + `custom_proxy` routes ALL outbound traffic through a customer HTTP/HTTPS proxy (Scale plan).
- **Granularity:** egress: hostnames and CIDR ranges (docs); network_restrictions also carry egress_ports. custom_proxy: public IPv4 + port only (no hostnames).
- **Limit to one host:** yes
- **Set where:** create only sets `config.network_config.allow_internet`; the egress list and BYOP are set via runtime PATCH /vms/{id}/network (also workspace-level PATCH /workspace/:id/network)
- **Egress field:** PATCH /v1/vms/{id}/network {allow_internet: true, egress: ["proxy.example.com"]}; or {outbound_mode: "custom", custom_proxy: {host: "<public IPv4>", port, protocol: "http"|"https", username?, password?}} (server runs a live CONNECT preflight)
- **Enforced:** Outside the guest: node firewall / host network ('node firewall currently authorizes', network_restrictions held by the control plane). Guest images are Docker images, typically root.
- **DNS:** false
- **Plan:** egress allowlist: not stated; BYOP custom proxy: Scale plan only
- **Native injection:** no
- **Mechanism:** none (no secret brokering in SDK oblien 4.2.0)
- **CA and env:** Yes: `config.env` [{key,value}] at create; exec through the runtime API, so a CA can be written and update-ca-certificates run.
- **Adapter today:** POST /v1/vms {name, image, mode:"temporary", wait_ready:false, config:{cpus, memory_mb, ttl, ttl_action:"remove", env:[{key,value}]}}; no network fields.
- **Adapter change:** After create returns the id (before the first exec): PATCH /v1/vms/{id}/network {allow_internet:true, egress:[proxyHost]}. Or, on Scale, {outbound_mode:"custom", custom_proxy:{host: proxyIPv4, port}}: a host-side forced proxy needing no in-guest config beyond the CA. Add HTTPS_PROXY etc. to config.env and install the CA.
- **Caveats:** DNS keeps working regardless of egress rules (possible DNS exfiltration). The egress allowlist is not settable in the create call, so there is a short window before PATCH (the router controls when code runs). BYOP needs a public IPv4 proxy. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/oblien>, <https://oblien.com/docs/concepts/networking>, <https://oblien.com/docs/api/network>, <https://oblien.com/docs/cli/network>, <https://oblien.com/docs/workspace-networking>

### openreward

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (default open; with `network` set, everything unmatched is denied); also block_network on/off
- **Granularity:** HTTP(S) request level: host (exact or '*.' subdomains-only wildcard), optional path glob, optional methods; ordered allow/deny rules + platform presets (pypi, npm, apt-ubuntu, go-modules, crates, rust-toolchain, hf-cdn). No IP/CIDR or port rules. Non-HTTP traffic and direct connections always blocked.
- **Limit to one host:** yes
- **Set where:** create (POST https://sessions.openreward.ai/create_sandbox body field `network`); runtime replace via POST /set_network (only for sandboxes created with `network`)
- **Egress field:** create_sandbox body: "network": {"rules": [{"action": "allow", "host": "proxy.example.com"}], "presets": [], "enforce": true}; mutually exclusive with block_network: true
- **Enforced:** platform egress proxy outside the container (SDK: 'Denied requests get HTTP 403 ... blocked by sandbox network policy'; block_network uses Kubernetes egress policies). Path matching on HTTPS implies the platform proxy terminates TLS (its CA must already be trusted in the container) - inferred, not documented.
- **Plan:** none found; SDK warns older deployments ignore `network` and create an open sandbox
- **Native injection:** ?
- **Mechanism:** Host-pinned secrets: create request header X-Secrets = base64 JSON {NAME: {value, allowed_domains:[...]}} (well-known names like OPENAI_API_KEY default to api.openai.com). SDK comments say the platform 'egress proxy must permit' a secret to reach its domains, which suggests placeholder substitution or secret-exfiltration filtering at the egress proxy, but whether the sandbox sees only a placeholder is NOT documented in the SDK.
- **Injection field:** HTTP header X-Secrets on POST /create_sandbox
- **Matches on:** destination host list per secret (allowed_domains)
- **Status:** unverified (SDK-only evidence; docs unreachable)
- **CA and env:** Env yes (`env` in create body, already passed). CA install possible via /run (runs a shell command; root depends on image). But with `network` on, a CONNECT-style HTTPS_PROXY to the router may be blocked by the HTTP-level filter; a reverse-proxy base URL (e.g. OPENAI_BASE_URL=https://router-proxy/...) with the router host allowed is the safer B design.
- **Adapter today:** src/providers/openreward.ts: POST {base}/create_sandbox (SSE) with {environment, image, machine_size, env, block_network: false}; no network policy, no X-Secrets.
- **Adapter change:** Replace block_network:false with network: {rules:[{action:'allow', host:<router proxy host>}], presets:[], enforce:true}. Optionally (if A is confirmed) send header X-Secrets: base64(JSON {OPENAI_API_KEY:{value:<key>, allowed_domains:['api.openai.com']}}) and verify inside the sandbox that env shows only a placeholder before relying on it.
- **Caveats:** docs.openreward.ai unreachable; all evidence from PyPI openreward 0.1.170 (api/sandboxes/types.py, client.py, secrets.py). X-Secrets may be the better (Category A) path - needs a live test to check whether the real value is visible inside the sandbox. HTTP-level filter means generic CONNECT proxying may not work; prefer reverse-proxy mode. Runs as container (isolation: container).
- **Sources:** <https://pypi.org/project/openreward/0.1.170/>, <https://docs.openreward.ai/concepts/sandboxes.md>

### pilldrops

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist + denylist (allow beats deny; once a rule set is present, anything unnamed is denied)
- **Granularity:** hostname or '*.domain' wildcard (subdomains only), matched by TLS SNI / HTTP Host, so only on ports 80 and 443; IPv4 address or CIDR on any port; at most 20 domain and 10 address entries
- **Limit to one host:** yes
- **Set where:** create field network (also org-level base policy settable only by an operator; a request can only narrow it)
- **Egress field:** POST /v1/sandboxes {..., network:{allow:["proxy.example.com"]}} (domain: proxy must be on 443/80) or {network:{allow:["203.0.113.10/32"]}} (any port)
- **Enforced:** Outside the guest. nftables chain in the sandbox's own network namespace on the node, plus a host-side SNI/Host 'name layer' proxy that dials the allowed name itself, which blocks DNS-rebinding. Domain rules work only on the Firecracker netns runtime; elsewhere the create is refused with 501 egress_not_enforced instead of failing open.
- **DNS:** true
- **Plan:** not stated; depends on the node runtime (Firecracker for domain rules)
- **Native injection:** no
- **Mechanism:** None. The egress proxy explicitly does NOT terminate TLS ('A sandbox platform that man-in-the-middles its tenants is a different product'). secretRefs only copies vault secrets into the sandbox env.
- **Injection field:** secretRefs (env injection only)
- **CA and env:** Yes: create takes env ('NAME=VALUE' strings) plus files [{path, content}] and setup [commands run once after files are written], so the CA file and update-ca-certificates can go in the create call itself.
- **Adapter today:** POST /v1/sandboxes {template, timeout, vcpu, memory_mb, env:['K=V'], client:'sandboxrouting'} with an Idempotency-Key. No network field.
- **Adapter change:** Add network:{allow:[proxyHost]} (proxy on 443) or network:{allow:[proxyIp+'/32']}, plus env HTTPS_PROXY/HTTP_PROXY, files:[{path:'/usr/local/share/ca-certificates/sbr.crt', content}], setup:['update-ca-certificates']. Handle 501 egress_not_enforced as 'cannot protect' (fall back to C/warn).
- **Caveats:** Verified against the open-source engine (github.com/pilldrops-oss/pilldrops @518383e, 2026-12-03). The hosted pilldrops.com OpenAPI/llms.txt could not be fetched, and the public SDK (@pilldrops/sdk 1.6.0) doesn't expose network, so whether hosted nodes accept network is unverified. The engine's own openapi.json also omits network from CreateSandboxRequest, though the handler (internal/sandbox/spec.go json:"network") reads it. DNS is opened only to the configured resolvers.
- **Sources:** <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/egress/rules.go>, <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/egress/match.go>, <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/egressproxy/proxy.go>, <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/egress/nft.go>, <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/httpapi/sandboxes.go>, <https://github.com/pilldrops-oss/pilldrops/blob/main/internal/sandbox/spec.go>, <https://www.npmjs.com/package/@pilldrops/sdk>, <https://pilldrops.com/openapi.json>, <https://pilldrops.com/llms.txt>

### quave

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist (address and/or domain)
- **Granularity:** networkControl with independent address trigger (enabled:true requires non-blank address allowlist: IPs/CIDRs) and domain trigger (domainAllowlist; enabling it turns on a provider egress proxy)
- **Limit to one host:** yes
- **Set where:** per template revision only (POST /api/public/v1/sandbox-template/revision, scope quave:write:config); revisions are immutable, new sandboxes use the latest revision
- **Egress field:** template revision body: networkControl { enabled:true, <address allowlist>:['<proxyIP>/32'], domainAllowlist:[] } (address-list field name unverified)
- **Enforced:** Kubernetes network policy / provider egress proxy outside the gVisor container (inferred from K8s + egress-proxy wording)
- **Plan:** Sandboxes enabled per account by Quave; region needs the Agent Sandbox add-on
- **Native injection:** no
- **Mechanism:** none found
- **CA and env:** Create call has no env; exec takes envVars per command; files only under /workspace via gateway, so the CA must go in /workspace and be referenced with SSL_CERT_FILE/NODE_EXTRA_CA_CERTS unless the template image runs as root and an exec of update-ca-certificates works (unverified).
- **Adapter today:** POST /sandbox/create {accountId, appId, templateId, workloadProfile, ownerKind, ownerId, region, idempotencyKey}; no env, no network; image/size/timeouts come from a pre-made template.
- **Adapter change:** Cannot be done per create: provision (once) a template revision whose networkControl allows only the proxy IP, and point QUAVEONE_SANDBOX_TEMPLATE_ID at it; pass HTTPS_PROXY etc. as exec envVars.
- **Caveats:** docs.quave.one unreachable directly; facts from search snippets of docs.quave.one/mcp and public-api/sandboxes-api. Exact address-list field name and validation limits not seen. Policy is per template, so a proxy IP change needs a new revision.
- **Sources:** <https://docs.quave.one/mcp/>, <https://docs.quave.one/public-api/sandboxes-api>

### rayrun

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** allowlist, deny-all by default (an empty list), or an explicit allow-all
- **Granularity:** exact hostnames and IPv4 CIDRs. Wildcards, ports and DNS behavior are unverified.
- **Limit to one host:** yes
- **Set where:** create only (POST /v1/sandboxes `egress`). Changes after start aren't supported; the build API (/v1/builds) has its own egress allowlist with no allow-all.
- **Egress field:** egress:{allow:["<proxy host or ip>/32"]} (egress:{allow_all:true} = open; egress:{allow:[]} = none)
- **Enforced:** unverified. The sandboxes are hardware-isolated microVMs, so enforcement is presumably host-side.
- **Plan:** none documented
- **Native injection:** no
- **Mechanism:** none found in the docs or the Harbor integration
- **Status:** not found (unverified)
- **CA and env:** Create takes no env. The adapter writes an env file (0600) that commands source, so HTTPS_PROXY and the CA env vars can go there, and the CA can be written with exec (commands run as root; Rayrun has no other user).
- **Adapter today:** src/providers/rayrun.ts: POST /sandboxes {name, agent, cpu_cores, memory_mb, max_lifetime_seconds, labels, egress:{allow_all:true}} unless options.egress=="closed". Env goes into ENV_FILE through exec.
- **Adapter change:** When protection is asked for, send egress:{allow:[proxyHost]} in place of allow_all, then write HTTPS_PROXY, HTTP_PROXY, NO_PROXY and the CA env vars to ENV_FILE, and the CA cert plus `update-ca-certificates` in the same post-create exec.
- **Caveats:** rayrunos.com isn't reachable from this session. The fields come from Harbor's Rayrun environment (PR #4349) and the adapter's own comments. An HTTPS_PROXY that only lives in a sourced env file is bypassable only by code that ignores it, and the allowlist makes that harmless. Whether the 'e2b control plane' surface honours E2B allowOut is unknown.
- **Sources:** <https://github.com/harbor-framework/harbor/pull/4349>, <https://rayrunos.com/docs/api/sandboxes/>

### sprites

**B**, confidence medium. Checked 2026-12-04.

- **Egress control:** DNS-based allow/deny list per sprite (rules evaluated in order, presets via include: 'defaults')
- **Granularity:** domain names (deny-all via domain '*'); raw IP connections blocked unless the IP was resolved from an allowed domain; private IPs always blocked; no ports
- **Limit to one host:** yes
- **Set where:** runtime only, after create: POST https://api.sprites.dev/v1/sprites/{name}/policy/network (not a field on POST /v1/sprites); read-only inside the sprite at /.sprite/policy/network.json
- **Egress field:** { rules: [ { domain: 'proxy.example.com', action: 'allow' }, { domain: '*', action: 'deny' } ] }
- **Enforced:** outside the VM (policy changed only via external API; tightening drops existing connections)
- **DNS:** yes: blocked domains get DNS REFUSED (DNS is the enforcement point)
- **Plan:** none stated
- **Native injection:** yes
- **Mechanism:** Connectors (gateway style, not transparent): the token is stored by Fly; code calls https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path> with no Authorization header and the gateway authenticates the sprite by Fly's request signature, adds the token (header/query/path) and forwards. Default-deny, granted to sprites by label/name prefix.
- **Injection field:** Custom API connectors are documented via dashboard; an API-key connection endpoint POST https://api.sprites.dev/v1/oauth/connections/api_key is mentioned in docs (shape unverified)
- **Matches on:** per connector base URL; caller must rewrite its base URL (e.g. OPENAI_BASE_URL) to the gateway — requests to api.openai.com itself are not modified
- **Status:** shipped (docs + 'Two new Sprites connectors' 2026 post); programmatic creation partially documented
- **CA and env:** environment on create (already passed); default user has sudo per Sprites base image (unverified), so CA install via exec is possible.
- **Adapter today:** src/providers/sprites.ts create(): POST {base}/v1/sprites {name, environment: spec.env, labels, wait_for_capacity:true}; no policy call.
- **Adapter change:** After create, before returning: POST /v1/sprites/{name}/policy/network {rules:[{domain:'<proxy host>',action:'allow'},{domain:'*',action:'deny'}]} (proxy must be reachable by a DNS name, not an IP); set HTTPS_PROXY/CA via environment + first exec. Optional A path: create a Connector and set OPENAI_BASE_URL to the gateway URL.
- **Caveats:** Policy is set after create, so there is a short window where egress is open (do it before running user code). Domain-only; whether checkpoint restore reverts the policy is an open question (third-party). Connector route needs base-URL rewriting and connector-per-key management; marked B as the reliable path, A-like via Connectors. docs.sprites.dev unreachable; verified against @fly/sprites 0.2.5 source + search snippets.
- **Sources:** <https://registry.npmjs.org/@fly/sprites/-/sprites-0.2.5.tgz>, <https://docs.sprites.dev/concepts/networking/>, <https://docs.fly.io/sprites/concepts/connectors>, <https://fly.io/connectors/>, <https://community.fly.io/t/sprites-connector-urls-seem-to-be-wrong/28335>, <https://fly.io/learn/fly-vs-vercel/>

### tencent

**B**, confidence low. Checked 2026-12-04.

- **Egress control:** Per sandbox tool: NetworkConfiguration.NetworkMode is SANDBOX (no network, the console default), PUBLIC (internet) or VPC (your subnet and security groups). In VPC mode, the security group's outbound rules are the allowlist.
- **Granularity:** SANDBOX/PUBLIC: on/off. VPC: security-group rules by IP/CIDR + protocol + port.
- **Limit to one host:** yes
- **Set where:** Per tool (template), through the console or Tencent Cloud API CreateSandboxTool/UpdateSandboxTool (TC3-signed, not the E2B key). The SandboxInstance model shows an instance-level NetworkMode override (PUBLIC/SANDBOX/INTERNAL_SERVICE), but StartSandboxInstanceRequest has no such field, and the E2B-compatible API the adapter uses documents none.
- **Egress field:** Tool: NetworkConfiguration {NetworkMode:'VPC', VpcConfig:{SubnetIds:[...], SecurityGroupIds:[...]}} (ags 2025-09-20). E2B create: none documented. Whether E2B's own `network.allowOut`/`allow_internet_access` fields are honoured is untested.
- **Enforced:** Outside: VPC security group in Tencent's network, with each sandbox a Cube microVM with its own kernel. SANDBOX mode has no network at all.
- **DNS:** Unknown.
- **Plan:** One-time VPC, subnet and security group. VPC mode gets no public egress automatically, so the proxy must be reachable inside the VPC or through a NAT gateway. Each sandbox takes one subnet IP. Custom-image tools were marked 'VPC support coming soon' (current status unverified).
- **Native injection:** no
- **Mechanism:** None found. Tools carry Env and a RoleArn. Env goes into the sandbox.
- **Status:** n/a
- **CA and env:** Env: E2B envVars on create. CA: write with E2B file/command APIs (envd), then update-ca-certificates if the user is root (E2B templates usually run as user with sudo), or bake it into a Custom tool image.
- **Adapter today:** e2b-compatible.ts: POST /v2/sandboxes {templateID: TENCENT_AGS_TOOL, metadata, envVars: spec.env, timeout}, using the e2b_ API key. No network fields.
- **Adapter change:** Nothing per sandbox. Document a one-time tool with NetworkMode VPC and a security group allowing outbound only to the proxy's IP:port (or a separate SANDBOX-mode tool when no network is needed), and select it with template {tencent: '<tool>'}. Then set HTTPS_PROXY in envVars and write the CA after create. The router can't verify the tool's mode with the E2B key alone. DescribeSandboxTool would need a TC3 AccessKey.
- **Caveats:** cloud.tencent.com was unreachable for direct fetch. The modes come from search excerpts of the console/GPU docs and the field names from tencentcloud-sdk-nodejs-ags 4.1.358 (2026-12-03). The instance-level override exists only in the response model.
- **Sources:** <https://cloud.tencent.cn/document/product/1814/123820>, <https://cloud.tencent.com/document/product/1814/141050>, <https://cloud.tencent.com/document/product/1814/124823>, <https://www.npmjs.com/package/tencentcloud-sdk-nodejs-ags>

### tensorlake

**B**, confidence high. Checked 2026-12-04.

- **Egress control:** on/off + allowlist + denylist
- **Granularity:** allow_out / deny_out accept domains, IPv4 addresses, IPv4 CIDRs; deny wins. Non-empty allow_out = default deny. Ports not documented.
- **Limit to one host:** yes
- **Set where:** Create field and runtime PATCH (atomic swap; {network:null} clears)
- **Egress field:** POST /sandboxes body `network: { allow_internet_access: bool, allow_out: [...], deny_out: [...] }`; PATCH /sandboxes/{id} `{ network: {...} }`; read back as `network_policy`
- **Enforced:** Outside the VM: host egress firewall, per-sandbox veth, NAT chain redirects all TCP to a host-side egress proxy
- **DNS:** yes: with non-empty allow_out, allow_internet_access controls DNS (true = scoped DNS); false blocks DNS so only IP/CIDR entries work
- **Plan:** none documented
- **Native injection:** no
- **Mechanism:** none found (no credential brokering in docs)
- **CA and env:** Create takes no env; adapter writes an env file via the files API and sources it per exec; exec takes env. Default images run as tl-user with passwordless sudo, so CA can be written and update-ca-certificates run.
- **Adapter today:** POST /sandboxes { image, resources {cpus, memory_mb}, timeout_secs, wait:true }; env written to ENV_FILE via PUT /files after create.
- **Adapter change:** Add `network: { allow_internet_access: true, allow_out: ['<proxy host>'] }` (or the proxy IP with allow_internet_access:false to also block DNS) at create; write CA + HTTPS_PROXY into the env file and run sudo update-ca-certificates.
- **Caveats:** docs.tensorlake.ai unreachable directly; facts from search excerpts of docs.tensorlake.ai/sandboxes/networking and the Tensorlake engineering blog. sudo in the VM cannot change host-side enforcement.
- **Sources:** <https://docs.tensorlake.ai/sandboxes/networking>, <https://www.tensorlake.ai/blog/updating-egress-policies-on-running-sandboxes>, <https://docs.tensorlake.ai/sandboxes/tensorlake-images.md>, <https://docs.tensorlake.ai/faqs/sandboxes-faq.md>

### thunder

**B**, confidence high. Checked 2026-12-04.

- **Egress control:** open / closed / restricted allowlist
- **Granularity:** cidr_allowlist: IPv4 CIDRs (any protocol); domain_allowlist: domains matched on TLS only (*.example.com for subdomains). Each list independent; in restricted mode an omitted/empty list allows nothing in that dimension. Private, metadata and other-sandbox networks always blocked.
- **Limit to one host:** yes
- **Set where:** create (POST /sandboxes/start body) and runtime (PUT/POST /sandboxes/{id}/network-policy, full replacement; SDK waits until the new generation is enforced; existing connections cut)
- **Egress field:** network_policy: { internet_access: 'restricted', cidr_allowlist: ['<proxyIP>/32'], domain_allowlist: [] }
- **Enforced:** On the sandbox's node, outside the Firecracker VM / gVisor container (policy generations converge on the node). VM sandboxes give root over SSH, but rules are not in the guest.
- **Plan:** Sandbox access is gated by sales (403 sandbox_access_denied until enabled)
- **Native injection:** no
- **Mechanism:** none found (only registry credentials for image pulls)
- **CA and env:** Create takes env map. Commands run over SSH (as root in VM mode), so CA can be written and update-ca-certificates run.
- **Adapter today:** POST /sandboxes/start with name, image_id, env, spec, lifetime, network_policy:{internet_access: options.internet ?? 'open'}, workspace_id. Already sets the field but only the open/closed switch.
- **Adapter change:** Send network_policy {internet_access:'restricted', cidr_allowlist:['<proxyIP>/32'], domain_allowlist:[]}. Use the CIDR list, not the domain list, for a plain-HTTP CONNECT proxy: domain rules only match TLS. Domain rule works only if the proxy itself is spoken to over TLS on 443.
- **Caveats:** Domain allowlist is TLS/SNI-only. Proxy must be on a public IPv4 (private ranges always blocked). Changing policy at runtime drops open connections. Facts from PyPI thunder-sandbox 0.9.0 source (NetworkPolicy, _network_policy_request) plus docs snippets; www.thundercompute.com was unreachable directly.
- **Sources:** <https://www.thundercompute.com/docs/sandboxes/python-sdk>, <https://www.thundercompute.com/docs/sandboxes/changelog>, <https://github.com/Thunder-Compute/thunder-sandbox>, <https://github.com/Thunder-Compute/thunder-sandbox/pull/26>, <https://pypi.org/project/thunder-sandbox/>, <https://api.thundercompute.com:8443/openapi.json>

### volcengine

**B**, confidence low. Checked 2026-12-04.

- **Egress control:** Per sandbox tool/template: NetworkConfiguration {EnablePublicNetwork, EnablePrivateNetwork, VpcConfiguration}. Both can't be false, so there's no 'no network' mode. Private-only puts egress through your VPC (security groups, ACLs, NAT), optionally with the platform's shared internet exit.
- **Granularity:** Public: on/off. Private VPC: whatever the VPC's security groups and NAT allow (IP/CIDR + port).
- **Limit to one host:** yes
- **Set where:** Per template, at CreateTool (AgentKit OpenAPI with AK/SK, or the console). Not on the E2B create call.
- **Egress field:** CreateToolRequest.NetworkConfiguration = {EnablePublicNetwork:false, EnablePrivateNetwork:true, VpcConfiguration:{VpcId, SubnetIds, EnableSharedInternetAccess:false}} (agentkit-sdk-python 0.9.3). E2B create: none documented.
- **Enforced:** Outside (VPC security group and route in Volcengine's network; veFaaS microVM). Not verified for sandboxes.
- **DNS:** Unknown.
- **Plan:** A VPC with a subnet, plus a NAT/EIP if the proxy is on the internet (a Volcengine VPC can't reach the internet by default).
- **Native injection:** no
- **Mechanism:** No egress-layer injection. AgentKit 'credential hosting' (agentkit credential-hosting) stores the key with the credential-provider API and puts the upstream behind an API gateway with a credential-injection plugin. The sandbox gets a gateway URL and a revocable 'ck-' ticket (MODEL_API_KEY) instead of the key. That is reverse-proxy brokering (base-URL change), not transparent: the ticket still works from anywhere the gateway accepts it.
- **Injection field:** Not on the sandbox API. Gateway resources (apig CreateUpstream/route + plugins) are created with AK/SK, and set_tool_env writes the gateway URL and ticket into the tool's Envs.
- **Matches on:** Per gateway route (one upstream per credential).
- **Status:** In the SDK (0.9.3). Some steps need per-account allowlisting (OperationDenied.AccountNotInWhitelist).
- **CA and env:** Env: E2B envVars on create. CA: write it with envd file/command calls after create (only from the creating process, since veFaaS lacks /connect), or bake it into the template image.
- **Adapter today:** e2b-compatible.ts: POST /v2/sandboxes {templateID: VOLCENGINE_E2B_TEMPLATE_ID, metadata, envVars: spec.env, timeout}, with reconnect false. No network fields.
- **Adapter change:** Nothing per sandbox. Document a one-time private-only template (EnablePublicNetwork false, VPC with an SG/NAT that only reaches the proxy), selected through template {volcengine: '<id>'}. Set HTTPS_PROXY in envVars and write the CA right after create. Optionally, credential hosting could serve as a weaker A-like path for model APIs.
- **Caveats:** docs.volcengine.com was unreachable for direct fetch. Field names come from agentkit-sdk-python 0.9.3 (the CLI's tool-create path). It isn't documented whether E2B-compatible templates use the same NetworkConfiguration. Search found no outbound allowlist on sandbox templates themselves.
- **Sources:** <https://pypi.org/project/agentkit-sdk-python/>, <https://docs.volcengine.com/docs/agentkit/Related_cloud_products?lang=zh>, <https://docs.volcengine.com/docs/agentkit/e2b-sdk-cli-integration-practice>

## Category C: neither

### baseten

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none for Sandboxes (egress_restrictions exist only for model deployments, org-gated)
- **Granularity:** n/a for sandboxes (model deployments: fqdn_allow_list with '*' wildcards + ip_allow_list IPv4/CIDR)
- **Limit to one host:** no
- **Set where:** n/a (CreateSandboxRequest has no network field)
- **Enforced:** n/a
- **Plan:** model-deployment egress restrictions require support to enable for the org; not available for sandboxes
- **Native injection:** no
- **Mechanism:** none; envs[].secret=true only masks the value in API reads ('****'), the value is still an env var inside the sandbox
- **Injection field:** envs: [{name, value, secret}]
- **Status:** n/a
- **CA and env:** Env yes (envs at create). CA file writable via runtime API PUT /filesystem/<path> and update-ca-certificates via POST /process (root depends on image). Proxy would be advisory only.
- **Adapter today:** src/providers/baseten.ts: POST https://api.baseten.co/v1/sandboxes/instances with {name, create_if_not_exists, image, cpu, memory, region, envs[{secret:false}], labels, lifecycle}; no network option.
- **Adapter change:** None possible for enforcement; router should warn. (If used anyway, mark OPENAI_API_KEY env with secret:true so it is masked in API reads - cosmetic only.)
- **Caveats:** docs.baseten.co unreachable; evidence from PyPI baseten 0.15.0 managementapi models (CreateSandboxRequest fields: create_if_not_exists, name, lifecycle, region, envs, image, memory, cpu, filesystem, volumes, ports, external_id, labels) and npm @basetenlabs/sandbox 0.6.0 ('network' accessor: 'Not implemented yet'). Re-check: Baseten could extend deployment egress_restrictions to sandboxes.
- **Sources:** <https://pypi.org/project/baseten/0.15.0/>, <https://www.npmjs.com/package/@basetenlabs/sandbox/v/0.6.0>, <https://docs.baseten.co/development/model/egress-restrictions>, <https://www.baseten.co/resources/changelog/egress-restrictions/>, <https://docs.baseten.co/reference/management-api/sandboxes/overview.md>

### boxcompute

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off only (blockNetwork: true = no NIC)
- **Granularity:** none
- **Limit to one host:** no
- **Set where:** create field, immutable
- **Egress field:** POST /sandboxes body `blockNetwork: true`
- **Enforced:** outside (no NIC attached to the KubeVirt VM)
- **DNS:** true
- **Native injection:** no
- **Mechanism:** none
- **Status:** n/a
- **CA and env:** No env at create; env only per exec; file API limited to /workspace; CA install would need exec as root (user not documented).
- **Adapter today:** POST /sandboxes {workspaceId, name, size, metadata}; no env, no network field.
- **Adapter change:** None useful: blockNetwork:true would also cut off the proxy. Router must warn that the key cannot be protected (or offer blockNetwork for no-network jobs).
- **Caveats:** SDK 0.4.0 (2026-10-10) lags the live API per adapter notes; the live OpenAPI at api.boxcompute.ai/api/v2/openapi.json could have newer egress fields but was unreachable. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@boxcompute/sdk/v/0.4.0>, <https://api.boxcompute.ai/api/v2/openapi.json>, <https://boxcompute.ai/pricing/>

### buddy

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none documented
- **Limit to one host:** no
- **Enforced:** n/a; sandbox user `buddy` has passwordless sudo, so any in-VM iptables could be undone
- **Native injection:** no
- **Mechanism:** Variables/secrets (workspace/project/sandbox level), encrypted at rest, masked in logs, but written into the sandbox at boot
- **Injection field:** `variables: [{ key, value }]` on create
- **Status:** GA
- **CA and env:** Yes: variables at create; exec runs as buddy with passwordless sudo, so CA install possible.
- **Adapter today:** POST /workspaces/{ws}/sandboxes?project_name=... { name, identifier, os, resources, tags, variables: spec.env as [{key,value}], snapshot_id }
- **Adapter change:** None possible for enforcement; router should warn that the key cannot be protected (proxy env + CA would only be advisory).
- **Caveats:** Only Buddy endpoint/IP-whitelist docs (inbound) found; no outbound control in docs. buddy.works not directly fetchable from this session.
- **Sources:** <https://buddy.works/docs/sandboxes/variables-and-secrets>, <https://buddy.works/docs/sandboxes/endpoints>, <https://buddy.works/docs/sandboxes/running-commands>, <https://buddy.works/docs/sandboxes/terminal-and-ssh>

### celesto

**C**, confidence high. Checked 2026-12-04.

- **Egress control:** on/off only
- **Granularity:** none. network_policy.mode is 'open' or 'off'. README: 'Domain and IP allowlists are not supported.' CIDR-restricted modes exist only in the local Python runtime, not the cloud API.
- **Limit to one host:** no
- **Set where:** create-computer body, fixed for the computer's lifetime
- **Egress field:** POST /v1/computers { network_policy: { mode: 'off' | 'open' } }
- **Enforced:** provider-side (Firecracker), details not documented
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none. /v1/secrets is an org/project secret store (key_name, key_value, scope_type) with no egress injection.
- **Status:** n/a
- **CA and env:** No create-time env (the adapter prefixes exports into each exec). CA via exec (computers run Ubuntu, user 'ohm'; sudo not verified).
- **Adapter today:** /home/user/sandboxrouting/src/providers/celesto.ts POSTs /v1/computers with {vcpus, ram_mb, image, template_id}. Env is kept per process and inlined into each /exec. No network_policy.
- **Adapter change:** None useful. mode 'off' would also block the router proxy. Warn that the key cannot be protected. Optionally expose network_policy:{mode:'off'} for callers that need no internet at all.
- **Caveats:** Derived from @celestoai/sdk 0.1.7 README/types and the celesto 0.1.15 PyPI cloud client (_celesto_cloud_api NetworkPolicyMode = off|open). docs.celesto.ai was unreachable from this session.
- **Sources:** <https://www.npmjs.com/package/@celestoai/sdk>, <https://pypi.org/project/celesto/>, <https://docs.celesto.ai>

### cyqle

**C**, confidence low. Checked 2026-12-04.

- **Egress control:** none documented
- **Limit to one host:** no
- **Enforced:** Unknown; isolation model unpublished
- **Native injection:** no
- **Mechanism:** none found
- **CA and env:** No env on create; adapter writes an env file via exec. Root not documented.
- **Adapter today:** POST {region}/sessions { slotId, snapshotId }; env written to ENV_FILE via exec heredoc.
- **Adapter change:** None; warn that the key cannot be protected.
- **Caveats:** api.cyqle.in agent guide and OpenAPI not fetchable; search found nothing on egress. Re-verify against https://api.cyqle.in/v1/openapi.json.
- **Sources:** <https://cyqle.in/en/>, <https://cyqle.in/en/about/>, <https://api.cyqle.in/v1/agent-guide.md>, <https://api.cyqle.in/v1/openapi.json>

### dedalus

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Egress field:** none. MachineCreateParams has only vcpu, memory_mib, storage_gib, autosleep and image_id.
- **Enforced:** n/a
- **Plan:** Public beta (403 BETA_ACCESS_REQUIRED until admitted). Custom images need Pro.
- **Native injection:** no
- **Mechanism:** none found
- **Status:** n/a
- **CA and env:** No env at machine create. Env goes per execution (executions env). A CA can be written and update-ca-certificates run through an execution (root assumed, unverified), or baked into a custom image (Pro). Proxy vars would have to be injected into every execution.
- **Adapter today:** /home/user/sandboxrouting/src/providers/dedalus.ts POSTs /v1/machines with {vcpu, memory_mib, storage_gib, autosleep:'never'}, polls until running, and runs commands via /v1/machines/{id}/executions with per-call env. No network options.
- **Adapter change:** None possible for enforcement. The router can only set HTTPS_PROXY in each execution's env and install its CA, and must warn that the key can't be protected.
- **Caveats:** Based on the dedalus npm SDK 0.8.0 (Stainless-generated from the OpenAPI spec). No egress, network or firewall resource exists anywhere in it. www.dedaluslabs.ai docs were unreachable from this session, and web search found nothing on Dedalus egress.
- **Sources:** <https://www.npmjs.com/package/dedalus>, <https://github.com/dedalus-labs/dedalus-typescript>, <https://www.dedaluslabs.ai/llms-full.txt>

### depot

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none for Sandboxes (Depot's egress filtering is a GitHub Actions runner feature, org-level, iptables inside the runner)
- **Granularity:** n/a for sandboxes
- **Limit to one host:** no
- **Set where:** n/a (runner egress rules are org settings, not on CreateSandbox)
- **Egress field:** none in depot.sandbox.v1 CreateSandboxRequest (only NetworkUsage byte counters)
- **Enforced:** n/a; for runners Depot itself says any root process can modify the egress rules
- **DNS:** false
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** SandboxConfiguration.secrets exposes org CI secrets to every command as ENV VARS (value read at command start, not stored with the sandbox, but visible to the command; output not masked)
- **Injection field:** CreateSandbox configuration.secrets[{name(env var), secret(CI secret name)}], environment, repository
- **Matches on:** n/a
- **Status:** beta (SDK 0.1.0-beta.8)
- **CA and env:** CreateSandbox takes env map; files via WriteFile; commands via RunCommand (microVM, likely root) so update-ca-certificates is possible.
- **Adapter today:** Connect RPC CreateSandbox {name, resources, env, timeoutMinutes, snapshot}. No network option.
- **Adapter change:** None; warn. (If op:// values were stored as Depot CI secrets the plaintext would still enter the sandbox env.)
- **Caveats:** depot.dev docs unreachable from session; based on @depot/sandbox 0.1.0-beta.8 proto types and search results. Runner egress filtering docs explicitly cover GitHub Actions runners only.
- **Sources:** <https://depot.dev/docs/sandboxes>, <https://depot.dev/docs/github-actions/how-to-guides/egress-filtering>, <https://depot.dev/blog/now-available-egress-filtering-for-github-actions-runners>, <https://github.com/depot/sandbox-sdk>, <https://www.npmjs.com/package/@depot/sandbox>

### eqvps

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found (open internet egress, no inbound ports)
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Enforced:** n/a; commands run as root (/root home)
- **DNS:** false
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none. Create `env` is 'stored encrypted; the API returns only their names', but values are delivered into the sandbox as plain env vars.
- **Injection field:** env (create)
- **CA and env:** Yes: create `env` (<=64 vars, 64 KB); runs as root, so a CA can be written and update-ca-certificates run. A proxy would be advisory only.
- **Adapter today:** POST /sandboxes {mode:"ephemeral", tariff, ttl, idle_timeout, env: spec.env}.
- **Adapter change:** None for enforcement. Mark C and warn. The proxy can still be offered as advisory via env + CA.
- **Caveats:** The SDKs (npm @eqvps/sdk 0.2.0, PyPI eqvps 0.2.0) expose no network option; README: 'internet egress (pip/npm install and git clone work)'. The OpenAPI at eqvps.com/openapi.json was unreachable, so a newer field cannot be ruled out. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/@eqvps/sdk>, <https://pypi.org/project/eqvps/>, <https://eqvps.com/en/docs/sandboxes>, <https://eqvps.com/openapi.json>

### fly

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** app-level network policies: once an egress rule exists, egress defaults to deny and only listed protocol/port pairs are allowed
- **Granularity:** protocol (tcp/udp) + port only; no destination host/IP/CIDR in the documented rule schema; selector by app/all, machine ids or metadata
- **Limit to one host:** no
- **Set where:** separate app-level API, not on machine create: POST /v1/apps/{app}/network_policies {name, id?, selector, rules:[{action:'allow', direction:'egress', ports:[{protocol, port}]}]}; machines must be restarted for changes to apply
- **Egress field:** none on POST /v1/apps/{app}/machines; separate network_policies resource with selector {machines:[{id}]} or {metadata:{...}}
- **Enforced:** Fly host networking (outside the VM); does not cover traffic routed through the Fly Proxy
- **DNS:** unclear (open community question whether ICMP/internal DNS resolver is covered)
- **Plan:** none stated
- **Native injection:** no
- **Mechanism:** none for Machines. App/machine secrets (config.secrets / app secrets) are injected as plain env vars. Fly's open-source tokenizer proxy exists but is self-hosted, not a Machines feature.
- **Status:** n/a
- **CA and env:** config.env on create (already passed); config.files can write a CA file at boot (raw_value or secret_name); image runs as its own user (root for python:3.12-slim) so update-ca-certificates via exec works.
- **Adapter today:** src/providers/fly.ts create(): POST https://api.machines.dev/v1/apps/{app}/machines {region, config:{image, env: spec.env, metadata, guest, init:{cmd:['sleep',...]}, auto_destroy:true, restart:{policy:'no'}}}; no network policy.
- **Adapter change:** Only a partial measure: create an app network policy (selector by metadata 'sandboxrouting.id' or machine id) allowing egress only to the proxy's port (e.g. tcp/8443) and restart; code could still reach any host on that port, and the key must stay in the router's proxy (placeholder in env). Treat as C and warn.
- **Caveats:** Our assumption that Fly has brokering is wrong for Fly Machines; the brokering Fly markets (Connectors) belongs to Sprites. Port-only egress filtering cannot pin traffic to one host; policies need a machine restart. Fly docs fetched from github.com/superfly/docs (fly.io unreachable).
- **Sources:** <https://raw.githubusercontent.com/superfly/docs/main/machines/guides-examples/network-policies.mdx>, <https://fly.io/docs/machines/guides-examples/network-policies/>, <https://community.fly.io/t/new-feature-network-policies/19173>, <https://community.fly.io/t/machines-network-policies-can-egress-rules-cover-icmp-and-the-internal-dns-resolver-and-is-self-test-traffic-ok/28776>, <https://raw.githubusercontent.com/superfly/fly-go/main/machine_types.go>, <https://fly.io/docs/networking/egress-ips/>

### inngest

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none (outbound allowed by default; beta places sandboxes in the workspace's default egress-only VPC)
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Enforced:** n/a
- **DNS:** false
- **Plan:** Pro plan or above for Sandboxes (open beta)
- **Native injection:** no
- **Mechanism:** Workspace secrets referenced by name at create (`secrets: ["OPENAI_API_KEY"]`) are fetched at launch and injected as env vars inherited by commands; delivered values remain in snapshots.
- **Injection field:** secrets (string[]) on create
- **Status:** Open beta
- **CA and env:** Yes: create `environment` map; commands can write a CA file. A proxy would be advisory only.
- **Adapter today:** POST https://api.inngest.com/v2/sandboxes {name, vcpu, memoryMb, image?, environment?}; no network option.
- **Adapter change:** None for enforcement. Mark C and warn. Do not use `secrets`, since it puts the value in the sandbox.
- **Caveats:** Docs warn to treat any outbound access available to the sandbox as usable by code inside it. The REST contract is internal to the SDK and may change. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.inngest.com/docs/sandboxes/features/isolation-and-security>, <https://www.inngest.com/docs/sandboxes>, <https://www.npmjs.com/package/inngest>

### kubi

**C**, confidence low. Checked 2026-12-04.

- **Egress control:** No egress allowlist in the API. The marketing site describes a per-screen 'your own proxy' setting: all screen traffic leaves through a customer proxy, fails closed, and agents cannot change it. It is not in the public OpenAPI/SDK (only a `proxy.set` audit event), so it appears to be dashboard-only.
- **Granularity:** n/a (whole-screen upstream proxy, per web-search summary; unverified)
- **Limit to one host:** ?
- **Set where:** dashboard only (presumed: no API field in @trykubi/sdk 1.0.0 types; HUMAN_ONLY error class exists for dashboard-only actions)
- **Enforced:** Per site summary, outside the guest (all traffic exits via the proxy, no fallback); unverified
- **Plan:** Private beta; unknown
- **Native injection:** no
- **Mechanism:** Secrets store: 'kept in the screen's memory and never written to its disk', bound to screens; the API only lists names (GET /secrets). They are delivered into the screen, not brokered at egress.
- **Injection field:** GET /secrets (list only; set appears to be dashboard-only)
- **Status:** GA within private beta
- **CA and env:** No env at create (adapter writes an env file and sources it per exec). Files can be written via /screens/{id}/files and commands run as the desktop user via exec; whether sudo is available for update-ca-certificates is not stated.
- **Adapter today:** POST /v1/screens {kind:"disposable", name, labels, template_id, ends_in_s}; env written to /home/user/.sbr-env after create and sourced by every exec. No network option.
- **Adapter change:** None possible via API today. Mark as C (warn). If Kubi exposes the per-screen proxy over the API, setting it to the router's MITM proxy would make it B.
- **Caveats:** The forced per-screen proxy could make Kubi B-capable, but it is not API-settable in the published spec. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/@trykubi/sdk>, <https://trykubi.com/>, <https://docs.trykubi.com/openapi.json>

### lightcone

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none exposed
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a (POST /computers params: kind, display, max_lifetime_seconds, inactivity_timeout_seconds, idle_timeout_enabled, persistent, context_id, environment_id, stealth, use_advanced_proxy)
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none; proxy_url / use_advanced_proxy / POST /computers/{id}/change_proxy route the *browser session's* traffic through an upstream proxy (for browser kind), which is not enforcement for shell commands
- **Status:** n/a
- **CA and env:** No env at create (adapter keeps env in a file loaded per command; exec/sync takes env per call). CA install via exec possible. Proxy advisory only.
- **Adapter today:** src/providers/lightcone.ts: POST https://api.tzafon.ai/computers {kind, max_lifetime_seconds, inactivity_timeout_seconds}; env written to a file via /exec/sync; no network option.
- **Adapter change:** None for enforcement; warn.
- **Caveats:** docs.lightcone.ai unreachable (the adapter cites guides/security, not re-checked); evidence from npm @tzafon/lightcone 0.19.1 ComputerCreateParams/ComputerChangeProxyParams.
- **Sources:** <https://www.npmjs.com/package/@tzafon/lightcone/v/0.19.1>, <https://docs.lightcone.ai/guides/security>, <https://docs.lightcone.ai/guides/computers>

### machine0

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none (ufw enabled in-guest by default, inbound ports 22/80/443 open; no API for outbound rules)
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a (vm_create MCP tool has no network/firewall argument)
- **Enforced:** in-guest ufw only (root via sudo can change it)
- **DNS:** false
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none
- **Status:** n/a
- **CA and env:** No env at create; adapter writes an env file over ssh_exec. CA install via ssh_exec + sudo update-ca-certificates possible (full Ubuntu/NixOS VM). Proxy advisory only.
- **Adapter today:** src/providers/machine0.ts: MCP tools/call vm_create {name, size, region, imageName, sshKeyId, onIdle, idleTimeoutMinutes} at https://app.machine0.io/mcp; env written to a file via ssh_exec; no network option.
- **Adapter change:** None for enforcement; warn. (Router could configure in-guest ufw egress deny + allow proxy, but root can undo it, so it does not qualify as B.)
- **Caveats:** docs.machine0.io unreachable; evidence from npm @machine0/cli 1.0.211 README ('Firewall - ufw enabled by default. Ports 22, 80, 443 open') and the adapter's documented MCP tool list. VMs are DigitalOcean droplets; DO Cloud Firewalls are not exposed by machine0.
- **Sources:** <https://www.npmjs.com/package/@machine0/cli/v/1.0.211>, <https://docs.machine0.io/mcp/machines.md>, <https://docs.machine0.io/platform/vm-management.md>

### morph

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none in API/SDK
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Egress field:** none (instance start takes metadata, ttl_seconds, ttl_action; InstanceNetworking has only internal_ip and http_services for ingress)
- **Enforced:** n/a; full VMs where the user is root (SSH/exec as root), so any in-VM iptables can be undone
- **DNS:** false
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** Account 'user secrets' (POST/GET/DELETE /user/secret) exist but are a stored-value API with no egress-injection or per-instance binding exposed in SDK morphcloud 0.1.116
- **Injection field:** /user/secret {name,value,description,metadata}
- **Matches on:** n/a
- **Status:** GA (store only)
- **CA and env:** No create-time env in the adapter; commands go through POST /instance/{id}/exec as root, so writing a CA file and running update-ca-certificates works, and env can be written to a profile file.
- **Adapter today:** POST /snapshot (cached per image/size) then POST /instance?snapshot_id=... {metadata, ttl_seconds, ttl_action:'stop'}; exec via /instance/{id}/exec. No env, no network option.
- **Adapter change:** None; warn that the key cannot be protected (proxy would only be advisory).
- **Caveats:** cloud.morph.so docs were unreachable from this session; conclusion rests on SDK source (npm morphcloud 0.0.20 and PyPI morphcloud 0.1.116: no egress/firewall fields anywhere, CLI resources list has no network-policy resource) and a web search that found none. A Morph changelog entry could have added it; re-check docs.
- **Sources:** <https://cloud.morph.so/docs/api-reference>, <https://pypi.org/project/morphcloud/>, <https://www.npmjs.com/package/morphcloud>

### munito

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off (`internet` boolean; default off in API)
- **Granularity:** none
- **Limit to one host:** no
- **Set where:** create field
- **Egress field:** POST /sandboxes body `internet: true|false` (optional `proxy: <id>` only gives fixed egress IPs)
- **Enforced:** unknown
- **Plan:** fixed-IP proxies are a preview behind an org switch
- **Native injection:** no
- **Mechanism:** none; `agent`/`provider`/`auth` wiring writes the harness env (keys) into the sandbox
- **Status:** n/a
- **CA and env:** Yes: `env` at create; files PUT; exec can install CA (root not confirmed).
- **Adapter today:** POST /sandboxes {template, vcpus, memory_mib, timeout, env, metadata, internet: options.internet !== false}.
- **Adapter change:** None to add; router must warn. (internet:false blocks the proxy too.)
- **Caveats:** CLI's types file is a subset ('shapes this package uses'); there is no sandbox OpenAPI and docs.munito.ai was unreachable, so an allowlist could exist undocumented in the CLI. Provider doc hosts were unreachable from this session (DNS blocked by the session network policy); facts come from the official SDK packages downloaded from npm/PyPI (typed API models and docstrings).
- **Sources:** <https://www.npmjs.com/package/@munitoai/cli/v/0.6.0>, <https://docs.munito.ai/sandboxes/pricing>

### offstage

**C**, confidence low. Checked 2026-12-04.

- **Egress control:** none documented
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Egress field:** none (create body is session, timeoutMs, idleTimeoutMs)
- **Enforced:** n/a. Sandbox is a non-admin macOS user account on a shared Mac Studio; other slots' processes and localhost servers are visible.
- **DNS:** false
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none found
- **CA and env:** No create-time env (adapter appends to ~/.zprofile). The user is not an admin, so the System keychain / system trust store cannot be changed; only per-process trust via SSL_CERT_FILE, NODE_EXTRA_CA_CERTS, REQUESTS_CA_BUNDLE (macOS-native apps using Security.framework would not trust the CA).
- **Adapter today:** POST /v1/sandboxes {session, timeoutMs, idleTimeoutMs} with Idempotency-Key; env appended to ~/.zprofile via exec.
- **Adapter change:** None possible; mark provider as unable to protect secrets and warn.
- **Caveats:** api.offstage.cloud/llms.txt and offstage.cloud/openapi.json were unreachable from this session (DNS blocked) and web search found no egress/secret docs, so 'none' is unverified. Shared-host user-account isolation means even a perfect proxy setup would be weak.
- **Sources:** <https://offstage.cloud/>, <https://api.offstage.cloud/llms.txt>, <https://offstage.cloud/openapi.json>

### openpond

**C**, confidence low. Checked 2026-12-04.

- **Egress control:** unknown: create input has an untyped `networkPolicy?: Record<string, unknown>` and snapshot-replay safety has `internetEgress: "block"`, but neither shape nor semantics is documented
- **Granularity:** unknown
- **Limit to one host:** ?
- **Set where:** create field `networkPolicy` (undocumented)
- **Egress field:** POST /v1/sandboxes `networkPolicy` (shape unknown)
- **Enforced:** unknown (resource tiers run on several 'qualified runtimes' with unpublished isolation)
- **Plan:** unknown
- **Native injection:** no
- **Mechanism:** Env vars can reference stored secrets (`env: [{name, secretRef}]`), which resolve into the sandbox. 'Integration leases' (google/github/x) carry a `proxyUrl`, so OAuth integrations are brokered through an OpenPond proxy, but only for those providers, not arbitrary API keys.
- **Injection field:** env[].secretRef; integrationLeases[] {leaseId, provider, proxyUrl?, ...}
- **Matches on:** n/a for arbitrary hosts
- **Status:** unknown
- **CA and env:** Env at create (`env: [{name, value}]`); exec takes only a command, but files can be written via exec, so a CA can be installed if the user has root (unknown).
- **Adapter today:** POST https://api.openpond.ai/v1/sandboxes {resources, budget, quotas, env:[{name,value}], metadata}; no networkPolicy.
- **Adapter change:** None until networkPolicy is documented; then possibly `networkPolicy: {...allow only proxy host...}`. Mark C and warn.
- **Caveats:** The SDK exposes `networkPolicy` but OpenPond docs (openpond.ai/docs/services/reference/sandbox-api) could not be reached; revisit. Official doc host was unreachable from this session (DNS blocked by the session's network allowlist); facts come from the provider's published SDK source on npm/PyPI, web-search snippets and GitHub pages.
- **Sources:** <https://www.npmjs.com/package/openpond-sdk>, <https://openpond.ai/docs/sandboxes>, <https://openpond.ai/docs/services/reference/sandbox-api>

### prized

**C**, confidence low. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** ?
- **Set where:** n/a
- **Egress field:** none: the create body (Python SDK prized 0.1.3 create_body) has only template, vcpu, memory, disk_gb, env_vars, labels, max_runtime_min, auto_pause_min, auto_delete_min
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none found
- **CA and env:** Env yes (envVars on create). Files go to /home/prized through the file API and anywhere else through exec, so a CA can be written and update-ca-certificates run if the template has it and the user is root (not verified).
- **Adapter today:** POST /api/v1/sandboxes?wait=running {template, resources:{vcpu, memoryMb}, envVars, labels, maxRuntimeMin} with an Idempotency-Key. No network option.
- **Adapter change:** None possible. Mark the provider as unable to protect secrets (warn).
- **Caveats:** prized.dev docs (sandboxes-api.md, sandboxes.md) could not be fetched, and web search found nothing on Prized networking, so this verdict rests only on the official SDK having no network field. Re-check the docs before finalizing. The npm 'prized' package is a CLI installer and has no API surface. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://prized.dev/docs/sandboxes-api.md>, <https://prized.dev/docs/sandboxes.md>, <https://pypi.org/project/prized/>, <https://www.npmjs.com/package/prized>

### quivvo

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Egress field:** none. machines.create takes name, template, size, vcpus, memory_mib, disk_gib, region, snapshot, setup, env, auto_suspend_minutes, delete_after_minutes.
- **Enforced:** n/a (runs on Fly.io Machines, which have no per-machine egress firewall API)
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none found
- **Status:** n/a
- **CA and env:** Yes. env at create (the adapter passes it), setup script on first boot, file PUT and exec. A CA can be installed and update-ca-certificates run (root assumed).
- **Adapter today:** /home/user/sandboxrouting/src/providers/quivvo.ts POSTs /api/v1/machines?wait=1 with {template, vcpus, memory_mib, env, region, delete_after_minutes, idempotency_key}. No network option.
- **Adapter change:** None for enforcement. At most set HTTPS_PROXY env and install the CA (advisory only), and warn.
- **Caveats:** Based on the Python SDK quivvo 0.1.0 and npm CLI quivvo 0.1.0: no egress, network or allowlist parameters anywhere. tryquivvo.com/openapi.json and the docs were unreachable from this session, so a newer API field cannot be ruled out.
- **Sources:** <https://pypi.org/project/quivvo/>, <https://www.npmjs.com/package/quivvo>, <https://tryquivvo.com/openapi.json>

### railway

**C**, confidence high. Checked 2026-12-04.

- **Egress control:** None. The only setting is networkIsolation: ISOLATED (default; peer-isolated, public NAT egress) or PRIVATE (joins the environment's private network). Both have outbound internet.
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** networkIsolation per sandbox at create. No egress allowlist anywhere (Railway staff on the community forum).
- **Egress field:** SandboxCreateInput.networkIsolation: 'ISOLATED' | 'PRIVATE' (npm railway 3.20.3). Not an egress control.
- **Enforced:** n/a
- **DNS:** No.
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** None. Env values can reference Railway variables (${{shared.FOO}}), which resolve into the sandbox env.
- **Status:** n/a
- **CA and env:** Env: `variables` on sandboxCreate. CA: can be written with sandboxExec. The proxy would still only be a suggestion.
- **Adapter today:** GraphQL sandboxCreate(input: {environmentId, idleTimeoutMinutes, resources, variables: spec.env, region?, template?}). No network fields.
- **Adapter change:** None possible. Mark it as unable to protect secrets and warn (or refuse) when a protected secret is requested.
- **Caveats:** docs.railway.com was unreachable for direct fetch. The SDK typings are authoritative for the field, and the 'no allowlist' claim comes from Railway staff answers on station.railway.com. Re-check if Railway adds sandbox egress rules.
- **Sources:** <https://www.npmjs.com/package/railway>, <https://railway.com/sandboxes.md>, <https://docs.railway.com/sandboxes>, <https://station.railway.com/questions/railway-sandbox-security-review-for-untr-62c5ced5>, <https://station.railway.com/questions/technical-inquiry-network-isolation-fo-09930e2a>

### saas-sandbox

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** ?
- **Set where:** n/a
- **Egress field:** none: POST /v1/sandboxes takes only size, name, timeout_minutes (and snapshot_id)
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none
- **CA and env:** No env on create (env per exec only). Files via PUT /sandboxes/{id}/files (base64) and commands via exec, so a CA file plus update-ca-certificates is possible (dedicated VM; root not verified).
- **Adapter today:** POST /v1/sandboxes {size, name, timeout_minutes, snapshot_id} with an Idempotency-Key. Env goes per exec. No network option.
- **Adapter change:** None. Warn that the key can't be protected.
- **Caveats:** The verdict rests on the official SDKs (PyPI sandbox-as-a-service 0.2.0, npm 0.1.0) having no network/egress fields. The OpenAPI/llms.txt at sandbox-as-a-service.com could not be fetched. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://pypi.org/project/sandbox-as-a-service/>, <https://www.npmjs.com/package/sandbox-as-a-service>, <https://sandbox-as-a-service.com/openapi.json>, <https://sandbox-as-a-service.com/llms.txt>

### sandboxer

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none exposed (no egress field in create/update schema)
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a
- **Enforced:** n/a (a sandbox firewall exists for inbound hosted ports; rules inside the guest can be changed - user has passwordless sudo)
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none; dashboard 'environments' push env vars and secret files into the sandbox (passSecrets/passAgentsCredentials); noEnv withholds them
- **Injection field:** environment / noEnv on create; POST /secrets
- **Status:** n/a
- **CA and env:** Env yes (`env` at create, already passed; also setupScript runs as `user` with passwordless sudo, so CA install via `sudo update-ca-certificates` is possible). Proxy would be advisory only (root-equivalent user).
- **Adapter today:** src/providers/sandboxer.ts: POST https://sandboxer.com/api/v1/sandboxes with {type, region, ttlSeconds, env, environment | noEnv:true} + Idempotency-Key; no network option.
- **Adapter change:** None for enforcement; keep noEnv:true and warn.
- **Caveats:** sandboxer.com (OpenAPI, llms.txt) unreachable; evidence from npm sandboxer-sdk 0.1.3 generated OpenAPI types (CreateSandboxRequest fields: type, region, ttlSeconds, env, environment, noEnv, snapshots, monitoring, failFast, setupScript, org, teamId, from, idleStopMinutes).
- **Sources:** <https://www.npmjs.com/package/sandboxer-sdk/v/0.1.3>, <https://sandboxer.com/openapi.yaml>, <https://sandboxer.com/llms.txt>

### solari

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** on/off only for sandboxes (isolation 'hardened' = all outbound blocked); allowlist exists only for browser sessions (allowedDomains)
- **Granularity:** none (all or nothing)
- **Limit to one host:** no
- **Set where:** Create field `isolation`
- **Egress field:** isolation: 'hardened' | 'dedicated' | 'shared'
- **Enforced:** Platform-level (microVM), details not documented
- **Native injection:** no
- **Mechanism:** Account secrets are write-only/encrypted, but no outbound brokering documented
- **CA and env:** Create takes `envs`; exec via sh -c, so CA install possible if root (not verified).
- **Adapter today:** POST /sandboxes { kind:'sandbox', template, isolation:'dedicated', cpu, memMb, envs: spec.env, metadata, timeoutMs, lifecycle }
- **Adapter change:** None for enforcement. 'hardened' would cut off the proxy too. Warn the key cannot be protected.
- **Caveats:** docs.getsolari.com not fetchable; verdict from search excerpts. If Solari adds per-host sandbox egress it becomes B.
- **Sources:** <https://docs.getsolari.com/sandboxes>, <https://docs.getsolari.com/sdk-capabilities>, <https://www.getsolari.com/blog/run-untrusted-agent-code-safely-sandboxes-explained>, <https://www.getsolari.com/blog/ai-agent-sandboxing-on-kubernetes-egress-and-microvms>

### tama

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none exposed in api.v1.ApiService
- **Granularity:** n/a
- **Limit to one host:** no
- **Set where:** n/a (MachineSpec: name, image, resources, desktop, ssh_public_key, labels, ttl_seconds, ports, template, env, secrets, capacity)
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** MachineSpec.secrets (field 11): names in the workspace's Beta9 secret store, resolved by the runtime when it creates the sandbox - values avoid Tama's API/DB but are delivered into the machine (env), not brokered
- **Injection field:** MachineSpec.secrets (repeated string, field 11); SetSecret RPC
- **Status:** n/a
- **CA and env:** Env yes (MachineSpec.env field 10, already passed). CA via Exec (shell line) - VM, root likely. Proxy advisory only.
- **Adapter today:** src/providers/tama.ts: gRPC-Web CreateMachine at https://gateway.tama.computer with spec {name, image, resources, labels, ttl_seconds, template, env, capacity:'auto'}; no network option.
- **Adapter change:** None for enforcement; warn. (Could use MachineSpec.secrets to keep the key out of the API recipe, but it still lands in the VM.)
- **Caveats:** tama.computer docs unreachable; evidence from npm @tama-computer/sdk 0.1.2 generated api.v1 descriptors (full message list checked: no network/egress messages).
- **Sources:** <https://www.npmjs.com/package/@tama-computer/sdk/v/0.1.2>, <https://tama.computer/llms.txt>, <https://tama.computer/typescript-sdk.txt>

### together

**C**, confidence high. Checked 2026-12-04.

- **Egress control:** none: network_policy (experimental) covers inbound only. The SDK and OpenAPI say 'Outbound rules are not supported yet.'
- **Granularity:** n/a (inbound: ports and client IP/CIDR)
- **Limit to one host:** no
- **Set where:** n/a
- **Enforced:** n/a
- **DNS:** false
- **Plan:** custom plans
- **Native injection:** no
- **Mechanism:** none
- **Status:** n/a
- **CA and env:** The create body has no env field (snapshot_id/alias, cpu, memory_bytes, ttl, tags, termination_policy, experimental), so env can only go per exec (`env` on the agent exec) or into a profile file. The CA can be written with the agent's files API and installed with an exec (whether that runs as root is unverified).
- **Adapter today:** src/providers/together.ts: POST /v1/sandboxes {snapshot_id|snapshot_alias, cpu, memory_bytes, ttl, tags}. Env is passed per exec only. No network fields.
- **Adapter change:** None possible for enforcement. The router should warn that the key can't be protected, refuse protected secrets on this provider (or fall back to injecting with a warning), and recheck when outbound network_policy rules land (watch CreateSandboxExperimental.network_policy).
- **Caveats:** An HTTPS_PROXY set per exec is advisory only: code can dial anywhere.
- **Sources:** <https://www.npmjs.com/package/together-sandbox>, <https://github.com/togethercomputer/together-sandbox/blob/main/api-openapi.json>, <https://docs.together.ai/docs/together-code-sandbox>

### vers

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** ?
- **Set where:** n/a
- **Egress field:** none: vm_config in the official SDK has vcpu_count, mem_size_mib, labels; networking in the models is only the private project network (network_service, ProjectNetwork)
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none
- **CA and env:** No env on create. An account-level PUT /env_vars is written to /etc/environment at boot, which is a plain env store. Exec takes env per command, and writeFile (content_b64) can drop a CA file, after which update-ca-certificates can be run via exec.
- **Adapter today:** POST /api/v1/vm/new_root?wait_boot=true {vm_config:{vcpu_count, mem_size_mib, labels}}. Env is passed per exec. No network option.
- **Adapter change:** None. Warn that the key can't be protected.
- **Caveats:** No published API reference. The verdict rests on hdresearch/ts-sdk (generated from Vers's OpenAPI) and vers-cli having no egress fields. docs.vers.sh could not be fetched. Doc host unreachable from this session (proxy blocks it); claims below come from the official SDK packages (npm/PyPI), public GitHub source and web-search snippets of the docs.
- **Sources:** <https://github.com/hdresearch/ts-sdk/blob/main/src/models.ts>, <https://github.com/hdresearch/vers-cli>, <https://docs.vers.sh/llms.txt>

### voidrun

**C**, confidence medium. Checked 2026-12-04.

- **Egress control:** none found
- **Granularity:** n/a
- **Limit to one host:** ?
- **Set where:** n/a
- **Egress field:** none: CreateSandboxRequest (SDK generated from voidrun.yml) has name, image, cpu, mem, orgId, userId, sync, envVars, autoSleep, region, publishPorts, labels
- **Enforced:** n/a
- **Plan:** n/a
- **Native injection:** no
- **Mechanism:** none
- **CA and env:** Env yes (envVars on create). Files and exec APIs exist, so a CA file plus update-ca-certificates is possible (microVM; root not verified).
- **Adapter today:** POST /api/sandboxes {name, image, cpu, mem, envVars, autoSleep:true, region, sync:true}. No network option.
- **Adapter change:** None. Warn that the key can't be protected.
- **Caveats:** Based on @voidrun/sdk 0.5.0 and PyPI voidrun 0.4.0, whose generated models come from the provider's OpenAPI. void-run.com docs could not be fetched and web search found nothing.
- **Sources:** <https://www.npmjs.com/package/@voidrun/sdk>, <https://pypi.org/project/voidrun/>, <https://void-run.com/docs/openapi/voidrun.yml>, <https://void-run.com/docs/llms.txt>

## Unknown

### nirvana

**unknown**, confidence low. Checked 2026-12-04.

- **Egress control:** unknown for sandboxes. Nirvana serves OpenSandbox's lifecycle API, whose schema has `networkPolicy`, but whether Nirvana's clusters run the egress sidecar is undocumented and unverified. Nirvana's own firewall rules that users create are ingress-only; VPC egress rules are platform-managed and only block abuse ports.
- **Granularity:** if networkPolicy works: as in OpenSandbox (FQDN, wildcard, IP, CIDR, TCP ports)
- **Limit to one host:** ?
- **Set where:** would be networkPolicy on POST /v1/sandboxes (unverified)
- **Egress field:** networkPolicy (unverified on Nirvana)
- **Enforced:** unknown (containers on per-customer NKS VM nodes)
- **Plan:** paid sandbox cluster
- **Native injection:** ?
- **Mechanism:** Credential Vault is unlikely: it postdates the OpenSandbox server v0.2.0 that Nirvana serves (OSEP-0012 was created 2026-05-28 and the vault API shipped in the 1.1.0/1.2.0 umbrella releases). Unverified.
- **Status:** unverified
- **CA and env:** Env is set at create (`env`). The CA can be written through execd /files/upload and installed with an exec (needs root in the image).
- **Adapter today:** src/providers/nirvana.ts uses opensandboxCompatible with extensions {nirvana.sandbox_cluster_id}, an image as the template, and no pause. No network option.
- **Adapter change:** Once the shared opensandbox body gains networkPolicy, probe Nirvana: create with networkPolicy {defaultAction:deny, egress:[allow proxy]} and check GET /sandboxes/{id}/networkpolicy and a blocked curl. Until verified, mark it C and warn.
- **Caveats:** docs.nirvanalabs.io isn't reachable from this session (DNS blocked by the session's network policy), and web search found nothing. Everything about egress is unverified.
- **Sources:** <https://docs.nirvanalabs.io/cloud/compute/agent-sandboxes/api-reference/index.md>, <https://www.npmjs.com/package/@nirvana-labs/nirvana>, <https://github.com/opensandbox-group/OpenSandbox/blob/main/specs/sandbox-lifecycle.yml>

### openci

**unknown**, confidence low. Checked 2026-12-04.

- **Egress control:** unknown: the openci repo (github.com/hushrun/openci) is private or not reachable from this session, so its API couldn't be checked
- **Granularity:** unknown
- **Limit to one host:** ?
- **Set where:** unknown
- **Enforced:** unknown. Per the adapter comment, workers run Firecracker microVMs, Docker+gVisor or Hyper-V on the user's own hardware, so the operator can enforce on the worker host.
- **Plan:** none (self-hosted)
- **Native injection:** ?
- **Mechanism:** unknown
- **Status:** unverified
- **CA and env:** Env is set at create (`env` in CreateSandboxRequest, as the adapter sends it). The CA can be written with PUT /v1/sandboxes/{id}/files and installed with an exec. Whether the exec user is root is unknown.
- **Adapter today:** src/providers/openci.ts: POST /v1/sandboxes {image, resources, timeout_seconds, env, metadata, wait:true}. It uses no network option.
- **Adapter change:** Check openci/pkg/api/api.go for a network or egress field. If there is one, pass {allow:[proxy]}. If there isn't, there are two options: (a) add one to openci, where each driver enforces it on the host (Firecracker: per-VM tap with nftables `iifname tap-<id> ip daddr != <proxy> drop`; Docker+gVisor: the --internal network design above; Hyper-V: a switch ACL); or (b) document an operator-level worker firewall that only lets sandbox interfaces reach the proxy. Until then, treat it as C and warn.
- **Caveats:** Nothing was verified. The add_repo tool answered: no access to hushrun/openci.
- **Sources:** <https://github.com/hushrun/openci>

### zipbox

**unknown**, confidence low. Checked 2026-12-04.

- **Egress control:** unknown
- **Granularity:** unknown
- **Limit to one host:** ?
- **Set where:** unknown
- **Egress field:** none known: the claim body the adapter uses is {name, tier}
- **Enforced:** unknown (Zipbox doesn't say how boxes are isolated)
- **Plan:** unknown
- **Native injection:** ?
- **Mechanism:** unknown
- **CA and env:** Create takes no env. The adapter writes env to a file that commands source. Files can be written through the per-box API, so a CA file is possible; root/update-ca-certificates is unverified.
- **Adapter today:** POST https://api.tribes.xyz/sandbox/identity/claim {name, tier} with an Idempotency-Key, then waits for readiness. Env goes to ENV_FILE via the box's file API. No network option.
- **Adapter change:** Nothing known to add. Treat as C (warn) until the docs show an egress control.
- **Caveats:** zipbox.ai (openapi.json, http-api.md, box-api.md) could not be reached, no npm package 'zipbox' is published (404), and web search returned nothing. Unverified. Default to C.
- **Sources:** <https://zipbox.ai/openapi.json>, <https://zipbox.ai/docs/http-api.md>, <https://zipbox.ai/docs/box-api.md>
