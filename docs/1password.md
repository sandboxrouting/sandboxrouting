# Secrets from 1Password

Anywhere sandboxrouting takes a secret, you can give it a **1Password secret reference** instead
of the value: `op://<vault>/<item>[/<section>]/<field>`. This works for a provider's API key and
for the env you give a sandbox or a command. The router reads the value at the last moment, hands
it to the provider and nothing else, and forgets it. The ledger, job specs, the dashboard and
reports keep the reference. An agent only ever handles the reference, so the value never passes
through the model.

```bash
export E2B_API_KEY="op://Sandbox/E2B/credential"         # a provider key, kept in 1Password
sbr run --env OPENAI_API_KEY=op://Sandbox/OpenAI/credential -- python3 agent.py
```

- [How it reads 1Password](#how-it-reads-1password)
- [Provider keys](#provider-keys)
- [Secrets into sandboxes](#secrets-into-sandboxes)
- [Agents (MCP)](#agents-mcp)
- [The hosted router](#the-hosted-router)
- [Limits worth knowing](#limits-worth-knowing)
- [Without any of this: `op run`](#without-any-of-this-op-run)

## How it reads 1Password

On your own machine (the SDK, `sbr`, `sbr serve` and `sbr mcp`) there are two ways to read
1Password. With the default, `"via": "auto"`, the router picks one:

| | When | Signs in with |
|---|---|---|
| **1Password CLI** (`op`) | the default | whatever `op` already uses: the desktop app's unlock (Touch ID, Windows Hello), `op signin`, or `OP_SERVICE_ACCOUNT_TOKEN` |
| **1Password SDK** (`npm install @1password/sdk`) | `OP_SERVICE_ACCOUNT_TOKEN` is set and the SDK is installed, or `"via": "sdk"` | a service-account token, or the desktop app with `"account"` |

Use the CLI on a laptop. Use the SDK and a [service account](https://developer.1password.com/docs/service-accounts/)
on servers and in CI, where nobody is there to approve a prompt. The SDK is an optional peer
dependency (a WASM build, about 14 MB), so it is installed only if you ask for it.

Many references are read in one go: one `op inject`, or one SDK call. Values are kept in memory
for `cacheTtlSec` (10 minutes by default), so a busy router doesn't hit 1Password's rate limits.

```jsonc
// sandboxrouting.json
{
  "secrets": {
    "onepassword": {
      "via": "auto",                  // "cli" | "sdk" | "auto"
      "account": "my.1password.com",  // optional: --account for op, or the desktop app for the SDK
      "cliPath": "/usr/local/bin/op", // optional: default `op` on PATH
      "cacheTtlSec": 600,
      "allow": ["op://Sandbox/*", "env:abc123"] // optional, see below
    },
    "mask": true                      // replace resolved values with *** in command output
  }
}
```

Make a vault for what sandboxes may use (say `Sandbox`). If you use a service account, give it
read access to that vault only.

## Provider keys

Set a provider's variable to a reference, in your shell, a `.env`, or the MCP client's `env`:

```bash
export E2B_API_KEY="op://Sandbox/E2B/credential"
export DAYTONA_API_KEY="op://Sandbox/Daytona/credential"
```

- Planning (`sbr route`, `sbr providers`) never reads 1Password. A reference counts as a key
  being set.
- The key is read the first time that provider is about to be called, and reused for the cache's
  TTL.
- If a key can't be read (no such item, not signed in, a revoked token), the provider is marked
  `auth`, with the reason, and routing moves on to the next provider, as it would for a bad key.
  A 1Password rate limit marks it `rate_limit` instead. `sbr reset <provider>` clears the mark
  once you've fixed it.
- `allow` doesn't apply here: these references come from whoever runs the router, not from a
  caller.

## Secrets into sandboxes

A sandbox's `env`, a command's `env`, a job's `env` and a step's `env` all take references:

```ts
const sbx = await router.create({
  env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential", MODE: "test" },
  envFrom: [{ onepassword: { environment: "abc123" } }], // every variable of a 1Password Environment
});
await sbx.commands.run("git push", { env: { GITHUB_TOKEN: "op://Sandbox/GitHub/token" } });
await router.jobs.run({ steps: [{ run: "make deploy" }], env: { FLY_API_TOKEN: "op://Sandbox/Fly/credential" } });
```

```bash
sbr create --env OPENAI_API_KEY=op://Sandbox/OpenAI/credential --env-from abc123
sbr exec "$id" --env GITHUB_TOKEN=op://Sandbox/GitHub/token -- git push
```

- **Only the provider sees the value.** The router resolves a sandbox's references once, before
  trying providers, and a command's just before the call. A reference that can't be read fails
  the request (`invalid`, or `rate_limit`) without trying other providers or marking any: the
  request is what's wrong.
- **Jobs keep references.** A job spec is stored in the ledger as you wrote it, so it keeps the
  reference, never the value. Every box the job moves to reads it again, which also picks up a
  key rotated mid-job. (A literal value in a job's env is stored as given, in a ledger file only
  you can read. Prefer references.)
- **`envFrom`** loads a [1Password Environment](https://developer.1password.com/docs/environments).
  `env` overrides its variables. It needs the SDK: the CLI resolver can't read Environments.
- **Masking.** Every value resolved in this router is replaced with `***` in what commands
  print: `stdout`, `stderr`, streamed chunks, job step output and MCP `read_file`. Values shorter
  than 8 characters aren't masked. Masking is a seatbelt, not a boundary: base64, a value split
  across stream chunks, or a file read through the SDK gets through. Set `"mask": false` to turn
  it off.
- **`allow`** limits which references a caller may pull into a sandbox. `*` matches anything and
  the match ignores case; a 1Password Environment is `env:<id>`. Unset, a caller may ask for any
  reference your sign-in can read. **Set it whenever someone other than you can call the router**:
  an agent that may be prompt-injected, or `sbr serve` with other clients. A reference outside it
  is refused before 1Password is asked.

## Agents (MCP)

`create_sandbox`, `run_command` and `run_job` describe their `env` as "pass a 1Password reference
instead of the value". `list_secret_refs` lets the agent find references without seeing a value:

- no arguments: the vaults it may use;
- `vault`: that vault's items;
- `vault` and `item`: the item's fields, each with its `op://` reference.

It lists only what `allow` lets callers use, and it needs `allow` to be set. The same listing is
`GET /v1/secrets[?vault=&item=]` on `sbr serve`, and `sbr secrets [vault] [item]`.

```bash
claude mcp add sandboxes \
  -e E2B_API_KEY=op://Sandbox/E2B/credential \
  -- npx -y sandboxrouting mcp
```

with `"secrets": { "onepassword": { "allow": ["op://Sandbox/*"] } }` in
`~/.sandboxrouting/config.json`. The agent then calls, for example,
`run_command { id, command: "python3 eval.py", env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } }`.

## The hosted router

The hosted router can't run `op` or ask your desktop app, so it reads 1Password with a
**service-account token**:

1. In 1Password, make a [service account](https://developer.1password.com/docs/service-accounts/get-started)
   with read access to one vault. Its token starts with `ops_`.
2. On the dashboard's **Provider keys** page, paste it under **1Password**. You can also use the
   `connect_1password` MCP tool with an admin key, which checks the token with 1Password before
   saving it.
3. Save provider keys as references (`op://Sandbox/E2B/credential`). The page shows a reference
   in full, since it says where the key is, not what it is.
4. Agents can put references in a sandbox's `env` and use `list_secret_refs`. On the hosted
   router it lists what the token can see; `allow` in your routing config narrows that.

What it stores: the token, sealed like a provider key (envelope encryption, Cloud KMS on the hosted
service). It never stores your provider keys, or anything a reference resolves to. Revoke the token
in 1Password and the hosted router can't read anything more, with no step on our side. To change
keys, edit them in 1Password: the hosted router uses the new value within 15 minutes.

**Header only, nothing stored.** A client can send its token with each request instead, in the
`X-1Password-Token` header on `/mcp` and `/v1`. That token is used for that request only, wins
over a saved one, and is never written down. The catch is that it then sits in your MCP client's
config.

```json
{
  "mcpServers": {
    "sandboxes": {
      "type": "http",
      "url": "https://router.example/mcp",
      "headers": { "Authorization": "Bearer sbrk_…", "X-1Password-Token": "ops_…" }
    }
  }
}
```

The hosted routing config takes `secrets.onepassword.allow` and `secrets.mask`. It refuses the
settings that say how to reach 1Password (`via`, `account`, `cliPath`, `cacheTtlSec`).

## Limits worth knowing

- **Rate limits.** Service-account tokens are limited per hour (about 1,000 reads on Teams and
  personal plans, 10,000 on Business) and per account per day (about 1,000 requests on personal
  plans, 5,000 on Teams, 50,000 on Business). Check them at
  <https://developer.1password.com/docs/service-accounts/rate-limits>. The caches above keep
  normal use well under that. A burst of new references, or many router processes each with a
  cold cache, can still hit them: you'll see `rate_limit` marks and errors that name 1Password.
- **A sandbox can read its own env.** Whatever you put in a sandbox, code running there,
  including the agent, can read. References keep values out of the model's context, our storage
  and our logs. They don't hide the value from the box. Give sandboxes keys scoped to what they
  must do.
- **Some providers ignore `env` at create.** A few adapters don't pass a sandbox's `env` to the
  provider. Pass it per command with `run_command`'s `env` there.

## Without any of this: `op run`

`op run` resolves references in your environment before starting a process. That works with every
version of sandboxrouting, and keeps 1Password entirely out of the router:

```bash
# .env:  E2B_API_KEY=op://Sandbox/E2B/credential
op run --env-file .env -- sbr serve
claude mcp add sandboxes -- op run --env-file "$HOME/.sandboxrouting/.env" -- npx -y sandboxrouting mcp
```

The difference: with `op run` the router holds plain values from the start, and a sandbox's env
can't hold references.
