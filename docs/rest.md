# The REST API's contract

`sbr serve` answers HTTP on `/v1`. This page is the contract for the calls a client outside this repository
depends on: the sandbox calls a code hub makes to run a pipeline job (`docs/hub-pipelines-plan.md`, section 1),
plus reading one sandbox, changing its timeout and the streamed form of exec.

`test/rest-contract.test.ts` holds the server to it. It calls the server with plain `fetch`, checks the exact
keys and types of every body below, and runs every example on this page as written. The examples come from that
test's fake provider (id `fake`, gVisor isolation, any image); with real providers the values differ, the shapes
do not.

The other routes (`/v1/providers`, `/v1/route`, `/v1/strategies`, `/v1/secrets`, files list and read, `url`,
`pause`, `resume`, `move`, `/v1/jobs`, `/v1/sweep`, and the environment routes `GET /v1/environments`,
`GET /v1/environments/{name}[?version=]`, `POST /v1/environments/{name}/plan`, `PUT /v1/environments/{name}`,
`DELETE /v1/environments/{name}`, `GET /v1/environments/{name}/draft`, `POST /v1/environments/{name}/promote`,
`GET /v1/environments/{ref}/builds`, `POST /v1/environments/{ref}/prepare`, `GET /v1/environments/checks` and
`POST /v1/environments/{ref}/check`, and `POST /v1/sandboxes/{id}/network`,
which switches a running sandbox's network) are listed at the top of `src/server/http.ts` and are not part of this
contract. The environment routes are described in [environments.md](environments.md#rest); their writes (`PUT`,
`DELETE`, `promote`) and `check` (which makes a box per provider and records what it found) answer `405` unless
the server's config sets `environments.restWrites` (the hosted router takes the writes from admin keys, `403` for a
router key, and queues `prepare` without `wait`; it runs `check` for admin keys, and for router keys only when the
account's config sets `environments.mcp.mayCheck`, on at most 3 of its catalog's providers per call); without it, a network
switch that would widen a sandbox is `400`. `POST /v1/route` checks its body as a create does (an
`environment` object or a key in the router's metadata namespace is `400`).

## What is stable

**Stable** means a client in another repository is built on it. A change to a stable part needs the hub's owner
to agree first (`AGENTS.md`), and the test fails until this page and the server agree again. Stable:

- the bearer rule and its 401;
- the error body and the table of statuses;
- `POST /v1/sandboxes` with `Idempotency-Key`: the request fields marked stable, and every answer listed for it;
- `PUT /v1/sandboxes/{id}/files`, `POST /v1/sandboxes/{id}/exec` (plain JSON), `DELETE /v1/sandboxes/{id}` and
  `GET /v1/sandboxes` with its `all=1` and `metadata.<key>=<value>` filters, with the answers listed for them;
- the sandbox object's keys marked stable.

Anything this page does not mark stable may change: new keys may appear in any response, so a client must ignore
keys it doesn't know. `GET /v1/sandboxes/{id}`, `POST /v1/sandboxes/{id}/timeout` and the streamed exec are
documented and tested, but not stable: no client depends on them yet.

## Common rules

### The bearer token

When the server has a token (`serverToken` in config, or `SBR_SERVER_TOKEN`), every request must carry
`Authorization: Bearer <token>`. A missing or wrong token gets `401` with the body `{"error": "unauthorized"}`,
before the route is looked at. Without a token configured, the server takes every request: run it so only the
hub's network reaches it.

```http
GET /v1/sandboxes
```

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json

{"error": "unauthorized"}
```

The hosted router answers a bad key with `401` and a longer `error` (and `WWW-Authenticate`), and a key of the
wrong kind with `403`; both bodies are `{error}`.

### Bodies

Requests and responses are JSON (`Content-Type: application/json`), except a file's bytes (`PUT .../files`) and
the streamed exec. An empty request body counts as `{}`. A request body may be at most **64 MiB** here, and
**32 MiB** behind the hosted router; a larger one gets `413` with `{"error": "body too large"}`. A body that is
not JSON gets `400` with `{"error": "body is not JSON"}`.

### Errors

Every error is a JSON object with an `error` string. The other keys depend on where the error came from:

| Key | Type | Present |
| --- | --- | --- |
| `error` | string | always: a message for people, not for matching |
| `kind` | string | when the router classified the error (the table below) |
| `provider` | string | when the error came from a provider: its id |
| `attempts` | array of attempt | only on the `503` for a create no provider could take |

A body with only `error` is a request the server turned away before the router saw it (a bad token, a body that
is not JSON or is too large, `command` missing on exec, an unknown sandbox on `GET /v1/sandboxes/{id}`, an
unknown route).

| Status | `kind` | Meaning | What a client does |
| --- | --- | --- | --- |
| 400 | `invalid`, or none | The request is wrong. | Fix it; do not retry. |
| 401 | none | No token, or the wrong one. | Fix the token. |
| 402 | `quota` | Free credit, a budget or the live-sandbox limit is used up. | Wait, or kill a sandbox. |
| 404 | `not_found`, or none | No such sandbox, the provider lost it, or no such route. | Treat the sandbox as gone. |
| 409 | `conflict` | The same `Idempotency-Key`'s first create is still running. Carries `Retry-After: 2`. | Retry the same request after 2 seconds. |
| 413 | none | The body is too large. | |
| 429 | `rate_limit` | A provider is rate-limiting. | Back off and retry. |
| 501 | `unsupported` | The sandbox's provider can't do this (for example, change a timeout). | |
| 502 | `auth`, `transient` | A provider's key is wrong (`auth`: the router operator's problem, not the caller's), or a provider or network failed. | Retry later. |
| 503 | none | No provider could take a create; `attempts` says why for each. | See `attempts[].until`. |

An **attempt** (in `attempts`, and in a create's `route`) is:

| Key | Type | Present |
| --- | --- | --- |
| `provider` | string | always |
| `outcome` | `"created"`, `"skipped"` or `"failed"` | always |
| `detail` | string | usually: why it was skipped or failed; the lane for `created` |
| `kind` | string | on `failed`: the error's kind |
| `lane` | string | on `created`: the strategy's lane |
| `billing` | `"free"`, `"self-hosted"` or `"paid"` | on `created` |
| `until` | number (ms since the epoch) | on `skipped` or `failed`, when the reason may lapse; absent when waiting won't help |

### The sandbox object

`POST /v1/sandboxes`, `GET /v1/sandboxes`, `GET /v1/sandboxes/{id}`, `DELETE /v1/sandboxes/{id}` and
`POST /v1/sandboxes/{id}/timeout` answer with this object (a list of them, for the list). A key that would be
empty is left out, never sent as `null`.

| Key | Type | Present | Stable |
| --- | --- | --- | --- |
| `id` | string, `sbr_` and 12 more characters of `[A-Za-z0-9_-]` | always | yes |
| `provider` | string | always | yes |
| `providerSandboxId` | string | once the provider made it (absent while `creating`) | yes |
| `state` | `creating`, `running`, `paused`, `stopped`, `failed` or `expired` | always | yes |
| `cpu` | number | always | |
| `memoryMiB` | number | always | |
| `createdAt` | string, ISO 8601 in UTC | always | yes |
| `expiresAt` | string, ISO 8601 in UTC | while `running`, `paused` or `expired`: when the provider stops it | yes |
| `endedAt` | string, ISO 8601 in UTC | once `stopped` or `failed` | |
| `costUsd` | number | always: what it has cost so far, by the router's metering | |
| `metadata` | object of strings | always | yes |
| `error` | string | when `failed` | |
| `environment` | string, `name@version` | when it was made from an environment ([environments.md](environments.md)) | |
| `warnings` | array of strings | only when there is one, and only on `GET /v1/sandboxes/{id}`, `timeout`, `pause` and `resume` (below) | |

`expired` is a sandbox whose deadline has passed without a kill: the provider has stopped it, or will.

`warnings` is optional and additive: an answer about one sandbox the server reached carries it when the server's
`connect` found something wrong that doesn't stop the sandbox working, in words for people. Today that is one case:
a sandbox on a provider that takes its variables with every command (rather than at create), whose variables
that carry its broker grant (`docs/brokered-secrets.md`) the server can't rebuild because the broker can't give
the grant's credential back (revoked, expired, unreachable). Its commands still run, without those variables.
Without anything to say the key is absent, never `[]`; the create, list and kill answers never carry it.

`metadata` holds the caller's keys as sent, plus the router's own keys, which all start with `sandboxrouting.`
(today `sandboxrouting.id`, `sandboxrouting.idempotency` when a key was sent, and `sandboxrouting.environment`, the
same `name@version` as `environment`, for a sandbox made from an environment). A caller may not send a key
that starts with `sandboxrouting.`: the create is refused with `400` (`kind: "invalid"`). A metadata value must be
a string.

## The calls

### POST /v1/sandboxes: create

Makes a sandbox on the first provider that can take the request, trying the next on a refusal or a failure.

**Headers.** `Idempotency-Key` (optional, stable): 1 to 200 characters of `[A-Za-z0-9._:-]`. With a key:

- `201`: no sandbox was made with this key, so one was made now.
- `200`: a sandbox made with this key by the same owner in the last 24 hours is `running` or `paused`; the answer
  is that sandbox, with `route: []`, and nothing new is made.
- `409` with `Retry-After: 2`: the first create with this key is still choosing a provider. Send the same request
  again after 2 seconds; it answers `200` once the first one has made its sandbox.
- A key whose sandbox ended (stopped, failed, expired), or whose create made nothing, doesn't count: the next
  create with it makes a new sandbox.
- Keys are per owner: on the hosted router, two accounts' equal keys never meet. On `sbr serve` there is one
  owner.
- A key of the wrong shape is `400` (`kind: "invalid"`).

Without a key, every create makes a new sandbox, and a create retried after a lost answer can make two.

**Body.** Every field is optional. The ones marked stable are those the hub sends.

| Field | Type | Stable | Meaning |
| --- | --- | --- | --- |
| `image` | string | yes | An OCI image reference. Only providers with the `customImage` capability are eligible. |
| `cpu` | number | yes | vCPUs. Providers that can't size round to their nearest size. |
| `memoryMiB` | number | yes | Memory in MiB. |
| `timeoutSec` | number | yes | Lifetime in seconds before the provider stops it. Default: config `defaults.timeoutSec` (300). Providers whose maximum is shorter are skipped. |
| `env` | object of strings | yes | The sandbox's environment. A value may be an `op://` reference when the server allows them. |
| `metadata` | object of strings | yes | Labels, returned as sent. Not `sandboxrouting.*`. |
| `minIsolation` | `container`, `gvisor`, `microvm` or `vm` | yes | Weakest isolation acceptable; providers with weaker or unknown isolation are skipped. |
| `providers` | array of strings | yes | Only these provider ids, in this order of preference. |
| `exclude` | array of strings | yes | Never these provider ids. |
| `execTimeoutSec` | number | yes | The longest single command you will run; providers that cut commands off sooner are skipped. |
| `template` | object of strings | | A provider-native template per provider id. |
| `envFrom` | array | | Whole sets of variables, e.g. `{"onepassword": {"environment": "…"}}`. |
| `secrets` | object | | Brokered secrets (`docs/brokered-secrets.md`). References only; a `value` is refused. |
| `minSecretProtection` | string | | Weakest protection acceptable for `secrets`. |
| `needs` | array of strings | | Capabilities the sandbox must have. |
| `region` | string | | A region hint. |
| `strategy` | string | | A routing strategy (`docs/routing.md`). |
| `avoid`, `prefer` | array of strings | | Rank these providers last, or first, within their lane. |
| `os` | `linux` or `macos` | | Default `linux`. |
| `environment` | string | | A named environment, `name` or `name@version` ([environments.md](environments.md)): its fields are the defaults and the body's fields merge over them. `""` opts out of the server's default environment. A name only: an object is `400`, and so is a version that isn't the current one unless the server sets `environments.allowOldVersions`. |
| `network` | object | | What the sandbox may reach (`{"mode": "open" \| "limited" \| "none", "allow": […]}`). With an environment it may only narrow the environment's. Enforced by a provider that limits egress itself, or by the router's forward proxy with a self-hosted broker (never on the hosted router, whose broker runs none); a provider that can do neither is skipped with why (docs/environments.md, "Network"). |

An unknown field is ignored today; don't rely on that.

**Answers.**

| Status | Body |
| --- | --- |
| 201 | The sandbox object, plus `route`: the attempts it took, the last one `created`. |
| 200 | The sandbox the key made, plus `route: []`. |
| 400 | `{error, kind: "invalid"}`: a bad key, a reserved metadata key, an unknown `minIsolation`, an unknown environment, an environment whose setup failed (the error ends with its log's tail), and the like; `{error}` for a body that is not JSON. |
| 402 | `{error, kind: "quota"}`: a limit on the router (live sandboxes, budget) refused it. |
| 409 | `{error, kind: "conflict"}`, with `Retry-After: 2`. |
| 503 | `{error, attempts}`: no provider could take it. A provider's own quota or rate limit shows up here, in its attempt. |

A create the hub would send:

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1

{
  "image": "ghcr.io/example/runner-image:1",
  "cpu": 2,
  "memoryMiB": 4096,
  "timeoutSec": 22500,
  "env": {"HUB_URL": "https://hub.example"},
  "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "hub.run": "run-42", "hub.repo": "acme/web"},
  "minIsolation": "gvisor",
  "exclude": ["some-provider"],
  "execTimeoutSec": 120
}
```

```http
HTTP/1.1 201 Created
Content-Type: application/json

{
  "id": "sbr_Xq3pT9vL2mN8",
  "provider": "fake",
  "providerSandboxId": "fake-1",
  "state": "running",
  "cpu": 2,
  "memoryMiB": 4096,
  "createdAt": "2026-12-05T15:27:37.704Z",
  "expiresAt": "2026-12-05T21:42:37.704Z",
  "costUsd": 0,
  "metadata": {
    "hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e",
    "hub.run": "run-42",
    "hub.repo": "acme/web",
    "sandboxrouting.idempotency": "job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1",
    "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"
  },
  "route": [{"provider": "fake", "outcome": "created", "detail": "free-recurring", "lane": "free-recurring", "billing": "free"}]
}
```

The same request again, after the first has answered:

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1

{"image": "ghcr.io/example/runner-image:1", "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e"}}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "id": "sbr_Xq3pT9vL2mN8",
  "provider": "fake",
  "providerSandboxId": "fake-1",
  "state": "running",
  "cpu": 2,
  "memoryMiB": 4096,
  "createdAt": "2026-12-05T15:27:37.704Z",
  "expiresAt": "2026-12-05T21:42:37.704Z",
  "costUsd": 0.00000006,
  "metadata": {
    "hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e",
    "hub.run": "run-42",
    "hub.repo": "acme/web",
    "sandboxrouting.idempotency": "job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1",
    "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"
  },
  "route": []
}
```

The answer is the first sandbox as it is now, whatever the repeat's body says. The same request while the first
is still being created:

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1

{"image": "ghcr.io/example/runner-image:1"}
```

```http
HTTP/1.1 409 Conflict
Content-Type: application/json
Retry-After: 2

{"error": "a create with idempotency key job-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e-1 is still in progress; retry in a few seconds", "kind": "conflict"}
```

No provider can take it (here the only provider runs gVisor and the request asks for a microVM):

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json

{"image": "ghcr.io/example/runner-image:1", "minIsolation": "microvm"}
```

```http
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{
  "error": "No sandbox provider could take this request.\n  - fake: skipped (isolation gvisor is weaker than microvm)",
  "attempts": [{"provider": "fake", "outcome": "skipped", "detail": "isolation gvisor is weaker than microvm"}]
}
```

A key of the wrong shape:

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json
Idempotency-Key: job 1

{}
```

```http
HTTP/1.1 400 Bad Request
Content-Type: application/json

{"error": "an idempotency key is 1 to 200 letters, digits, '.', '_', ':' or '-'", "kind": "invalid"}
```

A metadata key in the router's namespace:

```http
POST /v1/sandboxes
Authorization: Bearer <token>
Content-Type: application/json

{"metadata": {"sandboxrouting.owner": "me"}}
```

```http
HTTP/1.1 400 Bad Request
Content-Type: application/json

{"error": "metadata key \"sandboxrouting.owner\" is in the router's own namespace (sandboxrouting.*)", "kind": "invalid"}
```

### PUT /v1/sandboxes/{id}/files?path=: write a file

The body is the file's bytes, any content type. `path` is the absolute path in the sandbox. A provider with a
file API writes it with that; for one without, the router writes it through `exec`, as the user `exec` runs as,
creating missing parent folders first (`mkdir -p`). Whether a provider's own file API creates parent folders and
leaves the file readable by the `exec` user is what `sbr check --runner-host` measures
(`docs/hub-pipelines-plan.md`, SR2).

| Status | Body |
| --- | --- |
| 200 | `{"ok": true}` |
| 404 | `{error, kind: "not_found"}` for an unknown id; with `provider` when the provider has lost the sandbox. |
| 413 | `{error}`: over the body limit. |
| 502 | `{error, kind, provider}`: the provider failed. |

```http
PUT /v1/sandboxes/sbr_Xq3pT9vL2mN8/files?path=/tmp/runner-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e/secret
Authorization: Bearer <token>
Content-Type: application/octet-stream

lgs_0123456789abcdefghijklmnopqrstuvwxyzABCD
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"ok": true}
```

### POST /v1/sandboxes/{id}/exec: run a command

Runs one shell command and answers when it ends.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `command` | string | yes | Run by the sandbox's shell. |
| `timeoutSec` | number | no | How long to let it run. |
| `cwd` | string | no | Working directory. |
| `env` | object of strings | no | Extra environment for this command. |

| Status | Body |
| --- | --- |
| 200 | `{"stdout": string, "stderr": string, "exitCode": number}`. A command that fails is still a `200`: `exitCode` is the answer. |
| 400 | `{error}` when `command` is missing; `{error, kind: "invalid"}` for a sandbox still being created. |
| 404 | `{error, kind: "not_found"}` for an unknown id; with `provider` when the provider has lost the sandbox (a killed one included). |
| 502 | `{error, kind, provider}`: the provider failed. Whether the command ran is unknown. |

A plain exec is never retried by the router, and a client should not retry one either: the command may have run.

```http
POST /v1/sandboxes/sbr_Xq3pT9vL2mN8/exec
Authorization: Bearer <token>
Content-Type: application/json

{"command": "sh /tmp/runner-3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e/launch.sh", "timeoutSec": 120}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"stdout": "4242\n", "stderr": "", "exitCode": 0}
```

The hub's check that the runner outlived the command that started it:

```http
POST /v1/sandboxes/sbr_Xq3pT9vL2mN8/exec
Authorization: Bearer <token>
Content-Type: application/json

{"command": "kill -0 4242"}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"stdout": "", "stderr": "", "exitCode": 0}
```

#### The streamed form (not stable)

With `Accept: application/x-ndjson`, exec answers `200` at once and writes one JSON object per line while the
command runs:

| Line | Meaning |
| --- | --- |
| `{"t": "out", "d": string}` | stdout |
| `{"t": "err", "d": string}` | stderr |
| `{"t": "hb"}` | a heartbeat, every 15 seconds |
| `{"t": "exit", "code": number}` | the command ended; always the last line |
| `{"t": "error", "kind": string, "message": string, "provider"?: string}` | the router or provider failed; always the last line |

A stream that ends without an `exit` or `error` line was cut off: the command's outcome is unknown. When the
client goes away, the command runs on; only the writing stops. An unknown id (`404`), a sandbox still being
created (`400`), `command` missing (`400`) and a bad token (`401`) are answered as for the plain form, before the
stream starts; anything that fails after that, a sandbox the provider has lost included, is the stream's `error`
line, in a `200`.

```http
POST /v1/sandboxes/sbr_Xq3pT9vL2mN8/exec
Authorization: Bearer <token>
Content-Type: application/json
Accept: application/x-ndjson

{"command": "make test"}
```

```http
HTTP/1.1 200 OK
Content-Type: application/x-ndjson

{"t": "out", "d": "ok 1 - builds\n"}
{"t": "exit", "code": 0}
```

### DELETE /v1/sandboxes/{id}: kill

Stops the sandbox and answers with it. The provider is asked every time, so killing twice is safe: the second
kill answers `200` with the same stopped sandbox. An id the router never had is `404`; a client that only wants
the sandbox gone treats `200` and `404` alike.

| Status | Body |
| --- | --- |
| 200 | The sandbox object, `state: "stopped"`. |
| 404 | `{error, kind: "not_found"}` |
| 502 | `{error, kind, provider}`: the provider failed. The record says stopped anyway; the router's sweep deletes the box if it is still alive. |

```http
DELETE /v1/sandboxes/sbr_Xq3pT9vL2mN8
Authorization: Bearer <token>
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "id": "sbr_Xq3pT9vL2mN8",
  "provider": "fake",
  "providerSandboxId": "fake-1",
  "state": "stopped",
  "cpu": 2,
  "memoryMiB": 4096,
  "createdAt": "2026-12-05T15:27:37.704Z",
  "endedAt": "2026-12-05T15:31:02.118Z",
  "costUsd": 0.00000038,
  "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"}
}
```

```http
DELETE /v1/sandboxes/sbr_NoSuchThing0
Authorization: Bearer <token>
```

```http
HTTP/1.1 404 Not Found
Content-Type: application/json

{"error": "no sandbox sbr_NoSuchThing0", "kind": "not_found"}
```

### GET /v1/sandboxes: list

The sandboxes that are `creating`, `running` or `paused` and not past their deadline, newest first. With
`?all=1`, every sandbox the router still has a record of, ended ones included.

**Filtering on metadata.** `metadata.<key>=<value>` keeps only the sandboxes whose `metadata` has `<key>` with
exactly `<value>` (case and all; an empty value matches only an empty value). It is repeatable, and every one
must match. `<key>` is everything after the first `metadata.`, so `metadata.hub.job=…` filters on the key
`hub.job`; percent-encode a key or value as any query parameter. The same key given twice with two different
values matches nothing (`200` with `[]`). It combines with `all=1`. Other query parameters are ignored.

| Status | Body |
| --- | --- |
| 200 | An array of sandbox objects; `[]` when none matches. |
| 400 | `{error, kind: "invalid"}`: a `metadata.` parameter with no key. |

```http
GET /v1/sandboxes
Authorization: Bearer <token>
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

[
  {
    "id": "sbr_Xq3pT9vL2mN8",
    "provider": "fake",
    "providerSandboxId": "fake-1",
    "state": "running",
    "cpu": 2,
    "memoryMiB": 4096,
    "createdAt": "2026-12-05T15:27:37.704Z",
    "expiresAt": "2026-12-05T21:42:37.704Z",
    "costUsd": 0.00000032,
    "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"}
  }
]
```

A hub's sweep asks for the sandboxes of one job, or of every job it made (`hub.repo` here):

```http
GET /v1/sandboxes?metadata.hub.job=3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e&metadata.hub.run=run-42
Authorization: Bearer <token>
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

[
  {
    "id": "sbr_Xq3pT9vL2mN8",
    "provider": "fake",
    "providerSandboxId": "fake-1",
    "state": "running",
    "cpu": 2,
    "memoryMiB": 4096,
    "createdAt": "2026-12-05T15:27:37.704Z",
    "expiresAt": "2026-12-05T21:42:37.704Z",
    "costUsd": 0.00000032,
    "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "hub.run": "run-42", "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"}
  }
]
```

```http
GET /v1/sandboxes?all=1&metadata.hub.repo=acme%2Fother
Authorization: Bearer <token>
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

[]
```

```http
GET /v1/sandboxes?metadata.=x
Authorization: Bearer <token>
```

```http
HTTP/1.1 400 Bad Request
Content-Type: application/json

{"error": "a metadata filter needs a key: metadata.<key>=<value>", "kind": "invalid"}
```

### GET /v1/sandboxes/{id}: one sandbox (not stable)

| Status | Body |
| --- | --- |
| 200 | The sandbox object, in any state. |
| 404 | `{error}` (no `kind`). |

```http
GET /v1/sandboxes/sbr_Xq3pT9vL2mN8
Authorization: Bearer <token>
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "id": "sbr_Xq3pT9vL2mN8",
  "provider": "fake",
  "providerSandboxId": "fake-1",
  "state": "running",
  "cpu": 2,
  "memoryMiB": 4096,
  "createdAt": "2026-12-05T15:27:37.704Z",
  "expiresAt": "2026-12-05T21:42:37.704Z",
  "costUsd": 0.0000003,
  "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"}
}
```

```http
GET /v1/sandboxes/sbr_NoSuchThing0
Authorization: Bearer <token>
```

```http
HTTP/1.1 404 Not Found
Content-Type: application/json

{"error": "no sandbox sbr_NoSuchThing0"}
```

### POST /v1/sandboxes/{id}/timeout: set the deadline (not stable)

`{"timeoutSec": number}`, required: the sandbox's new deadline is that many seconds from now (it can be sooner
than the old one). The longer life is checked against free credit and budgets first.

| Status | Body |
| --- | --- |
| 200 | The sandbox object with its new `expiresAt`. |
| 402 | `{error, kind: "quota"}`: the longer life doesn't fit a free tier or budget. |
| 404 | `{error, kind: "not_found"}` |
| 501 | `{error, kind: "unsupported", provider}`: the provider can't change a live sandbox's timeout. |

```http
POST /v1/sandboxes/sbr_Xq3pT9vL2mN8/timeout
Authorization: Bearer <token>
Content-Type: application/json

{"timeoutSec": 600}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "id": "sbr_Xq3pT9vL2mN8",
  "provider": "fake",
  "providerSandboxId": "fake-1",
  "state": "running",
  "cpu": 2,
  "memoryMiB": 4096,
  "createdAt": "2026-12-05T15:27:37.704Z",
  "expiresAt": "2026-12-05T15:37:38.023Z",
  "costUsd": 0.00000036,
  "metadata": {"hub.job": "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e", "sandboxrouting.id": "sbr_Xq3pT9vL2mN8"}
}
```
