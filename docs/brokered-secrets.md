# Brokered secrets: keys that never enter the sandbox

A key in a sandbox's `env` is in the sandbox: anything running there, including the agent, can
read it and send it anywhere. A **brokered** secret is different. The sandbox gets a placeholder,
and the real value is added to outbound requests to the hosts you bind it to, outside the box.
Code in the sandbox can use the API as usual but never sees the key.

It is opt-in and per key. Put a key in `secrets` to broker it and leave it in `env` to inject it
as before. One sandbox can have both.

```ts
const sbx = await router.create({
  env: { DATABASE_URL: "op://Sandbox/Postgres/url" },                         // injected, as before
  secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential" } },      // brokered
});
```

```bash
sbr run --secret OPENAI_API_KEY=op://Sandbox/OpenAI/credential -- python3 agent.py
```

- [How it reaches the outside](#how-it-reaches-the-outside)
- [Protection levels](#protection-levels)
- [Bindings and presets](#bindings-and-presets)
- [Running a broker](#running-a-broker)
- [Docker: sealed](#docker-sealed)
- [Configuration](#configuration)
- [Surfaces](#surfaces)
- [What it does not do](#what-it-does-not-do)

## How it reaches the outside

For each provider, the router picks one of two ways per key:

- **Native.** The provider adds the header itself on the way out (E2B's egress rules, Vercel's
  network policy). The router sends the value with the create call; the box gets the placeholder.
  No broker is needed.
- **The router's gateway.** For every other provider: the router asks a **broker** for a grant
  for this sandbox, and points the service's SDK at the broker with its base-URL variable
  (`OPENAI_BASE_URL=https://broker/g/<grant>/OPENAI_API_KEY/v1`). The broker checks the grant,
  sets the header to the real value, forwards to the bound host over HTTPS, and swaps the value
  back to the placeholder in whatever the service answers. The grant ends when the sandbox is
  killed or its deadline passes, and moves with `setTimeout` and `resume`.

The broker resolves `op://` references itself, with its own 1Password sign-in and allow list, so
the value is never where the router runs either (unless `secrets.broker.resolve` is `"router"`).

## Protection levels

| Level | What the box holds | What still gets out |
|---|---|---|
| `injected` | the value (plain `env`) | everything |
| `brokered` | a placeholder and a grant URL | while the box lives, its code can use the grant from anywhere it can reach the broker |
| `sealed` | a placeholder and a grant URL | nothing: the box can reach the broker and nothing else |
| `native` | a placeholder | nothing that carries the key: the provider adds it only to the bound hosts |

A request with `secrets` accepts `brokered` or stronger by default
(`secrets.broker.minProtection`). Ask for more per request with `minSecretProtection`
(`--min-protection`): providers that can't give it are skipped with the reason, as with
`minIsolation`.

`sealed` means nothing the box holds can leave it except to the broker or to a host one of its
brokered secrets is bound to. What the box holds is its grant: the token in its gateway URLs, which
is also its password for the forward proxy. A box is `sealed` in one of two ways:

- **Behind the router's forward proxy** (an environment's network policy enforced there,
  docs/environments.md, "Network"): the provider locks the box's egress to the proxy, with DNS off
  in that lock (a resolver is a way out: a lookup of `<data>.attacker.example` reaches that
  domain's servers; set `dns: false` in the policy, the proxy resolves names), and the grant's
  policy, during setup and after, is `none` or allows only hosts the box's brokered secrets are
  bound to (exact names: a wildcard, an address or a range may be anyone's). The box is locked
  anyway, so this costs nothing and counts whether or not `sealed` was asked for. A lock only
  declared (`providers.<id>.network.declared: "egress-to-proxy"`) or proxy variables alone
  (`minEnforcement: "advisory"`) stay `brokered`: the router can't check them
  (`providers.<id>.secretProtection` says otherwise for a provider you vouch for).
- **Docker's relay** (below): asked for `sealed`, the box's only way out is a relay to the broker,
  plus Docker's egress proxy when a network policy needs one, which must then allow only bound hosts
  (or nothing). Asking is what seals here: a Docker box that isn't asked keeps its network.

Recorded checks count too (docs/environments.md, "Checking it"): while a provider's last network
check failed, neither path is `sealed` there; while its last `secrets` check failed (a box saw
something other than its placeholder), its brokered secrets count as `injected` until a later check
passes. `providers.<id>.secretProtection` still overrides both.

Anything else is `brokered`: an allowed host none of the box's secrets is bound to (at runtime or
during setup), `open` with a `deny` list, DNS left open in the lock. A request for `sealed` skips
the provider with the reason, naming what makes it brokered, for example "secret protection
brokered is weaker than sealed (its network policy lets the box reach more than the broker and its
secrets' hosts: pypi.org, through the router's proxy)". The provider's own `none` (the box reaches
nothing) is `sealed` too, and so is `open` with no `deny` list on Docker asked for `sealed`.

A bound host still sees what the box sends it, the grant included if the box puts it in a request:
that host is trusted with the key itself, and anything it publishes is "use is power" (below).

Each sandbox records what it got in its metadata: `sandboxrouting.secrets` (the names),
`sandboxrouting.secretProtection` (the weakest level among them) and `sandboxrouting.broker`.

## Bindings and presets

A binding says where a value may go and how:

| Field | Meaning |
|---|---|
| `ref` | `op://vault/item/field`. Or `value`, from the SDK only. |
| `preset` | a known service: fills the fields below. Optional when the variable is one the preset's SDKs read (`OPENAI_API_KEY` → `openai`). |
| `hosts` | hosts the value may be sent to; the first is where the gateway forwards |
| `header`, `format` | the header to set and its value, e.g. `Authorization` and `Bearer {value}` |
| `baseUrlEnv`, `baseUrlPath` | the variable that points the SDK at another base URL, and the path it expects after it (`/v1`) |
| `placeholder` | what the box's variable holds; default a random `sbr_ph_…` |

Built-in presets: `openai`, `anthropic`, `groq`, `huggingface` (gateway or native), and `gemini`,
`github` (native only: their SDKs have no base-URL variable). Add your own in
`secrets.broker.presets`:

```json
{ "secrets": { "broker": { "presets": {
  "internal": { "hosts": ["api.internal.example"], "baseUrlEnv": "INTERNAL_API_URL", "keyEnv": ["INTERNAL_TOKEN"] }
} } } }
```

`secrets.onepassword.autoBroker: true` moves a reference in `env` to `secrets` when its variable
is one a preset reads, so `--env OPENAI_API_KEY=op://…` is brokered without changing callers.
`secrets.onepassword.brokerOnly: true` refuses references in `env` and `envFrom` altogether.

## Running a broker

```bash
export SBR_BROKER_TOKEN=$(openssl rand -hex 24)   # the router uses it to ask for grants
sbr broker --port 7788 --host 0.0.0.0              # reads op:// with this machine's 1Password
```

and in the router's config:

```json
{ "secrets": { "broker": { "url": "https://broker.example.com" } } }
```

with the same `SBR_BROKER_TOKEN` in the router's environment. `adminUrl` is where the router asks
for grants when that differs from the URL sandboxes use (a private address). The broker's
`/v1/grants` admin API needs the token; `/g/…` needs a live grant. It logs one JSON line per
grant, request and revoke to stderr, never a value or a grant token.

A cloud sandbox reaches the broker over the internet, so a broker for cloud providers needs a
public HTTPS address (a reverse proxy in front of `sbr broker`, with `--public-url`). Grants live
in the broker's memory: restarting it ends every grant.

In the SDK, `new Broker({ adminToken })` with `LocalBrokerClient` runs one in the same process,
and `HttpBrokerClient` talks to one elsewhere.

### The forward proxy

`sbr broker` also runs a forward proxy on the same port (the first byte of a connection says which:
a TLS handshake, SOCKS5, or plain HTTP). It serves a box whose environment's network policy the
router enforces (docs/environments.md, "Network": "The router's forward proxy"):

- **HTTPS proxy**: `HTTPS_PROXY=https://sbr:<grant>@broker.example.com:8443`. TLS to the proxy, then
  `CONNECT host:port`, or an absolute-URI request for plain HTTP; the grant is the password in
  `Proxy-Authorization: Basic` (or `Bearer <grant>`). `http://` to the proxy works too.
- **SOCKS5**: username and password (RFC 1929), the grant as the password; CONNECT only.
- **Policy**: each grant may carry a network policy (`network` in `POST /v1/grants`, replaced with
  `PATCH /v1/grants/:id {"network": …}`; `proxy: true` asks for one with no secrets). The proxy
  resolves names itself, pins the address it checked, refuses private, loopback, link-local and
  metadata addresses unless the policy names them, and answers 407 without a live grant and 403
  (`x-sbr-egress: denied`) for a destination the policy doesn't allow.
- **Secrets inside TLS**: a `CONNECT` on 443 to a host one of the grant's secrets is bound to is
  intercepted with a certificate the broker's CA mints for that name, and the secret's header is
  added and its value scrubbed from the answer, as on the gateway. Any other tunnel passes
  untouched. HTTP/1.1 only inside an intercepted tunnel, and a request there must give a path: an
  absolute URI (`GET https://other.example/ HTTP/1.1`) is refused with 400, since a server or CDN in
  front of the bound host may route by its authority, with the key attached. `Proxy-Authorization`
  never goes upstream, on any path.
- **Reading a credential back**: `GET /v1/grants/:id/credential` (admin token) answers a live
  grant's token, for a grant made with `readable: true`; 404 once it is revoked, 410 past its
  deadline, 409 if it wasn't made readable. Each read and refusal is an audit line, never the token.
  The router asks for it only to rebuild a reconnected box's variables (below).
- **The CA**: an ECDSA P-256 CA made on first start and kept in `--ca-dir` (default
  `$SBR_HOME/broker-ca`: `ca.crt`, and `ca.key` mode 0600). Only `ca.crt` goes in boxes; the router
  fetches it from `GET /v1/capabilities` (admin token), which also says where the proxy is.
- **Flags**: `--proxy-url <url>` (where boxes reach the proxy; default `https://<host>:<port>`),
  `--ca-dir <dir>`, `--no-forward-proxy` (the gateway only). Each tunnel, refusal and intercepted
  request is an audit line (grant id, target, action; never a header, a value or a token).

The router uses it when its config says where boxes reach it:

```json
{ "secrets": { "broker": { "url": "https://broker.example.com", "proxyUrl": "https://broker.example.com:8443", "proxyAddresses": ["203.0.113.10"] } } }
```

`proxyAddresses` are the proxy's static addresses, for providers whose egress allowlist takes
addresses only. A cloud box reaches the proxy over the internet, so it needs a public address that
passes raw TCP (a VM or an L4 load balancer; not an HTTP-only front end such as Cloud Run).

## Reconnecting to a box that takes its variables per command

About ten providers take no variables at create (`envAtCreate: false`); the router sends the
create's variables with every command instead. The ones that carry the grant (the gateway base
URLs, the proxy URL with its password) are in the creating process's memory only: the record keeps
them with the token written as `{grant}` (`SandboxRecord.execEnv.grant`, beside the placeholders and
the proxy's CA paths), never the token. Their grant is made `readable`, and a process that connects
later (`router.connect(id)`, `sbr exec` from another shell, a restarted `sbr serve`, the hosted
router's next request) reads the token from the broker once (`BrokerClient.credential`) and fills it
in, then keeps the result in memory.

When it can't (the grant was revoked or has expired, the broker can't be reached, or it can't read
a credential back), commands still run, without those variables: a request through them fails
(the proxy isn't set, or the base URL is the SDK's default and the placeholder gets a 401), and the
key never leaks. `connect` says so in `Sandbox.warnings` (naming the variables and why), the
process prints one warning per box, and `router.grantProblem(id)` gives the reason. A broker that
couldn't be reached is asked again after 30 seconds; a refusal stands. A REST caller gets the same
text in the sandbox object's optional `warnings` (on `GET /v1/sandboxes/{id}`, `timeout`, `pause` and
`resume`; [rest.md](rest.md), present only when there is one), and `connectRouter().connect(id)`
puts it in the handle's `warnings` and prints one process warning, as a local `connect` does; the
hosted router answers the same. MCP callers don't get it yet; the server logs it.

## On the hosted router

The hosted router (mcp.sandboxrouting.com) has a broker of its own at broker.sandboxrouting.com,
so `secrets` works there with nothing to run. E2B injects natively; the other providers in the
hosted catalog go through the gateway, for services whose SDKs read a base-URL variable (not
`gemini` or `github`). Callers send references only, and the broker reads them with
the 1Password connection saved on the account (the Provider keys page). A token sent in the
`X-1Password-Token` header is used for that one request and never kept, so it can't carry a
brokered secret: the create fails and says so. The hosted broker has no forward proxy: Cloud Run's
front end passes neither `CONNECT` nor raw TCP, so network limits on the hosted router come only
from providers that enforce them (the router's proxy path is skipped with that reason).

When the sandbox is made, the router checks each reference against the saved connection, so one it
can't read fails the create instead of the sandbox's later requests. The grant holds the
references and a hash of the sandbox's token, never a value, and each request re-checks what it
stands on. Every request builds its own router, so a box on a provider that takes its variables per
command has its grant made readable: the token is sealed beside its hash (migration 0011, the same
KMS key as saved provider keys, bound to the account, the sandbox and the hash), and a later
request reads it back by the sandbox's id within the account (`HostedBrokerClient.credential`,
one log line per read), refused once the grant is revoked or expired. The key stops working at once when any of these happens:

- the sandbox is killed, or passes its deadline,
- the router key that made it is revoked, or the account is disabled,
- the reference is taken out of the account's `secrets.onepassword.allow`,
- the saved 1Password connection is removed or can no longer read it.

A key rotated in 1Password reaches running sandboxes within 15 minutes. The router's sweep
revokes grants whose sandbox ended without a revoke, and deletes them a week later. The broker
logs one line per request (account, sandbox, variable, host, method, path, status), never a header
or a body. Self-hosting the same pair: the `router` and `broker` profiles in
`deploy/docker-compose.yml`.

## Docker: sealed

Asked for `sealed`, the Docker adapter puts the box on its own internal network with no address on
the host: it can reach neither the internet nor this machine's services. The only other member is
a relay (`alpine/socat`, or `providers.docker.options.relayImage`) that forwards one port to the
broker, under the broker's name (`sbr-broker` for a broker on this machine). The box also loses
`NET_RAW` and `NET_ADMIN` and runs with `no-new-privileges`. The relay and network go with the box.
Docker's resolver on an internal network doesn't forward outside names, so DNS is no way out. With
a network policy, Docker's egress proxy joins the network too; the box stays `sealed` only while
that policy allows nothing but hosts its secrets are bound to, and the proxy looks up only names an
entry could allow (a name nothing covers is refused before any lookup).

A broker on the same machine must listen where containers reach it (`--host 0.0.0.0` or the
`docker0` address), not on 127.0.0.1 alone. Published ports (`needs: ["ports"]`) don't work on a
sealed box.

## Configuration

```jsonc
{
  "secrets": {
    "onepassword": { "allow": ["op://Sandbox/*"], "autoBroker": false, "brokerOnly": false },
    "broker": {
      "url": "https://broker.example.com",   // as sandboxes reach it; SBR_BROKER_TOKEN holds its admin token
      "adminUrl": "http://10.0.0.5:7788",     // optional
      "minProtection": "brokered",            // brokered | sealed | native
      "nativeInjection": true,                // let providers that inject do it
      "resolve": "broker",                    // or "router": the router reads op:// and sends values
      "presets": {},
      "proxyUrl": "https://broker.example.com:8443",  // the broker's forward proxy, as sandboxes reach it
      "proxyAddresses": ["203.0.113.10"]      // its static addresses, for address-only providers
    }
  },
  "providers": { "someprovider": { "secretProtection": "sealed" } }  // you lock its egress yourself
}
```

References in `secrets` go through the same `secrets.onepassword.allow` list as references in
`env`, checked by the router before anything is made and again by the broker.

## Surfaces

- **SDK:** `secrets` and `minSecretProtection` on `create`. `value` instead of `ref` works here only.
- **CLI:** `--secret NAME[:preset]=op://…` (repeatable), `--min-protection <level>`, `sbr broker`
  (`--proxy-url`, `--ca-dir`, `--no-forward-proxy`).
- **REST and MCP:** `secrets` (references only: a `value` is refused) and `minSecretProtection` on
  create.

## What it does not do

- **It doesn't stop the box from using the key while it lives.** It stops the key from leaving
  with the box. Bind keys that can do only what the sandbox must do.
- **`brokered` is not `sealed`.** Without an egress lock the grant URL works from anywhere that
  can reach the broker until the sandbox ends. Use `sealed` or `native` when that matters.
- **Only HTTP header auth through the service's SDK.** The gateway needs a base-URL variable; a
  client that ignores it, or signs requests (AWS SigV4), needs native injection or isn't covered.
- **Scrubbing is a seatbelt.** Responses are scrubbed of the exact value; an encoded or split copy
  gets through. Compressed responses are avoided by asking for none.
- **Native injection is per provider.** Today: E2B and Vercel, from their published API shapes;
  see [brokered-secrets-providers.md](brokered-secrets-providers.md) for the rest and
  [brokered-secrets-plan.md](brokered-secrets-plan.md) for what comes next.
- **A bound service can carry anything out.** A sealed box reaches its bound hosts with the real
  key: whatever that service lets the key publish (a gist, a file, a message), the box can publish,
  its grant included. Sealing confines the broker's credential to the broker and those hosts; it
  doesn't make the key harmless.
