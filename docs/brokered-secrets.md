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
`minIsolation`. Asking for `sealed` is also what seals: a Docker box that isn't asked to be
sealed keeps its network and counts as `brokered`.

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

## On the hosted router

The hosted router (mcp.sandboxrouting.com) has a broker of its own at broker.sandboxrouting.com,
so `secrets` works there with nothing to run. E2B injects natively; the other providers in the
hosted catalog go through the gateway, for services whose SDKs read a base-URL variable (not
`gemini` or `github`). Callers send references only, and the broker reads them with
the 1Password connection saved on the account (the Provider keys page). A token sent in the
`X-1Password-Token` header is used for that one request and never kept, so it can't carry a
brokered secret: the create fails and says so.

When the sandbox is made, the router checks each reference against the saved connection, so one it
can't read fails the create instead of the sandbox's later requests. The grant holds the
references and a hash of the sandbox's token, never a value, and each request re-checks what it
stands on. The key stops working at once when any of these happens:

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
      "presets": {}
    }
  },
  "providers": { "someprovider": { "secretProtection": "sealed" } }  // you lock its egress yourself
}
```

References in `secrets` go through the same `secrets.onepassword.allow` list as references in
`env`, checked by the router before anything is made and again by the broker.

## Surfaces

- **SDK:** `secrets` and `minSecretProtection` on `create`. `value` instead of `ref` works here only.
- **CLI:** `--secret NAME[:preset]=op://…` (repeatable), `--min-protection <level>`, `sbr broker`.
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
  [brokered-secrets-plan.md](brokered-secrets-plan.md) for what comes next (a forwarding proxy
  with a CA, egress locks on more providers).
