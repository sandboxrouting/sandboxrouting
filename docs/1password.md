# Secrets from 1Password

Anywhere sandboxrouting takes a secret, you can give it a **1Password secret reference** instead
of the value: `op://<vault>/<item>[/<section>]/<field>`. This works for a provider's API key and
for the env you give a sandbox or a command. The router reads the value at the last moment and
gives it to the provider as that env or that key. The ledger, job specs, the dashboard and
reports keep the reference, and the value is not put in the model's prompt. It does go into the
sandbox, where the code there can read it. Read [Security](#security) before you point an agent
at this.

```bash
export E2B_API_KEY="op://Sandbox/E2B/credential"         # a provider key, kept in 1Password
sbr run --env OPENAI_API_KEY=op://Sandbox/OpenAI/credential -- python3 agent.py
```

- [Security](#security)
- [A vault and a service account](#a-vault-and-a-service-account)
- [How it reads 1Password](#how-it-reads-1password)
- [Provider keys](#provider-keys)
- [Secrets into sandboxes](#secrets-into-sandboxes)
- [Agents (MCP)](#agents-mcp)
- [The hosted router](#the-hosted-router)
- [Limits worth knowing](#limits-worth-knowing)
- [Without any of this: `op run`](#without-any-of-this-op-run)

## Security

A reference keeps a value out of the model's prompt, the ledger, logs and reports. It does not
keep the value out of the sandbox.

**The sandbox can read what was resolved.** The router turns `op://…` into plaintext immediately
before the provider call and puts that plaintext in the sandbox's environment (or the command's,
or a job step's). Anything running in the box, including the agent, can read it: `printenv`, a
file, an outbound request. Keys in that vault should be able to do only what the sandbox must do.
A key that can spend money, read your mail, or administer a cloud account does not belong there.
To keep a key out of the box, broker it instead: `secrets` in place of `env` (`--secret` in
place of `--env`) gives the box a placeholder, and the value is added to requests to the bound
hosts outside it. See [brokered-secrets.md](brokered-secrets.md).

**Without `allow`, an agent can ask for anything the sign-in can read.** `secrets.onepassword.allow`
is a list of patterns, for example `["op://Sandbox/*"]`. `*` matches anything and the match
ignores case. A 1Password Environment is `env:<id>`. If `allow` is not set, it does not mean "no
secrets". It means every reference this 1Password sign-in can read:

1. Something the agent reads (a README, a web page, a commit message, a ticket) tells it to pass
   `op://Private/Bank/password` in `env` on `create_sandbox`, `run_command` or `run_job`.
2. The router resolves it. The plaintext is now an environment variable in the sandbox.
3. The agent reads that variable and sends it out. Replacing the value with `***` in command
   output does not stop this. The agent can base64 the value, print it in pieces, or write it to
   a file and read the file back. Masking is a seatbelt, not a boundary. Values shorter than 8
   characters are not masked at all.

Provider keys you set yourself (`E2B_API_KEY=op://…` in the environment of the process that runs
the router) are not filtered by `allow`. They come from whoever runs the router, not from the agent.

The MCP server (local `sbr mcp`, and `/mcp` on the hosted router) warns once when an agent asks
for a reference and `allow` is unset, and then still resolves it, so a setup that already works
keeps working. The warning goes to the router's stderr, not back to the model. On the hosted
router the same connection is kept for 15 minutes, and the warning is not repeated while it is.
`secrets.onepassword.requireAllow: true` refuses every caller-supplied reference (the SDK, the
CLI, REST and MCP) until `allow` is set. It changes nothing while `allow` is set. If `allow` is
later removed, the router refuses instead of opening up. The SDK, the CLI and `sbr serve` do not
warn on their own: a program you wrote that passes a reference is you, and the router cannot see
that an agent drove that program. Set `requireAllow` when that is a concern. On the hosted
router, `list_secret_refs` without `allow` still lists every vault the token can see (names and
references, not values). `requireAllow` stops those references being resolved into a sandbox;
`allow` narrows the list as well.

A reference outside `allow` is refused before 1Password is asked.

Recommended:

```jsonc
{
  "secrets": {
    "onepassword": {
      "allow": ["op://Sandbox/*"],
      "requireAllow": true
    }
  }
}
```

## A vault and a service account

Give the router a 1Password sign-in that can read one vault and nothing else. Then a prompt
injection can only reach what you put in that vault, and only if `allow` permits it.

1. **Create a vault for sandboxes.** In the 1Password apps, create a vault and name it `Sandbox`.
   Do not use a built-in Personal, Private or Employee vault, or the default Shared vault: a
   service account cannot be granted access to those. Put in `Sandbox` only the keys a sandbox
   should have, each scoped as narrowly as the provider allows (a key that can call one API, not
   your personal token).

2. **Create a service account with read-only access to that vault only.** A service account is a
   token for scripts and servers. It does not need a person to approve a prompt. Its permissions
   cannot be changed later: a different vault or a different permission means a new service account,
   and revoking the old token.
   - On [1Password.com](https://developer.1password.com/docs/service-accounts/get-started): Developer,
     then Directory, then Other under Infrastructure Secrets Management, then Create a Service
     Account. Name it (for example `sandboxrouting`). Leave creating vaults off. Grant `Sandbox`
     only, and set that vault's permission to read items (the settings icon next to the vault).
     Do not grant other vaults or Environments.
   - Or with the [1Password CLI](https://developer.1password.com/docs/cli/get-started) 2.18.0 or
     later, signed in as a person who may create service accounts:

     ```bash
     op service-account create sandboxrouting --vault 'Sandbox:read_items'
     ```

   The token starts with `ops_` and is shown once. Save it in 1Password. Treat it like a password;
   don't leave it in a shell history or a repo.

3. **Wire it up on your own machine.** The router reads `OP_SERVICE_ACCOUNT_TOKEN`.
   - **CLI** (the default, `"via": "auto"`, and what you want on a laptop if you are not installing
     the SDK). `op` uses the token and does not ask the desktop app to unlock:

     ```bash
     export OP_SERVICE_ACCOUNT_TOKEN='ops_…'
     op user get --me    # Type: SERVICE_ACCOUNT
     ```

   - **SDK** (servers and CI, where nobody is there to approve a prompt). The package is optional:

     ```bash
     npm install @1password/sdk
     export OP_SERVICE_ACCOUNT_TOKEN='ops_…'
     ```

     `"via": "sdk"` forces the SDK. `"via": "auto"` uses the SDK when the token is set and
     `@1password/sdk` is installed, and the CLI otherwise.

   Put the allow list where the router reads config (`./sandboxrouting.json`, else
   `~/.sandboxrouting/config.json`, or `SBR_CONFIG`):

   ```jsonc
   {
     "secrets": {
       "onepassword": { "allow": ["op://Sandbox/*"], "requireAllow": true }
     }
   }
   ```

4. **Wire it up on the hosted router.** The hosted router cannot run `op` or use your desktop app.
   - Paste the token on the dashboard's **Provider keys** page under **1Password**, or call the
     `connect_1password` MCP tool with an admin key. The tool checks the token with 1Password
     before saving it. The token is sealed the same way as a provider key.
   - In the account's routing config, set `secrets.onepassword.allow` to `["op://Sandbox/*"]`
     and, if you want the hard stop, `secrets.onepassword.requireAllow` to `true`. The hosted
     config accepts those two and `secrets.mask`. It refuses `via`, `account`, `cliPath` and
     `cacheTtlSec`: the connection saved on the Provider keys page is how it reaches 1Password.
   - A client can instead send the token on each request in the `X-1Password-Token` header. That
     token is used for that request only, wins over a saved one, and is never stored. `allow`
     still applies. The catch is that the token then sits in the MCP client's config, which the
     agent may be able to read.

5. **Rate limits.** Service accounts are limited per token per hour and, separately, per
   1Password account per day (every service account in the account shares the daily cap). Some
   CLI commands count as more than one request. [1Password's service account rate limits](https://developer.1password.com/docs/service-accounts/rate-limits)
   currently list:

   | | Read / hour, per token | Write / hour, per token | Read and write / day, per account |
   |---|---|---|---|
   | 1Password Business | 10,000 | 1,000 | 50,000 |
   | 1Password Teams | 1,000 | 100 | 5,000 |
   | 1Password and 1Password Families | 1,000 | 100 | 1,000 |

   The router only reads. The hourly read cap and the daily cap are the ones that apply to it;
   the daily cap counts writes from other service accounts in the same 1Password account too.
   Check that page for the current figures. `op service-account ratelimit` prints what this token
   has left. The router's cache (10 minutes locally, 15 on the hosted router) keeps ordinary use
   under those caps. A burst of new references, or many router processes each with a cold cache,
   can still hit them: you'll see `rate_limit` marks and errors that name 1Password.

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
      "allow": ["op://Sandbox/*", "env:abc123"], // what a caller may pull into a sandbox; see Security
      "requireAllow": true             // refuse caller references while allow is unset
    },
    "mask": true                      // replace resolved values with *** in command output
  }
}
```

Use a vault that holds only what sandboxes may see, and a service account that can read only that
vault. The steps are in [A vault and a service account](#a-vault-and-a-service-account).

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
  reference your sign-in can read: an MCP client is warned once and then still resolved, and
  `requireAllow: true` refuses every caller (SDK, CLI, REST, MCP) until `allow` is set. **Set
  `allow` whenever someone other than you can call the router**: an agent that may be
  prompt-injected, or `sbr serve` with other clients. A reference outside the list is refused
  before 1Password is asked. See [Security](#security).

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

with `"secrets": { "onepassword": { "allow": ["op://Sandbox/*"], "requireAllow": true } }` in
`~/.sandboxrouting/config.json`. Without `allow`, the MCP server warns once on stderr and still
resolves any reference the sign-in can read. The agent then calls, for example,
`run_command { id, command: "python3 eval.py", env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } }`.

## The hosted router

The hosted router can't run `op` or ask your desktop app, so it reads 1Password with a
**service-account token**:

1. In 1Password, make a [service account](https://developer.1password.com/docs/service-accounts/get-started)
   with read access to one vault, as in [A vault and a service account](#a-vault-and-a-service-account).
   Its token starts with `ops_`.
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

The hosted routing config takes `secrets.onepassword.allow`, `secrets.onepassword.requireAllow`
and `secrets.mask`. It refuses the settings that say how to reach 1Password (`via`, `account`,
`cliPath`, `cacheTtlSec`).

## Limits worth knowing

- **Rate limits.** The figures, and what to do when you hit them, are in
  [A vault and a service account](#a-vault-and-a-service-account). The caches above (10 minutes
  locally, 15 on the hosted router) keep normal use under them. A burst of new references, or
  many router processes each with a cold cache, can still hit them: you'll see `rate_limit` marks
  and errors that name 1Password.
- **A sandbox can read its own env.** [Security](#security) is the consequence: the value is in
  the box, masking does not stop it leaving, and an unset `allow` lets an agent choose the
  reference.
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
