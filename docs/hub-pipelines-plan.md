# The router as the place a code hub runs its pipeline jobs

Status (2026-12-05): **the owner confirmed this plan on Dec 5, 2026. Progress is in the Status section at the end.**

The lignun hub (the private repo Jccorzo/cgs) is getting pipelines: workflow files in a repo, in the format
GitHub Actions uses, run by the hub on a push or a pull request. The hub never runs a repo's code itself. For
each job it rents one sandbox through this router, starts one program in it (its **runner**, a single static
Linux binary), and kills the sandbox when the job ends. The runner dials the hub over HTTPS and does the rest.

This file is the router's half of that plan. The other two are `docs/plans/pipelines-hub.md` in Jccorzo/cgs
(the hub: planning, dispatch, the runner's endpoints, pages) and `docs/plans/pipelines.md` in Jccorzo/cg (the
workflow parser and the runner). The router's half is small on purpose: the hub is one more REST client, and it
uses what exists. What the router owes it is a contract that cannot drift without a test failing (SR1), and a
way to know which providers can host a runner at all (SR2).

It is written so a coding agent can build it without the conversation that produced it.

## 1. What the hub does with the router

One job, in order. Every call carries `Authorization: Bearer <token>`.

| # | Call | What the hub sends | What it relies on |
| --- | --- | --- | --- |
| 1 | `POST /v1/sandboxes` with `Idempotency-Key: job-<uuid>-<n>` | `{image, cpu, memoryMiB, timeoutSec, env, metadata: {"lignun.job", "lignun.run", "lignun.repo"}, minIsolation, exclude?, providers?, execTimeoutSec: 120}` | 201 with the sandbox (`id`, `provider`); 200 with the same sandbox when the key repeats; 409 while the first request is still creating; 503 with `attempts` when no provider can take it; 402 for quota |
| 2 | `PUT /v1/sandboxes/{id}/files?path=/tmp/lig-runner-<uuid>/secret` | about 44 bytes | Parent folders are created; the file is readable by the user exec runs as |
| 3 | `POST /v1/sandboxes/{id}/exec` (plain JSON, not streamed) | `{command: "<launch script>", timeoutSec: 120}` | `{stdout, stderr, exitCode}`. The script downloads the runner if the image lacks it (about 15 MB over HTTPS from the hub), then starts it detached (`setsid`, all three standard streams closed) and prints its process id. |
| 4 | `POST /v1/sandboxes/{id}/exec`, two seconds later | `{command: "kill -0 <pid>"}` | Exit 0 means the runner outlived the command that started it |
| 5 | Nothing, for the length of the job (up to 6 hours by default) | | The sandbox keeps running with no exec open; the runner talks to the hub, not to the router |
| 6 | `DELETE /v1/sandboxes/{id}` | | 2xx, and 404 for one already gone. The hub treats both as done. |
| 7 | `GET /v1/sandboxes`, every 10 minutes | | Each record's `id`, `state`, `createdAt` and `metadata`, so the hub can kill a sandbox whose job it no longer knows |

The same launch already exists here: the AgentRun connector's "dial host" starts a process detached and checks
that it survived (`docs/agentrun.md`). The hub does it over REST.

What the hub needs from a provider, beyond create, exec, files and kill:

1. **A custom image.** Jobs run in an image with a toolchain. The `customImage` capability; 37 of 108 adapters.
2. **A detached process that survives.** The runner must keep running after the exec that started it returns.
   Some providers end everything a command leaves behind. Nothing in `ProviderInfo` says which.
3. **Outbound HTTPS** to the hub and to the package registries a build uses. Not every provider allows it.
4. **A long life.** `timeoutSec` up to the job's limit plus 15 minutes (6 h 15 min at the default maximum).
5. **Isolation** at or above what the hub's operator asks for (`minIsolation`; the hub proposes `gvisor`).

Items 2 and 3 are unknown per provider today. SR2 measures them.

**Which router.** The hub's operator runs their own (`sbr serve`, section 4), with their provider keys: all
adapters are available, and the hosted router has 10, of which 2 run a custom image. The hub also works against
the hosted router with a `sbrk_` key, since both speak `/v1`; that needs nothing from this plan.

## 2. What exists today, and what is missing

Read at `b1ee1cc` (2026-12-05).

| Area | Today | Where |
| --- | --- | --- |
| REST routes | Listed in the comment at the top of the file. No document, no schema. | `src/server/http.ts:1-33` |
| Error statuses | `quota` 402, `rate_limit` 429, `not_found` 404, `unsupported` 501, `invalid` 400, `conflict` 409, `auth` and `transient` 502; no provider: 503 with `attempts` | `src/server/http.ts` (`STATUS`) |
| Idempotent create | Built. The 409 for a create still in progress was planned to carry `retry-after: 2`; the header is not set. | `docs/github-actions.md` §4.4; `src/core/router.ts` |
| A TypeScript client over REST | `connectRouter()`, tested against the server | `src/client/remote.ts`, `test/remote.test.ts` |
| Listing | `GET /v1/sandboxes[?all=1]`. No filter. | `src/server/http.ts` |
| A live provider check | `sbr check`: create, exec, write, read, list, kill, on each configured free provider or the ones named | `src/cli.ts:430` |
| What a provider can do | `Capability` (`customImage`, …), `isolation`, `maxExecSec`, `egressLock`. Nothing about a detached process or outbound reach. | `src/core/types.ts:132`, `:240` |
| A client that is not TypeScript | None. The hub is written in Rust and will read the contract, not the source. | |

## 3. Milestones

Two, plus two small items. Each ends with `npm run typecheck`, `npm run lint` and `npm test` passing, a
commit, and `npx hushrun ready` before the push, as `AGENTS.md` says.

### SR1. The REST contract, written down and pinned by a test (S)

The hub's client is written against a document. A test makes the document true.

**Tasks**

- `docs/rest.md`: the contract of the calls in section 1, and of `GET /v1/sandboxes/{id}`, `POST
  /v1/sandboxes/{id}/timeout` and the streamed form of exec (the hub does not use it today; a later version may).
  For each: the method and path, the headers, the request body with every field's type and whether it is
  required, each status it can answer with the exact body shape, and one worked example. Also: the bearer
  rule and the 401 body; the body limits (64 MiB here; 32 MiB behind the hosted router); the error body
  `{error, kind?, provider?, attempts?}` and the table of statuses; what `metadata` keys a caller may not use
  (`sandboxrouting.*`); the `Idempotency-Key` rules (the pattern, 24 hours, per owner, what 200, 201 and 409
  mean); that killing a sandbox twice is safe. State which parts are **stable** (the hub depends on them: the
  rows of section 1) and that anything else may change.
- A line in `README.md` and in the comment at the top of `src/server/http.ts` pointing at it, and a line in
  `AGENTS.md`: a change to a stable part of `docs/rest.md` needs the hub's owner to agree, because a client in
  another repo depends on it.
- `test/rest-contract.test.ts`: starts the server on the fake provider (`test/fake.ts`) and, with plain `fetch`
  (not `connectRouter`, which could hide a change by adapting to it), walks section 1's seven rows and the
  failures: each status, the exact set of keys in each body, their types, the `Idempotency-Key` cases (new, a
  repeat, a repeat while creating, a bad key), a missing and a wrong token, a reserved metadata key, an unknown
  sandbox, a second kill, no provider available. The expected shapes are written in the test, not derived from
  the types, so a renamed field fails it.
- Set `retry-after: 2` on the 409 for a create in progress, as §4.4 of `docs/github-actions.md` planned, and
  pin it in the test.

**Acceptance**

- The test passes, and fails when any of these is done by hand: a field of `SandboxView` renamed, the 503's
  `attempts` dropped, the repeat create answering 201, the 409 losing its header.
- Every example in `docs/rest.md` is a request the test also makes.
- No behavior changes other than the new header.

### SR2. The runner-host audit (M)

Answer, per provider, "can this host a pipeline job?", with a command an operator runs on their own keys.

**Tasks**

- `sbr check --runner-host [--provider <id>]… [--image <ref>] [--reach <https url>]… [--hold <seconds>] [--json]`.
  For each target provider (the same choice of targets as `sbr check`; a provider without `customImage` is
  reported as `skip` and not created), with one sandbox:
  1. **image**: create with the image (default `debian:stable-slim`); exec `cat /etc/os-release` and check it is
     the image's.
  2. **detached**: exec a command that starts `sleep 600` under `setsid` with its streams closed and prints the
     process id; in a second exec, `kill -0` it; wait `--hold` seconds (default 90) with no exec open, and
     `kill -0` it again.
  3. **reach**: for each `--reach` URL (default `https://example.com`), exec a fetch with `curl`, falling back
     to `wget`, and require a 2xx or 3xx; report which tool the image had, or that it had neither.
  4. **files**: write a 40-byte file under a folder that does not exist, and read it from an exec as the exec's
     user.
  5. **life**: ask for `timeoutSec` 22,500 (6 h 15 min) and report what the record's `expiresAt` says the
     provider granted. Do not wait for it.
  6. Kill, in every outcome.
  Print one line per provider (`ok`, `FAIL <which step>: <the provider's error>`, `skip <why>`) with the
  provider's `isolation` and the seconds from create to the first exec's answer. With `--json`, print one array
  of `{provider, isolation, steps: {image, detached, reach, files, life}, createSeconds, grantedTimeoutSec,
  error?}`. Exit 1 if any named provider failed.
- The steps live in one function in `src/core/` that takes a `SandboxRouter` and a provider id, so the test
  runs them on the fake provider and on the Docker adapter.
- `docs/runner-hosts.md`: what the audit checks and why each matters to a job; how to turn its output into the
  hub's provider allowlist (`CGS_PIPELINES_PROVIDERS`); and a table of results, each with its date, for the
  providers the owner has keys for. A row is a measurement, not a promise: the page says so, and says to run
  the audit again before relying on a row older than a month.
- Do not add a capability to `ProviderInfo` from these results in this milestone. A static flag that says "a
  detached process survives" would be a claim about 108 providers measured on a few. If the results are stable
  after the hub has used them for a while, a later change can add one with `checked` dates.

**Acceptance**

- On the fake provider (extended with a switch that ends leftover processes when an exec returns, and one that
  refuses outbound requests), each step fails alone with the message that names it, and the others still run.
- On the Docker adapter (the test that already needs a local Docker): every step is `ok`.
- A provider without `customImage` is `skip`, and no sandbox is created for it.
- The sandbox is killed when a step throws.
- `docs/runner-hosts.md` has a dated row for every provider the owner's keys reach. Providers with no key are
  listed as "not measured".

### Small items, each optional and independent

- **A metadata filter on the list.** `GET /v1/sandboxes?metadata.<key>=<value>` (repeatable, all must match),
  so the hub's orphan sweep does not read every record. Until it exists the hub filters on its side. Add it
  to `docs/rest.md` and the contract test when built.
- **A runner image in the catalogue's notes.** Nothing to build: once the hub publishes its default image,
  `docs/runner-hosts.md` names it, so the audit can be run with `--image` set to the real one.

## 4. Running the router beside the hub

Nothing to build here either; these are the settings the hub's deployment needs, recorded so both plans agree.

- One `sbr serve` process, reachable only from the hub's network, with `SBR_SERVER_TOKEN` set to a random
  value the hub holds as `CGS_PIPELINES_ROUTER_TOKEN`. The router holds the provider keys; the hub holds none.
- The router's state (its sandbox records and accounting) must be on storage that survives a restart, or the
  idempotent create and the list forget what the hub made.
- The jobs API (`/v1/jobs`) is not used and can stay off.
- Paid providers run only when the operator allows them in the router's configuration. A hub that serves real
  users will need at least one; free allowances end.
- The router's own sweep stays on: it is the last line for a sandbox both the hub and the provider lost track
  of.

## 5. What the router does not do for the hub

- It does not know what a pipeline, a job or a runner is. The hub's metadata keys (`lignun.*`) are opaque.
- It does not call the hub back. The hub learns everything from its runner and from polling.
- It does not hold a connection open for the length of a job.
- It does not store or see a job's secrets: they travel from the hub to the runner over the runner's own HTTPS
  connection. The one value the router carries is the runner's single-use secret, in the file of step 2, which
  is worthless once the job ends.
- It does not restrict a job's outbound traffic in this plan. `egressLock` exists on a few adapters; using it
  for jobs is the hub's Later.

## 6. Later

1. A foreground mode for providers that end leftover processes: the hub holds a streamed exec open for the
   whole job. It needs the stream to survive past the hosted router's one-hour request limit, or a re-attach.
2. Trust for a hub's own identity tokens, so the hub needs no long-lived router key. The trust rules of
   `docs/github-actions.md` are written for GitHub's issuer only.
3. A callback when a sandbox ends, so the hub need not poll for orphans.
4. A `runnerHost` field on `ProviderInfo`, with dates, once SR2's results have held.

## Status

| Milestone | State | Commit | Date | Notes |
| --- | --- | --- | --- | --- |
| SR1 | done | 4f93281 | 2026-12-05 | `docs/rest.md`, `test/rest-contract.test.ts` (28 tests), `retry-after: 2` on the create's 409. Checked by hand: renaming a `SandboxView` field, dropping the 503's `attempts`, answering a repeat create with 201 and removing the 409's header each fail the test. |
| SR2 | done | b46cec1 | 2026-12-05 | `sbr check --runner-host` (`src/core/runner-host.ts`), `docs/runner-hosts.md`, `test/runner-host.test.ts` (22 tests) and an audit test in `test/docker.test.ts`. The Docker test ran here (a Docker daemon started in this session): every step `ok`. One measured row, Docker on this session's container, which has no direct internet access, so its `reach` failed; every other provider is "not measured" (no keys here). Also the small item, the list's metadata filter, in 433d02c (`docs/rest.md`, contract test now 32 tests). |

Decisions the plan did not cover:

- SR1: the 409 carries `retry-after: 2` for any `conflict` a create raises, not only the in-progress one (today
  that is the only one); waiting and retrying is right for any of them.
- SR1: the test runs every ```` ```http ```` example in `docs/rest.md` as written, against a fresh server with one
  sandbox (whose id the examples write as `sbr_Xq3pT9vL2mN8`), and compares status, the listed headers and the
  body's shape (keys and JSON types; `metadata`'s keys are data). An example of a repeat (200) or an in-progress
  (409) create is run after the same request. So an example the server doesn't answer as written fails the test.
- SR1: a 413 and a 402 have no example in `docs/rest.md` (a 64 MiB body is slow to send in a test; the 402 needs
  a router built with `maxLive`). The 402 is tested by hand; the 413 is documented from the code only.
- SR1: `GET /v1/sandboxes/{id}`, `POST .../timeout` and the streamed exec are documented and tested but marked
  not stable, since the hub doesn't use them yet.
- SR1: `docs/rest.md` is not added to the site's docs list (`web/src/lib/docs.ts`); the plan doesn't ask for it.
- SR1: the AGENTS.md rule names the hub's repository (Jccorzo/cgs) as the owner to ask, and says that adding a
  response key doesn't break the hub but still means updating the document and the test, which pin exact keys.
- Commits leave out the co-author trailer that names a model, per the rule of no model name in a commit.
- SR2: the default image stays `debian:stable-slim`, as the plan says, though it has neither `curl` nor `wget`, so
  its `reach` fails by construction ("the image has neither curl nor wget"). `docs/runner-hosts.md` has owners run
  the audit with `--image buildpack-deps:stable-curl` (Debian stable with curl) until the hub's runner image exists.
  Changing the default is the plan owner's call.
- SR2: `image` compares os-release's `ID` (or `ID_LIKE`) only for a distribution's own image (`debian`, `ubuntu`,
  `alpine`, ... by the image's name); for any other image it reports what it saw and passes. The core function takes
  an `expectOs` to force a comparison; the CLI has no flag for it.
- SR2: `life` asks for 22,500 s, but where the adapter declares a lower `maxTimeoutSec` it asks for that (the router
  would refuse the longer one), and where a free tier's lifetime cap keeps the long box off the free lane it retries
  once at that cap, so the other steps still run; `life` then fails with the number. "Granted" is the record's
  `expiresAt` minus `createdAt`, floored: adapters don't report a provider's own grant, so it is what the router
  asked for.
- SR2: the JSON adds `outcome` (`ok`, `fail`, `skip`) to the plan's keys, and each step is `{status, detail?,
  error?}` with `status` `ok`, `fail`, `skip` or `not run` (a failed create is `image`'s error; nothing else runs).
  With `--json` the per-provider lines go to stderr.
- SR2: the exit code is 1 only when a provider named with `--provider` failed, as the plan says; a survey of every
  configured provider exits 0 with its failures printed. "No configured provider" still exits 1, as `sbr check` does.
- SR2: the detached process starts as `setsid sh -c 'echo $$ > <dir>/pid; exec sleep 600' ... &` with all three
  streams closed, and its process id is read from that file: `setsid -f` (what the AgentRun launch uses) is not in
  busybox. `reach` reports wget's final status after redirects; curl doesn't follow them, so its 3xx counts.
- SR2: the fake provider's switches are `killLeftovers` and `offline`, as asked, plus `osRelease`, `hideFiles` and
  `throwOn`, so `image`, `files` and a throwing step are each tested failing alone too; `life` fails alone through
  `maxTimeoutSec`.
- SR2: the Docker test uses `alpine:3.20` (busybox wget) and reaches an HTTP server on this machine at the bridge
  network's gateway, so it needs no internet; `https://example.com` is the CLI's default, not the test's.
- SR2: `docs/runner-hosts.md` lists all 108 built-in providers, split by `customImage`, with each adapter's declared
  isolation and lifetime limits; a test fails when a built-in provider has no row. `README.md` links it.
- Metadata filter: `GET /v1/sandboxes?metadata.<key>=<value>`, repeatable, all must match, exact and case-sensitive;
  `<key>` is everything after the first `metadata.`; the same key with two different values answers `200 []`; a
  `metadata.` parameter with no key is `400 {error, kind: "invalid"}`; it combines with `all=1`. It is marked stable
  as part of the list call. `RouterApi.list({metadata})` and `connectRouter` take it too; `sbr ls` and the MCP
  tool don't.
- SR2: with the Docker daemon this session started, `test/checkpoint.test.ts`'s Docker test "captures in one
  container and restores in another" fails: restored modes come out 777/666 where it expects 755/644. It fails the
  same way at 0e8c1b6, before any SR2 change, so it is this machine's Docker (its containers' umask), not this
  milestone. The hushrun `test` check that counts was run with the daemon stopped (Docker tests skipped); the Docker
  tests of `test/docker.test.ts`, the audit's included, passed 4 of 4 against the daemon before that.
- SR2 and the filter: commits carry the co-author trailer this session's attribution instructions give, as the
  session that built them was told to.
