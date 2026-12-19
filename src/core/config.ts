// Router configuration: which providers are on, how to rank them, and overrides for
// free-tier terms and prices (they change, and accounts differ).

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { defaultHome } from "./ledger.js";
import { ENVIRONMENT_NAME, environmentSourceSchema } from "./environments/schema.js";

const freeTierSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("one-time-credit"), usd: z.number().nonnegative() }),
  z.object({ kind: z.literal("monthly-credit"), usd: z.number().nonnegative() }),
  z.object({ kind: z.literal("monthly-hours"), hours: z.number().nonnegative() }),
  z.object({ kind: z.literal("unlimited") }),
]);

const providerConfigSchema = z
  .object({
    /** false turns a provider off; true turns on one that is off by default (`info.offByDefault`). */
    enabled: z.boolean().optional(),
    /** Lower goes first among providers in the same lane. Default 100. */
    priority: z.number().optional(),
    /** Allow paid usage on this provider (overrides the global setting). */
    allowPaid: z.boolean().optional(),
    /** Free tier override, e.g. a plan with more credit. */
    freeTier: freeTierSchema.optional(),
    concurrency: z.number().int().positive().optional(),
    /** Credit already spent before the router started tracking (one-time credits). */
    usedBeforeUsd: z.number().nonnegative().optional(),
    pricing: z
      .object({
        vcpuSecondUsd: z.number().nonnegative().optional(),
        gibSecondUsd: z.number().nonnegative().optional(),
        sandboxSecondUsd: z.number().nonnegative().optional(),
        /** `active-cpu` when the provider bills only the CPU time used (memory still by wall clock). */
        billing: z.enum(["wall", "active-cpu"]).optional(),
        /** Expected busy share of the vCPUs for `active-cpu` billing, 0..1 (default routing.activeCpuShare). */
        activeCpuShare: z.number().min(0).max(1).optional(),
      })
      .optional(),
    /** Adapter-specific options (e.g. openci `url`, Fly `app`). */
    options: z.record(z.unknown()).optional(),
    /** Isolation override, e.g. `gvisor` for Docker with `runtime: "runsc"`, or your openci workers'. */
    isolation: z.enum(["container", "gvisor", "microvm", "vm"]).optional(),
    /**
     * Brokered-secret protection override, e.g. `sealed` for a provider whose egress you locked
     * to the broker yourself (a VPC rule, a Kubernetes NetworkPolicy). See docs/brokered-secrets.md.
     */
    secretProtection: z.enum(["injected", "brokered", "sealed", "native"]).optional(),
    /**
     * Egress the router can't set per box but an operator did (a template, an account or VPC
     * policy): `none` (no egress at all) or `egress-to-proxy` (locked to the router's proxy,
     * `secrets.broker.proxyUrl`). `sbr environment check` verifies it. See docs/environments.md, "Network".
     */
    network: z
      .object({ declared: z.enum(["none", "egress-to-proxy"]) })
      .strict()
      .optional(),
  })
  .strict();

const secretPresetSchema = z
  .object({
    hosts: z.array(z.string().min(1)).min(1),
    header: z.string().min(1).default("Authorization"),
    format: z.string().min(1).default("Bearer {value}"),
    baseUrlEnv: z.string().min(1).optional(),
    baseUrlPath: z.string().optional(),
    keyEnv: z.array(z.string().min(1)).default([]),
  })
  .strict();

/** The router's secret broker (docs/brokered-secrets.md). Off until `url` is set. */
const brokerSchema = z
  .object({
    /** The broker's URL as sandboxes reach it, e.g. https://broker.example.com. */
    url: z.string().url().optional(),
    /** Where the router asks for grants, when it differs from `url` (a private address). */
    adminUrl: z.string().url().optional(),
    /** Weakest protection a request with `secrets` accepts, unless it asks otherwise. */
    minProtection: z.enum(["brokered", "sealed", "native"]).default("brokered"),
    /**
     * Let providers that inject secrets themselves carry them (the provider then holds the value
     * for the sandbox's life). false sends every brokered secret through the broker instead.
     */
    nativeInjection: z.boolean().default(true),
    /**
     * Who reads a reference: `broker` (default: the value goes 1Password → broker → API) or
     * `router` (resolved here and sent to the broker over TLS, for a broker with no 1Password sign-in).
     */
    resolve: z.enum(["broker", "router"]).default("broker"),
    /** More presets, or overrides of the built-in ones, by name. */
    presets: z.record(secretPresetSchema).default({}),
    /**
     * The broker's forward proxy as sandboxes reach it: `https://broker.example.com:8443` (TLS to
     * the proxy, the default `sbr broker` serves on its own port) or `http://…`. Set, a sandbox
     * whose provider can lock its egress to one host may have an environment's network policy
     * enforced by the proxy (docs/environments.md, "Network": `router`).
     */
    proxyUrl: z
      .string()
      .url()
      .refine((u) => /^https?:\/\//.test(u), "proxyUrl is http:// or https://")
      .optional(),
    /** The proxy's static addresses, for providers whose allowlists take only IPs or CIDRs (Koyeb, Beam). */
    proxyAddresses: z.array(z.string().ip()).optional(),
  })
  .strict()
  .default({});

/** How providers are ranked and when a failing one is benched. See docs/routing.md. */
const routingSchema = z
  .object({
    /** Strategy name: free-first, cheapest, balanced, fastest, spread, or one you registered. */
    strategy: z.string().optional(),
    /**
     * Expected busy share of the vCPUs, 0..1, used to rank providers that bill only active CPU
     * (`pricing.billing: "active-cpu"`). Default 0.3. Reservations still hold wall clock.
     */
    activeCpuShare: z.number().min(0).max(1).optional(),
    /** Weights of the `balanced` strategy's within-lane score. */
    weights: z
      .object({
        freeValue: z.number().nonnegative().default(1),
        health: z.number().nonnegative().default(1),
        speed: z.number().nonnegative().default(0.5),
        coverage: z.number().nonnegative().default(0.5),
        load: z.number().nonnegative().default(0.25),
      })
      .strict()
      .default({}),
    circuitBreaker: z
      .object({
        /** Consecutive infrastructure failures that open a provider's circuit. 0 turns it off. */
        failures: z.number().int().nonnegative().default(3),
        /** How long the circuit stays open after it trips; doubles per further failure. */
        cooldownSec: z.number().positive().default(120),
        maxCooldownSec: z.number().positive().default(1800),
      })
      .strict()
      .default({}),
    /** Infrastructure outcomes kept per provider for health and the circuit breaker. */
    healthSamples: z.number().int().positive().default(50),
  })
  .strict()
  .default({});

/** Defaults for jobs (multi-step work that moves between boxes). Each job can override them. */
export const jobPolicySchema = z
  .object({
    /** `every-step`: checkpoint the workdir after each step. `on-migrate`: only before a planned move. */
    checkpoint: z.enum(["every-step", "on-migrate"]).default("every-step"),
    /** Box changes allowed per job before it fails. */
    maxMigrations: z.number().int().nonnegative().default(5),
    /** Attempts per step for infrastructure failures (box lost, provider refused), on any box. */
    maxStepAttempts: z.number().int().positive().default(3),
    defaultStepTimeoutSec: z.number().int().positive().default(600),
    /** A step starts only if the box has its timeout plus this much life left. */
    deadlineMarginSec: z.number().int().nonnegative().default(60),
    /** How long a runner's claim on a job lasts without renewal. */
    leaseSec: z.number().int().positive().default(60),
    /** How long a job waits for capacity (rate limits, full free tiers) before failing. */
    maxWaitSec: z.number().int().nonnegative().default(300),
    /** Move off a paid box at a step boundary when a free one is available. */
    rebalance: z.boolean().default(false),
    /** On exit 137 (killed, usually out of memory), move to a box with twice the memory. */
    growMemoryOnOom: z.boolean().default(false),
    maxMemoryMiB: z.number().int().positive().default(16384),
    maxCheckpointBytes: z.number().int().positive().default(256 * 1024 * 1024),
  })
  .strict();

/** Environments: named, versioned box setups (docs/environments.md). */
const environmentsSchema = z
  .object({
    /** Applied to a request that names no environment. Unset by default; a request's `environment: ""` opts out. */
    default: z.string().min(1).optional(),
    /** The directory of `<name>.json` definitions. Relative to the config file. Default `environments` next to it. */
    dir: z.string().min(1).optional(),
    /** A few small definitions inline, by name. The same name here and in `dir` is an error. */
    definitions: z
      .record(environmentSourceSchema)
      .superRefine((defs, ctx) => {
        for (const k of Object.keys(defs)) {
          if (!ENVIRONMENT_NAME.test(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [k], message: `"${k}" is not an environment name (a-z, 0-9 and '-', at most 64)` });
        }
      })
      .default({}),
    /** Attempts per prepared build before it stays failed. */
    maxBuildAttempts: z.number().int().positive().default(3),
    /** Prepared artifacts kept per provider (the sweep retires the least recently used beyond it). */
    maxPreparedPerProvider: z.number().int().positive().default(20),
    /** A prepared build of a superseded version is retired this long after it was last used. */
    retireAfterSec: z.number().int().nonnegative().default(86_400),
    /** More network presets, or overrides of the built-in ones, by name. */
    networkPresets: z.record(z.object({ hosts: z.array(z.string().min(1)).min(1) }).strict()).default({}),
    mcp: z
      .object({
        /** Environments an MCP client may name (globs). Default any. */
        mayUse: z.array(z.string().min(1)).default(["*"]),
        /** Let an MCP client save a draft version for a person to promote. */
        mayPropose: z.boolean().default(false),
        /** Let an MCP client run `check_environment`, which creates a box per provider. Off by default. */
        mayCheck: z.boolean().default(false),
      })
      .strict()
      .default({}),
    /**
     * `sbr environment check` results (docs/environments.md, "Checking it"): how long a recorded
     * result counts for routing, and checks to run on a schedule (`sbr serve`, the hosted router's
     * POST /internal/checks, or `router.environments.runScheduledChecks()`).
     */
    checks: z
      .object({
        /** A recorded result older than this is ignored: a failed network check stops downgrading its provider. */
        maxAgeDays: z.number().positive().default(30),
        schedule: z
          .array(
            z
              .object({
                /** The environment to check (`name`; the current version at each run). */
                environment: z.string().min(1),
                /** Providers to check it on. Default: every provider routing would use for it (a downgraded one included). */
                providers: z.array(z.string().min(1)).min(1).optional(),
                /** Due once the environment's latest check on a provider is this old. */
                everyHours: z.number().positive(),
              })
              .strict(),
          )
          .default([]),
      })
      .strict()
      .default({}),
    /** Let `sbr serve` take writes to definitions over REST. Off: definitions are files. */
    restWrites: z.boolean().default(false),
    /**
     * Let REST and MCP callers name an environment's earlier version (`name@version`). Off: they
     * get only the current one, so narrowing an environment can't be undone by asking for the old
     * hash. The SDK and the CLI (a person's surfaces) always may; jobs and moves keep the version
     * they pinned whatever this says.
     */
    allowOldVersions: z.boolean().default(false),
    /**
     * `lazy`: the first create on a provider queues a prepared build there. `explicit`: only
     * `sbr environment prepare`. Unset: lazy for `sbr serve`, explicit for the
     * one-shot CLI and the SDK (`RouterOptions.prepare`, `router.setPrepareDefault`).
     */
    prepare: z.enum(["lazy", "explicit"]).optional(),
    /**
     * The OCI image tier (docs/environments.md, "Images"): build `FROM <image>` + files + setup
     * with local Docker, tagged `<registry>/sbr-<env>:<hash12>`. Pushed only with `registry`; without
     * one the image stays local and only the docker provider starts from it.
     */
    imageBuilder: z
      .object({
        via: z.literal("docker"),
        /** Where to push, e.g. ghcr.io/acme/sbr-envs. Unset: build and tag locally, push nothing. */
        registry: z
          .string()
          .regex(/^[a-z0-9.-]+(:[0-9]+)?(\/[a-z0-9._-]+)*$/, "a registry and path, e.g. ghcr.io/acme/sbr-envs")
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .default({});

export const configSchema = z
  .object({
    /** Legacy name for `routing.strategy` (`free-first` or `cheapest`); `routing.strategy` wins. */
    policy: z.string().optional(),
    routing: routingSchema,
    jobs: jobPolicySchema.default({}),
    /** Allow paid usage once free usage is gone. Off by default: free tiers are enforced. */
    allowPaid: z.boolean().default(false),
    /** Most paid spend (USD) per calendar month across providers, when allowPaid is on. */
    maxPaidUsdPerMonth: z.number().nonnegative().optional(),
    /** Where your own hardware (local Docker, openci) goes: before cloud free tiers, after, or never. */
    selfHosted: z.enum(["first", "after-free", "never"]).default("after-free"),
    defaults: z
      .object({
        timeoutSec: z.number().int().positive().default(300),
        cpu: z.number().positive().optional(),
        memoryMiB: z.number().int().positive().optional(),
      })
      .default({}),
    providers: z.record(providerConfigSchema).default({}),
    /** Bearer token required by `sbr serve`. */
    serverToken: z.string().optional(),
    /**
     * Secret references (`op://vault/item/field`) wherever a secret value goes: provider variables
     * and a sandbox's or a command's env. See docs/1password.md.
     */
    secrets: z
      .object({
        onepassword: z
          .object({
            /** `cli`: the `op` CLI. `sdk`: @1password/sdk. `auto`: the SDK with OP_SERVICE_ACCOUNT_TOKEN, else the CLI. */
            via: z.enum(["auto", "cli", "sdk"]).default("auto"),
            /** The account to use (CLI `--account`; the desktop app for the SDK). */
            account: z.string().min(1).optional(),
            /** The `op` binary. Default `op` on PATH. */
            cliPath: z.string().min(1).optional(),
            /** How long a resolved value is kept in memory. */
            cacheTtlSec: z.number().int().nonnegative().default(600),
            /**
             * References a caller (an agent, a REST client) may put in a sandbox, e.g.
             * `op://Sandbox/*`; `env:<id>` for a 1Password Environment. Unset: any, and an MCP
             * client is warned once. Provider variables from the environment aren't limited by it.
             */
            allow: z.array(z.string().min(1)).max(100).optional(),
            /**
             * Refuse a caller's references (a sandbox's, command's or job's env, and envFrom) when
             * `allow` is unset. Default false: they are resolved. Provider variables from the
             * environment aren't affected.
             */
            requireAllow: z.boolean().default(false),
            /**
             * Refuse a caller's references in `env`/`envFrom`, which put the value in the box:
             * callers must use `secrets` (brokered). Default false.
             */
            brokerOnly: z.boolean().default(false),
            /**
             * Broker a caller's `env` reference instead of injecting it when its variable is one a
             * preset reads (OPENAI_API_KEY…). Default false.
             */
            autoBroker: z.boolean().default(false),
          })
          .strict()
          .default({}),
        broker: brokerSchema,
        /** Replace resolved values with *** in command output. */
        mask: z.boolean().default(true),
      })
      .strict()
      .default({}),
    /**
     * Send ledger events (sandbox lifecycles, marks, health, job moves) to a sandboxrouting back
     * end for its dashboard. Off unless `url` and `token` are set (also SBR_REPORT_URL and
     * SBR_REPORT_TOKEN). Only ids, providers, sizes, times, states and prices leave the machine,
     * plus the metadata keys listed here. See src/report/.
     */
    environments: environmentsSchema,
    report: z
      .object({
        url: z.string().url().optional(),
        token: z.string().min(1).optional(),
        metadataKeys: z.array(z.string().min(1).max(128)).max(32).default([]),
        enabled: z.boolean().default(true),
      })
      .strict()
      .optional(),
  })
  .strict();

export type RouterConfig = z.infer<typeof configSchema>;
export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type RoutingConfig = RouterConfig["routing"];
export type JobPolicy = z.infer<typeof jobPolicySchema>;
export type EnvironmentsConfig = RouterConfig["environments"];

export const DEFAULT_STRATEGY = "free-first";

/** The one place that decides which strategy a request uses. */
export function strategyNameFor(config: RouterConfig, spec?: { strategy?: string }): string {
  return spec?.strategy ?? config.routing.strategy ?? config.policy ?? DEFAULT_STRATEGY;
}

export function parseConfig(input: unknown): RouterConfig {
  return configSchema.parse(input ?? {});
}

/**
 * Loads config from `$SBR_CONFIG`, else `./sandboxrouting.json`, else `$SBR_HOME/config.json`.
 * Missing files mean defaults. `SBR_ALLOW_PAID=1` turns on paid usage for one invocation.
 */
export async function loadConfig(env: Record<string, string | undefined> = process.env, cwd = process.cwd()): Promise<RouterConfig> {
  return (await loadConfigFile(env, cwd)).config;
}

/** As loadConfig, and which file it read (undefined: none, defaults). Relative paths in config are relative to it. */
export async function loadConfigFile(env: Record<string, string | undefined> = process.env, cwd = process.cwd()): Promise<{ config: RouterConfig; path?: string }> {
  const candidates = env["SBR_CONFIG"]
    ? [env["SBR_CONFIG"]]
    : [join(cwd, "sandboxrouting.json"), join(defaultHome(env), "config.json")];
  let raw: unknown = {};
  let found: string | undefined;
  for (const path of candidates) {
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
      found = path;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && !env["SBR_CONFIG"]) continue;
      throw new Error(`reading ${path}: ${(err as Error).message}`);
    }
  }
  const config = parseConfig(raw);
  if (env["SBR_ALLOW_PAID"] === "1" || env["SBR_ALLOW_PAID"] === "true") config.allowPaid = true;
  if (env["SBR_SERVER_TOKEN"]) config.serverToken = env["SBR_SERVER_TOKEN"];
  if (env["SBR_REPORT_URL"] || env["SBR_REPORT_TOKEN"] || env["SBR_REPORT"]) {
    const report = (config.report ??= { metadataKeys: [], enabled: true });
    if (env["SBR_REPORT_URL"]) report.url = env["SBR_REPORT_URL"];
    if (env["SBR_REPORT_TOKEN"]) report.token = env["SBR_REPORT_TOKEN"];
    if (env["SBR_REPORT"] === "0" || env["SBR_REPORT"] === "false") report.enabled = false;
  }
  return found === undefined ? { config } : { config, path: resolve(cwd, found) };
}
