// MCP server: the router as tools an AI agent can call, over stdio (`sbr mcp`). The same
// tool set the providers' own MCP servers offer (create, run, files, url, kill), but one
// server for every provider, with free tiers used first. Jobs (run_job) carry their workdir
// to another box when one dies or runs out.

import { packageVersion } from "../version.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkCallerVersion, type SandboxRouter } from "../core/router.js";
import { asAgentCall } from "../core/secrets/index.js";
import { strategyNameFor } from "../core/config.js";
import { classify, SandboxRouterError } from "../core/errors.js";
import type { JobManagerApi, JobRunOptions, JobSpec, JobView } from "../core/jobs/types.js";
import { widenings } from "../core/environments/diff.js";
import type { EnvironmentVersion } from "../core/environments/types.js";
import type { BuildView } from "../core/environments/builds.js";

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const failure = (raw: unknown) => {
  const err = classify(raw);
  return { ...text(`${err.kind}: ${err.message}`), isError: true };
};

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return text(await asAgentCall(fn));
  } catch (raw) {
    return failure(raw);
  }
}

const envSchema = z
  .record(z.string())
  .optional()
  .describe(
    "Environment variables. For a secret, pass a 1Password reference (op://vault/item/field, see list_secret_refs) instead of its value: the router resolves it just before the sandbox gets it, and masks it in output",
  );

/** Where a sandbox goes. create_sandbox takes these, and so does run_job's `sandbox`. */
const sandboxSpec = {
  environment: z
    .string()
    .optional()
    .describe(
      "A named environment from list_environments (name, or name@version). The box comes set up already: its repositories, files and setup script are in place before it is returned, so don't redo them. Its network allows only what the environment says (get_environment shows it): don't try to install from or reach other hosts. Your other fields merge over its defaults and may only narrow its security fields; widening an environment needs a person",
    ),
  image: z.string().optional().describe("OCI image, e.g. python:3.12-slim (only providers that run custom images)"),
  timeoutSec: z.number().int().positive().optional().describe("Lifetime in seconds (default 300)"),
  cpu: z.number().positive().optional(),
  memoryMiB: z.number().int().positive().optional(),
  env: envSchema,
  envFrom: z
    .array(z.object({ onepassword: z.object({ environment: z.string().min(1).describe("1Password Environment id") }) }))
    .optional()
    .describe("Start from every variable of these 1Password Environments; env overrides them"),
  secrets: z
    .record(
      z
        .object({
          ref: z.string().describe("1Password reference, op://vault/item/field"),
          preset: z.string().optional().describe("A known service: openai, anthropic, groq, huggingface, gemini, github"),
          hosts: z.array(z.string()).optional().describe("Hosts the value may be sent to, without a preset"),
          header: z.string().optional(),
          format: z.string().optional().describe("Header value with {value} where the secret goes, e.g. Bearer {value}"),
          baseUrlEnv: z.string().optional().describe("Variable that points the service's SDK at another base URL"),
          baseUrlPath: z.string().optional(),
        })
        .strict(),
    )
    .optional()
    .describe(
      "Brokered secrets, by variable name: the sandbox gets a placeholder and the value is added on the way out to the bound hosts only, so code in the box never sees it. References only. Keys in env are injected as before; one sandbox can use both",
    ),
  minSecretProtection: z
    .enum(["brokered", "sealed", "native"])
    .optional()
    .describe("Weakest protection for secrets: brokered (placeholder in the box) < sealed (box can reach only the broker) < native (provider adds it)"),
  needs: z.array(z.enum(["ports", "pause", "customImage", "gpu", "snapshot", "fileList", "extendTimeout"])).optional(),
  providers: z.array(z.string()).optional().describe("Only these provider ids"),
  strategy: z.string().optional().describe("Routing strategy from list_strategies (default: the configured one)"),
  minIsolation: z
    .enum(["container", "gvisor", "microvm", "vm"])
    .optional()
    .describe("Weakest isolation to accept (container < gvisor < microvm = vm); weaker or unknown providers are skipped"),
  prefer: z.array(z.string()).optional().describe("Provider ids to rank first within their lane"),
  avoid: z.array(z.string()).optional().describe("Provider ids to rank last within their lane"),
  execTimeoutSec: z.number().positive().optional().describe("Longest single command, in seconds; providers that cut commands off sooner are skipped"),
  os: z.enum(["linux", "macos"]).optional().describe("Operating system (default linux); providers running another OS are skipped"),
};

// Only the shape here: the rules (non-empty commands, positive timeouts…) are checkJobSpec's, run by the job manager.
const step = z.object({
  run: z.string().describe("Shell command, run in the workdir"),
  env: envSchema,
  timeoutSec: z.number().optional().describe("Seconds (default: the config's jobs.defaultStepTimeoutSec, 600)"),
  idempotent: z.boolean().optional().describe("false when running it twice would repeat an outside effect (deploy, payment, message)"),
  retries: z.number().optional().describe("Extra attempts when it exits non-zero (default 0)"),
  noCheckpoint: z.boolean().optional().describe("Skip saving the workspace after it (read-only steps such as tests)"),
});

/** What an agent needs from a job: where it stands, where it ran, and the output of its last step. */
function jobSummary(v: JobView) {
  const last = v.results.at(-1);
  const failed = v.result;
  return {
    id: v.id,
    name: v.name,
    state: v.state,
    stepsDone: v.cursor,
    steps: v.steps,
    provider: v.provider,
    providers: [...new Set(v.placements.map((p) => p.provider))],
    migrations: v.migrations,
    placements: v.placements.map((p) => ({ provider: p.provider, sandboxId: p.sandboxId, endReason: p.endReason })),
    lastResult: last && { step: last.step, exitCode: last.exitCode, provider: last.provider, stdoutTail: last.stdoutTail, stderrTail: last.stderrTail },
    error: v.error,
    /** The step that failed the job, when one did. */
    failedStep: failed && { step: failed.step, exitCode: failed.exitCode, provider: failed.provider, stdoutTail: failed.stdoutTail, stderrTail: failed.stderrTail },
  };
}

/** Another runner holds the job: say so, with where it stands now. Anything else is a plain failure. */
async function conflictOrFailure(jobs: JobManagerApi, id: string, raw: unknown) {
  const err = classify(raw);
  if (err.kind !== "conflict") return failure(err);
  const now = await jobs.get(id).catch(() => undefined);
  return { ...text({ error: `conflict: ${err.message}`, job: now && jobSummary(now) }), isError: true };
}

const DEFAULT_WAIT_SEC = 45;
const waitSec = z
  .number()
  .min(0)
  .max(600)
  .optional()
  .describe(`Seconds to wait for the job to end before answering (default ${DEFAULT_WAIT_SEC}, at most 600). A job still running then goes on; poll job_status.`);

/**
 * Drives a job in this process and answers when it ends or after `wait` seconds, whichever comes
 * first. A job still running then goes on here. `known` is the job's id when the caller has one.
 */
async function follow(jobs: JobManagerApi, go: (opts: JobRunOptions) => Promise<JobView>, wait: number, known?: string) {
  let done!: Promise<JobView>;
  // Settles once this process holds the job, or with how it ended when there was nothing to claim.
  const first = new Promise<{ claimed: JobView } | { ended: JobView }>((resolve, reject) => {
    done = go({ onClaimed: (job) => resolve({ claimed: job }) });
    done.then((job) => resolve({ ended: job }), reject);
  });
  let started: { claimed: JobView } | { ended: JobView };
  try {
    started = await first;
  } catch (raw) {
    return known ? conflictOrFailure(jobs, known, raw) : failure(raw);
  }
  if ("ended" in started) return text(jobSummary(started.ended));

  const id = started.claimed.id;
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<"waiting">((ok) => (timer = setTimeout(() => ok("waiting"), wait * 1000)));
  let outcome: JobView | "waiting";
  try {
    outcome = await Promise.race([done, waited]);
  } catch (raw) {
    return conflictOrFailure(jobs, id, raw);
  } finally {
    clearTimeout(timer);
  }
  if (outcome !== "waiting") return text(jobSummary(outcome));
  // Nobody waits for the drive any more, so its failures go to stderr (stdout is the protocol).
  done.catch((raw) => console.error(`[sbr] job ${id}: ${classify(raw).message}`));
  const now = (await jobs.get(id)) ?? started.claimed;
  return text({ ...jobSummary(now), note: `Still running after ${wait} s; it goes on in the background. Poll job_status with id ${id}.` });
}

/** A glob over environment names: `*` any run of characters, `?` one. */
export function globMatch(glob: string, name: string): boolean {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`).test(name);
}

/**
 * Whether an MCP client may name this environment (config `environments.mcp.mayUse`). Throws an
 * invalid-request error saying why not. Opting out of the router's default environment (`""`) is
 * refused too: the default is the person's choice for every box, not the agent's.
 */
function checkMayUse(router: SandboxRouter, ref: string | undefined): void {
  if (ref === undefined) return;
  const cfg = router.config.environments;
  if (ref === "") {
    if (cfg.default) throw new SandboxRouterError("invalid", `this router makes every box from environment ${cfg.default}; an MCP client can't opt out of it (only a person can, in the router's config)`);
    return;
  }
  const name = ref.split("@", 1)[0]!;
  if (!cfg.mcp.mayUse.some((g) => globMatch(g, name))) {
    throw new SandboxRouterError("invalid", `environment ${name} isn't one an MCP client may use here (environments.mcp.mayUse: ${cfg.mcp.mayUse.join(", ") || "none"}); a person can allow it in the router's config`);
  }
}

/** checkMayUse, and for what makes or changes a box, that the reference names the current version (`checkCallerVersion`). */
async function checkMayMake(router: SandboxRouter, ref: string | undefined): Promise<void> {
  checkMayUse(router, ref);
  await checkCallerVersion(router, ref);
}

/** How a person widens an environment, for an error an agent reads. */
function wideningHint(router: SandboxRouter, name: string): string {
  return router.config.environments.mcp.mayPropose
    ? `only a person can widen environment ${name}: propose the change with propose_environment_change, and a person promotes it`
    : `only a person can widen environment ${name} (they edit its definition); ask them`;
}

/** What an agent should know about an environment before using it: what is set up, and what its network allows. */
function environmentBrief(v: EnvironmentVersion) {
  const e = v.spec;
  return {
    name: v.name,
    version: v.version,
    ...(e.description ? { description: e.description } : {}),
    network: e.network ?? { mode: "open" },
    setUp: {
      repos: (e.repos ?? []).map((r) => ({ url: r.url, path: r.path, ref: r.ref })),
      files: Object.keys(e.files ?? {}),
      setupScript: e.setup?.script !== undefined,
      ready: e.setup?.ready?.command,
    },
    variables: Object.keys(e.env ?? {}),
    secrets: Object.keys(e.secrets ?? {}),
  };
}

export interface McpServerOptions {
  version?: string;
  /**
   * Jobs keep driving after the tool call that started them answers, so they need a process that
   * lives on. false leaves the job tools out (the hosted router builds a router per request).
   * Default true.
   */
  jobs?: boolean;
  /**
   * false leaves out propose_environment_change, for a host that serves its own (the hosted router
   * saves drafts in Postgres, not in an environments/ directory). Default true, when config
   * environments.mcp.mayPropose is on.
   */
  proposeTool?: boolean;
  /**
   * The providers check_environment runs, given what the client named: the host's own limits (the
   * hosted router: its catalog, a few per call; src/hosted/checks.ts). Throws to refuse. Default:
   * those named, or every provider the environment routes to.
   */
  checkProviders?: (ref: string, providers?: string[]) => Promise<string[]>;
}

export function createMcpServer(router: SandboxRouter, opts: McpServerOptions | string = {}): McpServer {
  const o = typeof opts === "string" ? { version: opts } : opts;
  const server = new McpServer({ name: "sandboxrouting", version: o.version ?? packageVersion() });

  server.registerTool(
    "list_providers",
    {
      description: "List sandbox providers with their free-tier status (remaining credit, resets), availability and capabilities.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => guarded(() => router.status({ refreshUsage: true })),
  );

  server.registerTool(
    "list_strategies",
    {
      description:
        "List the routing strategies (how the router orders providers) and which one is configured. Pass a name as `strategy` to create_sandbox or run_job.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const active = strategyNameFor(router.config);
        return router.strategies().map((s) => ({ name: s.name, description: s.description, active: s.name === active }));
      }),
  );

  server.registerTool(
    "create_sandbox",
    {
      description:
        "Create a cloud sandbox. The router picks the provider, using free tiers first, and fails over if one refuses. Returns its id and the routing decision.",
      inputSchema: sandboxSpec,
    },
    (spec) =>
      guarded(async () => {
        await checkMayMake(router, spec.environment);
        let sbx;
        try {
          sbx = await router.create(spec);
        } catch (raw) {
          const err = classify(raw);
          // The merge refused the request (it asked for more than the environment gives): say who can widen it.
          const named = (spec.environment || router.config.environments.default)?.split("@", 1)[0];
          if (err.kind === "invalid" && named && err.message.startsWith(`environment ${named}: `)) throw new SandboxRouterError("invalid", `${err.message} (${wideningHint(router, named)})`, err.provider, { cause: raw });
          throw raw;
        }
        const made = sbx.environment && (await router.environments.get(`${sbx.environment.name}@${sbx.environment.version}`));
        return {
          id: sbx.id,
          provider: sbx.provider,
          route: sbx.route,
          sandbox: await sbx.info(),
          ...(made ? { environment: { ...environmentBrief(made), start: sbx.environment!.start, enforcement: sbx.environment!.network.enforcement, bringUp: sbx.environment!.bringUp } } : {}),
        };
      }),
  );

  server.registerTool(
    "list_environments",
    {
      description:
        "List the named environments you may use: for each, what is set up in a box made from it (repositories, files, a setup script) and what its network allows. Pass a name as `environment` to create_sandbox or run_job's sandbox.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const globs = router.config.environments.mcp.mayUse;
        const out = [];
        for (const s of await router.environments.list()) {
          if (!globs.some((g) => globMatch(g, s.name))) continue;
          const v = await router.environments.get(s.name);
          if (v) out.push(environmentBrief(v));
        }
        return out;
      }),
  );

  server.registerTool(
    "get_environment",
    {
      description:
        "One environment's whole definition (name, or name@version): start image or templates, variables (plain values; secrets as op:// references, never values), brokered secrets, network policy, repositories, files and setup.",
      inputSchema: { name: z.string().describe("name or name@version") },
      annotations: { readOnlyHint: true },
    },
    ({ name }) =>
      guarded(async () => {
        checkMayUse(router, name);
        const v = await router.environments.get(name);
        if (!v) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(name)} not found`);
        return v;
      }),
  );

  server.registerTool(
    "plan_environment",
    {
      description:
        "Which providers can make a box from an environment, and how (start, network enforcement, setup, repositories, variables), or why each can't; plus the order the router would try them in. Nothing is created.",
      inputSchema: {
        name: z.string().describe("name or name@version"),
        spec: z.object(sandboxSpec).omit({ environment: true }).optional().describe("Request fields to merge over the environment, as create_sandbox would"),
      },
      annotations: { readOnlyHint: true },
    },
    ({ name, spec }) =>
      guarded(async () => {
        checkMayUse(router, name);
        const r = await router.environments.plan(name, spec ?? {});
        return {
          name: r.name,
          version: r.version,
          order: r.route.ordered.map((e) => ({ provider: e.provider, lane: e.lane })),
          providers: r.providers.map((p) => (p.skipped !== undefined ? { provider: p.provider, skipped: p.skipped } : { provider: p.provider, plan: p.plan })),
        };
      }),
  );

  /** A build as an agent needs it: where it stands, why, and how big. */
  const buildBrief = (b: BuildView) => ({
    provider: b.provider,
    status: b.status,
    usable: b.usable,
    ...(b.current !== undefined ? { current: b.current } : {}),
    ...(b.why ? { why: b.why } : {}),
    attempts: b.attempts,
    ...(b.ref ? { ref: b.ref } : {}),
    ...(b.bytes !== undefined ? { bytes: b.bytes } : {}),
    ...(b.buildMs !== undefined ? { buildMs: b.buildMs } : {}),
    ...(b.lastError ? { lastError: b.lastError } : {}),
    createdAt: b.createdAt,
    ...(b.readyAt ? { readyAt: b.readyAt } : {}),
  });

  server.registerTool(
    "prepare_environment",
    {
      description:
        "Set an environment up once per provider and keep the result (a prepared artifact), so later boxes from it start with setup already done. Queues a build on each provider (default: every provider routing would use that can prepare); builds run in the background, so poll environment_builds. Spends the provider's free tier or credit and its storage like a box would.",
      inputSchema: {
        name: z.string().describe("name or name@version"),
        providers: z.array(z.string()).optional().describe("Only these provider ids"),
        wait: z.boolean().optional().describe(o.jobs === false ? "Ignored here: builds run in the background" : "Run the builds here and answer once each is ready or failed (can take minutes)"),
      },
    },
    ({ name, providers, wait }) =>
      guarded(async () => {
        checkMayUse(router, name);
        const r = await router.environments.prepare(name, { ...(providers ? { providers } : {}), wait: wait === true && o.jobs !== false });
        return { name: r.name, version: r.version, builds: r.builds.map(buildBrief), skipped: r.skipped };
      }),
  );

  server.registerTool(
    "environment_builds",
    {
      description:
        "An environment's prepared builds per provider: queued, building, ready (a create there starts from it, setup done), stale, retrying, failed (with why) or retired.",
      inputSchema: { name: z.string().describe("name or name@version") },
      annotations: { readOnlyHint: true },
    },
    ({ name }) =>
      guarded(async () => {
        checkMayUse(router, name);
        return (await router.environments.builds(name)).map(buildBrief);
      }),
  );

  server.registerTool(
    "switch_sandbox_network",
    {
      description:
        "Narrow a running sandbox's network: switch it to another environment's network (from list_environments) or to a policy you give, live, on providers that can change a running box's policy. You can only narrow: a switch that would let the box reach anything it can't reach now is refused (only a person can widen it).",
      inputSchema: {
        id: z.string().describe("Sandbox id from create_sandbox"),
        environment: z.string().optional().describe("Take this environment's network (name or name@version)"),
        network: z
          .object({
            mode: z.enum(["none", "limited", "open"]),
            allow: z.array(z.string()).optional(),
            presets: z.array(z.string()).optional(),
            deny: z.array(z.string()).optional(),
            minEnforcement: z.enum(["provider", "router", "advisory"]).optional(),
            dns: z.boolean().optional(),
          })
          .optional()
          .describe("Or this policy: none (no egress), limited (only allow and presets), open"),
      },
    },
    ({ id, environment, network }) =>
      guarded(async () => {
        if ((environment === undefined) === (network === undefined)) throw new SandboxRouterError("invalid", "give environment or network, not both");
        if (environment !== undefined) await checkMayMake(router, environment);
        return router.switchNetwork(id, environment !== undefined ? { environment } : { network: network! }, { mayWiden: false });
      }),
  );

  if (router.config.environments.mcp.mayCheck) {
    server.registerTool(
      "check_environment",
      {
        description:
          "Verify an environment on live boxes: makes a box from it on each provider (default: every provider it routes to), probes from inside that its network allows what it should and blocks the rest (also after root flushes the firewall), and that its variables are there, then kills the boxes. Each row passes, fails or is skipped with why. Creates real boxes.",
        inputSchema: {
          name: z.string().describe("name or name@version"),
          providers: z.array(z.string()).optional().describe("Only these provider ids"),
        },
      },
      ({ name, providers }) =>
        guarded(async () => {
          checkMayUse(router, name);
          const chosen = o.checkProviders ? await o.checkProviders(name, providers) : providers;
          return router.environments.check(name, chosen?.length ? { providers: chosen } : {});
        }),
    );
  }

  if (router.config.environments.mcp.mayPropose && o.proposeTool !== false) {
    server.registerTool(
      "propose_environment_change",
      {
        description:
          "Propose a new definition for an environment (or a new environment): it is saved as a draft that no box can use until a person reviews and promotes it. Give the whole definition (get_environment's spec, changed). Returns what the draft would allow that the current version doesn't. Use it when the work needs a host, secret or tool the environment doesn't give; never retry a blocked request around it.",
        inputSchema: {
          name: z.string().describe("The environment's name"),
          spec: z.record(z.unknown()).describe("The whole definition: scripts and file contents inline, secrets as op:// references only"),
        },
      },
      ({ name, spec }) =>
        guarded(async () => {
          checkMayUse(router, name);
          const current = await router.environments.get(name);
          const draft = await router.environments.propose(name, spec);
          return {
            draft: { name: draft.name, hash: draft.hash },
            widens: widenings(current?.spec, draft.spec),
            next: `Saved as a draft; no box uses it. A person reviews it and runs: sbr environment promote ${name}`,
          };
        }),
    );
  }

  server.registerTool(
    "run_command",
    {
      description: "Run a shell command in a sandbox and return stdout, stderr and the exit code.",
      inputSchema: {
        id: z.string().describe("Sandbox id from create_sandbox"),
        command: z.string(),
        cwd: z.string().optional(),
        env: envSchema,
        timeoutSec: z.number().int().positive().optional(),
      },
    },
    ({ id, command, ...opts }) => guarded(async () => (await router.connect(id)).commands.run(command, opts)),
  );

  server.registerTool(
    "read_file",
    { description: "Read a text file from a sandbox.", inputSchema: { id: z.string(), path: z.string() }, annotations: { readOnlyHint: true } },
    // Masked like command output: a file is another way to print a secret.
    ({ id, path }) => guarded(async () => router.secrets.mask(await (await router.connect(id)).files.read(path))),
  );

  server.registerTool(
    "write_file",
    { description: "Write a text file in a sandbox (parent directories are created).", inputSchema: { id: z.string(), path: z.string(), content: z.string() } },
    ({ id, path, content }) =>
      guarded(async () => {
        await (await router.connect(id)).files.write(path, content);
        return `wrote ${path}`;
      }),
  );

  server.registerTool(
    "list_files",
    { description: "List a directory in a sandbox.", inputSchema: { id: z.string(), path: z.string().default(".") }, annotations: { readOnlyHint: true } },
    ({ id, path }) => guarded(async () => (await router.connect(id)).files.list(path)),
  );

  server.registerTool(
    "get_url",
    { description: "Public URL for a port inside a sandbox.", inputSchema: { id: z.string(), port: z.number().int().positive() } },
    ({ id, port }) => guarded(async () => (await router.connect(id)).getUrl(port)),
  );

  server.registerTool(
    "set_timeout",
    { description: "Keep a sandbox alive for timeoutSec more seconds from now.", inputSchema: { id: z.string(), timeoutSec: z.number().int().positive() } },
    ({ id, timeoutSec }) =>
      guarded(async () => {
        const sbx = await router.connect(id);
        await sbx.setTimeout(timeoutSec);
        return sbx.info();
      }),
  );

  server.registerTool(
    "list_sandboxes",
    {
      description: "List sandboxes the router created (live ones, or all with all=true), with provider and cost so far.",
      inputSchema: { all: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ all }) => guarded(() => router.list({ all })),
  );

  server.registerTool(
    "kill_sandbox",
    { description: "Stop and delete a sandbox.", inputSchema: { id: z.string() }, annotations: { destructiveHint: true } },
    ({ id }) =>
      guarded(async () => {
        await router.kill(id);
        return `killed ${id}`;
      }),
  );

  server.registerTool(
    "move_sandbox",
    {
      description:
        "Move a running sandbox to a new box: its workdir is copied over, then the old box is killed. Returns the new sandbox (a new id).",
      inputSchema: {
        id: z.string(),
        workdir: z.string().optional().describe('Directory to carry over; relative paths are under $HOME (default "work")'),
      },
      annotations: { destructiveHint: true },
    },
    ({ id, workdir }) =>
      guarded(async () => {
        const sbx = await router.move(id, { workdir });
        return { id: sbx.id, provider: sbx.provider, route: sbx.route, sandbox: await sbx.info() };
      }),
  );

  if (router.secrets.configured) {
    server.registerTool(
      "list_secret_refs",
      {
        description:
          "Find 1Password references to pass in env (never secret values). No arguments: the vaults you may use. With vault: its items. With vault and item: the item's fields, each with its op:// reference. Names and references only; values are never shown.",
        inputSchema: { vault: z.string().optional().describe("Vault title or id"), item: z.string().optional().describe("Item title or id (needs vault)") },
        annotations: { readOnlyHint: true },
      },
      ({ vault, item }) =>
        guarded(async () => {
          if (item && !vault) throw new SandboxRouterError("invalid", "item needs vault");
          return router.secrets.list({ ...(vault ? { vault } : {}), ...(item ? { item } : {}) });
        }),
    );
  }

  if (o.jobs !== false) registerJobTools(server, router.jobs, (ref) => checkMayMake(router, ref));

  return server;
}

/** run_job, list_jobs, job_status, resume_job and cancel_job. */
function registerJobTools(server: McpServer, jobs: JobManagerApi, check?: (environment: string | undefined) => Promise<void>): void {
  server.registerTool(
    "run_job",
    {
      description:
        "Run shell steps in a sandbox. The workdir is saved after each step; when the box dies, its provider refuses, or it runs out of time or free credit, the job continues on another box from the last saved step. Waits up to waitSec for the end, then returns the state, where it ran, how often it moved, and the output of the last step that succeeded and of the step that failed it, if one did. A job still running then goes on: poll job_status with its id.",
      inputSchema: {
        name: z.string().optional(),
        sandbox: z.object(sandboxSpec).optional().describe("Where the boxes go (same fields as create_sandbox)"),
        workdir: z.string().optional().describe('Carried from box to box; relative paths are under $HOME (default "work")'),
        files: z.record(z.string()).optional().describe("Initial workspace: path under the workdir → UTF-8 content"),
        setup: z.array(step).optional().describe("Run on every new box before the workspace is restored (installs); must be safe to repeat"),
        steps: z.array(step).describe("Run in order; a step is the unit of retry"),
        env: envSchema,
        waitSec,
      },
    },
    ({ waitSec: wait, ...spec }) =>
      asAgentCall(async () => {
        try {
          await check?.(spec.sandbox?.environment);
        } catch (raw) {
          return failure(raw);
        }
        return follow(jobs, (opts) => jobs.run(spec as JobSpec, opts), wait ?? DEFAULT_WAIT_SEC);
      }),
  );

  server.registerTool(
    "list_jobs",
    {
      description: "List jobs (unfinished ones, or all with all=true): state, steps done, current provider and moves.",
      inputSchema: { all: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    ({ all }) =>
      guarded(async () =>
        (await jobs.list({ all })).map((v) => ({
          id: v.id,
          name: v.name,
          state: v.state,
          stepsDone: v.cursor,
          steps: v.steps,
          provider: v.provider,
          migrations: v.migrations,
          error: v.error,
          updatedAt: v.updatedAt,
        })),
      ),
  );

  server.registerTool(
    "job_status",
    {
      description: "Where a job stands: state, steps done, its boxes and why each ended, recent history, and the output of the last step that succeeded and of the step that failed it, if one did.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ id }) =>
      guarded(async () => {
        const view = await jobs.get(id);
        if (!view) throw new SandboxRouterError("not_found", `no job ${id}`);
        return { ...jobSummary(view), history: view.history.slice(-10) };
      }),
  );

  server.registerTool(
    "resume_job",
    {
      description:
        "Take over a queued or orphaned job (its runner died) and drive it on from where it was recorded. Waits up to waitSec like run_job. A job that already ended is returned as it ended.",
      inputSchema: { id: z.string(), waitSec },
    },
    ({ id, waitSec: wait }) => asAgentCall(() => follow(jobs, (opts) => jobs.resume(id, opts), wait ?? DEFAULT_WAIT_SEC, id)),
  );

  server.registerTool(
    "cancel_job",
    {
      description: "Cancel a job and kill its box. A job that already ended is returned as it ended.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ id }) => guarded(async () => jobSummary(await jobs.cancel(id))),
  );
}

export async function serveMcpStdio(router: SandboxRouter): Promise<void> {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  await createMcpServer(router).connect(new StdioServerTransport());
}
