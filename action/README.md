# sandboxrouting for GitHub Actions

Run a step of your workflow in a cloud sandbox that [sandboxrouting](https://sandboxrouting.com) picks for you: free
tiers first, failover when a provider refuses, and the box stopped when the step ends, even if the job fails or is
cancelled. The step's logs stream into the job log, and the script's exit code is the step's.

The hosted router runs on the provider keys you saved on the [dashboard](https://app.sandboxrouting.com), so they never
go into GitHub. Its accounting covers every job, matrix leg and re-run: free credit used in one job counts in the next.

## Run a step in a sandbox

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: sandboxrouting/action@v1
        with:
          router-key: ${{ secrets.SBR_ROUTER_KEY }}
          image: node:22
          cpu: 2
          memory: 4096
          run: npm ci && npm test
          artifacts: coverage/**
      - uses: actions/upload-artifact@v7
        if: always()
        with: { name: coverage, path: sbr-artifacts }
```

Make the router key on the dashboard's **API keys** page (scope: Router), and store it as the `SBR_ROUTER_KEY`
repository secret.

What happens:

1. The router creates a sandbox, trying providers in the order its strategy ranks them (`free-first` by default).
2. The checkout is sent to it (`workspace: upload`): a git checkout's files, minus what git ignores, in parts and
   checked with sha256. For a public repository, `workspace: clone` has the box clone it at this commit instead.
3. `run` runs with `sh -e` in `working-directory` (default `~/work`), and its output streams into the log.
4. `artifacts` globs are copied back into `artifacts-path` (default `sbr-artifacts`), even when the script fails.
5. The job summary shows which provider ran it, every provider tried or skipped and why, and the metered cost.
6. The sandbox is killed. The post step kills it again if the step didn't get that far, and the sandbox's own
   `timeout` stops it if the runner itself dies.

### Inputs

| Input | Default | |
| --- | --- | --- |
| `run` | required | Shell script, run with `sh -e` in `working-directory` |
| `router-key` | `$SBR_TOKEN` | Router key (`sbrk_…`); keep it in a secret |
| `router-url` | `https://mcp.sandboxrouting.com` | Your own router if you self-host (`sbr serve`, or back's hosted router) |
| `environment` | | A named environment on the router (`name` or `name@version`): its image, network policy, repositories and setup script are applied before the script runs, and the inputs below merge over its defaults ([environments](https://github.com/sandboxrouting/sandboxrouting/blob/main/docs/environments.md): the hosted router's are the ones saved on the dashboard's Environments page, a self-hosted `sbr serve`'s are its definition files) |
| `image` | | OCI image; only providers that run any image are eligible (on the hosted router today: Daytona and Koyeb; more are coming) |
| `template` | | `provider=name` lines: provider-native templates |
| `cpu`, `memory`, `timeout` | router defaults | vCPUs, MiB, lifetime in seconds |
| `providers`, `exclude`, `prefer`, `avoid` | | Provider ids, comma or newline separated |
| `strategy` | config | `free-first`, `cheapest`, `balanced`, `fastest`, `spread` |
| `needs` | | `ports`, `pause`, `customImage`, `gpu`, `snapshot`, `fileList`, `extendTimeout` |
| `min-isolation` | | `container`, `gvisor`, `microvm`, `vm`; use `microvm` for untrusted code |
| `exec-timeout` | | Longest the script runs, in seconds; providers that cut commands off sooner are skipped |
| `env` | | `KEY=VALUE` lines for the script. Each value is masked in the log |
| `workspace` | `upload` | `upload`, `clone` (public repositories) or `none` |
| `workspace-path` | the job's workspace | Local directory to upload |
| `working-directory` | `work` | Directory in the box; relative paths are under `$HOME` |
| `artifacts` | | Globs in the box, relative to `working-directory` |
| `artifacts-path` | `sbr-artifacts` | Where artifacts land locally |
| `keep` | `false` | Leave the box running after the step (its `timeout` still applies) |

### Outputs

`sandbox-id`, `provider`, `exit-code`, `duration-sec`, `cost-usd` (at list price, as the router metered it) and
`route` (JSON: every provider tried or skipped, and why).

## Use `sbr` or the SDK for the rest of the job

```yaml
      - uses: sandboxrouting/action/setup@v1
        with:
          router-key: ${{ secrets.SBR_ROUTER_KEY }}
      - id: box
        run: echo "id=$(sbr create --image node:22 --needs ports --timeout 1800)" >> "$GITHUB_OUTPUT"
      - run: sbr push ${{ steps.box.outputs.id }} . --to work
      - run: sbr exec ${{ steps.box.outputs.id }} -- 'cd ~/work && npm ci && npm run build'
      - run: echo "Preview at $(sbr url ${{ steps.box.outputs.id }} 3000)" >> "$GITHUB_STEP_SUMMARY"
      # The setup action's post step kills this job's sandboxes when the job ends.
```

Code that makes its own sandboxes (agent evals, code-interpreter tests) can use the same router:

```ts
import { connectRouter, createRouter } from "sandboxrouting";

// SBR_ROUTER_URL and SBR_TOKEN come from the setup action.
const router = process.env.SBR_ROUTER_URL ? await connectRouter() : await createRouter();
```

Sandboxes made in a job record the run (`github.repository`, `github.run_id`, `github.run_attempt`, …), so the
dashboard groups them by run, and `sbr cleanup` kills a run's leftovers.

## What goes where

- Your code (the uploaded checkout) and the `env` values you pass go to the sandbox's provider. Pass only what the
  script needs.
- A router key reaches only the sandboxes it made itself. Give CI its own key: if it leaks, it can't read, run
  commands in or kill the sandboxes your agents or other keys made. The dashboard shows them all.
- Pull requests from forks don't get your repository's secrets, so they can't use your router key.
- Each command's output, and the exit code, come back through the router. Commands, env and file contents are never
  reported to the dashboard: only ids, providers, sizes, times, states, prices and the run's GitHub metadata.

## License

MIT. The sandboxrouting name and logo are not covered by the license.
