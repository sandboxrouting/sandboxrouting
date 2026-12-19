// The environment definition's schema (types.ts), strict: an unknown key is an error, so a typo
// never silently means "not set". Two forms:
//
//   source: as a person writes it (config `environments.definitions`, an `environments/<name>.json`
//           file, or an SDK object): `setup.script` may be `{ "file": "x.sh" }` and a file may be
//           `{ "path": "…" }`, both read relative to the definition's file when it is loaded;
//   stored: after loading, which is what is hashed and versioned: scripts and files read in.
//
// Secret bindings are references only in definitions that are stored: a `value` is refused (the SDK
// may pass one in an inline environment, like `SandboxSpec.secrets`).

import { z } from "zod";
import { parseNetworkEntry } from "./entries.js";
import { LOCKABLE_FIELDS, type EnvironmentSpec } from "./types.js";

export const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const environmentNameSchema = z.string().regex(ENVIRONMENT_NAME, "an environment name is 1 to 64 of a-z, 0-9 and '-', starting with a letter or digit");

const CAPABILITIES = ["ports", "pause", "customImage", "gpu", "snapshot", "fileList", "extendTimeout"] as const;
const ISOLATIONS = ["container", "gvisor", "microvm", "vm"] as const;
const PROTECTIONS = ["injected", "brokered", "sealed", "native"] as const;
const ROUTER_PREFIX = "sandboxrouting.";

const destination = z.string().superRefine((s, ctx) => {
  const e = parseNetworkEntry(s);
  if (typeof e === "string") ctx.addIssue({ code: z.ZodIssueCode.custom, message: e });
});

export const networkPolicySchema = z
  .object({
    mode: z.enum(["none", "limited", "open"]),
    allow: z.array(destination).max(1000).optional(),
    presets: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a preset name is a-z, 0-9 and '-'")).max(100).optional(),
    deny: z.array(destination).max(1000).optional(),
    minEnforcement: z.enum(["provider", "router", "advisory"]).optional(),
    dns: z.boolean().optional(),
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.mode !== "limited" && (n.allow?.length || n.presets?.length)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `allow and presets only mean something with mode "limited" (this is "${n.mode}")` });
    }
  });

const bindingSchema = z
  .object({
    ref: z.string().min(1).optional(),
    value: z.string().optional(),
    preset: z.string().min(1).optional(),
    hosts: z.array(z.string().min(1)).optional(),
    header: z.string().min(1).optional(),
    format: z.string().min(1).optional(),
    placeholder: z.string().min(1).optional(),
    baseUrlEnv: z.string().min(1).optional(),
    baseUrlPath: z.string().optional(),
  })
  .strict();

const boxPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes("\0"), "a path may not contain NUL");

const repoSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((u) => u.startsWith("https://"), "a repository URL is https://…")
      .refine((u) => {
        try {
          const url = new URL(u);
          return !url.username && !url.password;
        } catch {
          return false;
        }
      }, "no credentials in a repository URL: name a binding in secrets with auth.secret"),
    ref: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9._/-]+$/, "a ref is a branch, tag or commit id")
      .refine((r) => !r.startsWith("-") && !r.includes(".."), "not a ref")
      .optional(),
    path: boxPath.refine((p) => !p.split("/").includes(".."), "a repository path may not contain ..").optional(),
    depth: z.number().int().nonnegative().optional(),
    auth: z.object({ secret: z.string().min(1) }).strict().optional(),
    via: z.enum(["archive", "git"]).optional(),
    bake: z.boolean().optional(),
  })
  .strict();

const mode = z.number().int().min(0).max(0o7777).optional();
const storedFile = z.union([
  z.object({ content: z.string(), encoding: z.enum(["utf8", "base64"]).optional(), mode }).strict(),
  z.object({ path: z.string().min(1), mode }).strict(),
]);
const storedFileOnly = z.object({ content: z.string(), encoding: z.enum(["utf8", "base64"]).optional(), mode }).strict();

const readySchema = z
  .object({
    command: z.string().min(1),
    timeoutSec: z.number().positive().max(86_400).optional(),
    intervalSec: z.number().positive().max(3600).optional(),
  })
  .strict();

function setupSchema(script: z.ZodTypeAny) {
  return z
    .object({
      script: script.optional(),
      asRoot: z.boolean().optional(),
      cwd: boxPath.optional(),
      timeoutSec: z.number().int().positive().max(86_400).optional(),
      ready: readySchema.optional(),
      network: networkPolicySchema.optional(),
      cacheable: z.boolean().optional(),
    })
    .strict();
}

interface Form {
  /** `setup.script` may be `{file}` and files `{path}` (source), or both must be read in (stored). */
  source: boolean;
  /** Secret bindings may carry a `value` (an SDK caller's inline environment only). */
  values: boolean;
}

function bodySchema(form: Form) {
  return z
    .object({
      name: environmentNameSchema.optional(),
      description: z.string().max(2000).optional(),
      image: z.string().min(1).optional(),
      template: z.record(z.string().min(1)).optional(),
      os: z.enum(["linux", "macos"]).optional(),
      cpu: z.number().positive().optional(),
      memoryMiB: z.number().int().positive().optional(),
      timeoutSec: z.number().int().positive().optional(),
      maxTimeoutSec: z.number().int().positive().optional(),
      execTimeoutSec: z.number().positive().optional(),
      env: z.record(z.string()).optional(),
      envFrom: z.array(z.object({ onepassword: z.object({ environment: z.string().min(1) }).strict() }).strict()).optional(),
      secrets: z.record(bindingSchema).optional(),
      minSecretProtection: z.enum(PROTECTIONS).optional(),
      network: networkPolicySchema.optional(),
      repos: z.array(repoSchema).max(50).optional(),
      files: z.record(boxPath, form.source ? storedFile : storedFileOnly).optional(),
      setup: setupSchema(form.source ? z.union([z.string(), z.object({ file: z.string().min(1) }).strict()]) : z.string()).optional(),
      minIsolation: z.enum(ISOLATIONS).optional(),
      needs: z.array(z.enum(CAPABILITIES)).optional(),
      providers: z.array(z.string().min(1)).optional(),
      exclude: z.array(z.string().min(1)).optional(),
      prefer: z.array(z.string().min(1)).optional(),
      avoid: z.array(z.string().min(1)).optional(),
      region: z.string().min(1).optional(),
      strategy: z.string().min(1).optional(),
      metadata: z.record(z.string()).optional(),
      locked: z.array(z.enum(LOCKABLE_FIELDS as [string, ...string[]])).optional(),
    })
    .strict()
    .superRefine((e, ctx) => {
      const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
      if (e.timeoutSec !== undefined && e.maxTimeoutSec !== undefined && e.timeoutSec > e.maxTimeoutSec) {
        issue(["timeoutSec"], `timeoutSec ${e.timeoutSec} is over maxTimeoutSec ${e.maxTimeoutSec}`);
      }
      for (const [k, b] of Object.entries(e.secrets ?? {})) {
        if (b.value !== undefined && !form.values) issue(["secrets", k], `give a reference (ref: "op://…"), not a value: definitions hold references only`);
        if (e.env && Object.hasOwn(e.env, k)) issue(["secrets", k], `${k} is in both env and secrets; give it once`);
      }
      for (const k of Object.keys(e.metadata ?? {})) {
        if (k.startsWith(ROUTER_PREFIX)) issue(["metadata", k], `metadata key ${JSON.stringify(k)} is in the router's own namespace (${ROUTER_PREFIX}*)`);
      }
      for (const [i, r] of (e.repos ?? []).entries()) {
        if (r.auth && !Object.hasOwn(e.secrets ?? {}, r.auth.secret)) issue(["repos", i, "auth", "secret"], `"${r.auth.secret}" is not a binding in this environment's secrets`);
      }
      const paths = (e.repos ?? []).map((r) => r.path ?? repoName(r.url));
      const dup = paths.find((p, i) => paths.indexOf(p) !== i);
      if (dup !== undefined) issue(["repos"], `two repositories go to ${dup}; give one a path`);
    });
}

/** The directory a repository goes to by default: its name, without `.git`. */
export function repoName(url: string): string {
  const last = url.replace(/\/+$/, "").split("/").pop() ?? "repo";
  return last.replace(/\.git$/, "") || "repo";
}

/** As a person writes it (files and scripts may still be paths). */
export const environmentSourceSchema = bodySchema({ source: true, values: false });
/** As stored and hashed: scripts and files read in, references only. */
export const environmentStoredSchema = bodySchema({ source: false, values: false });
/** An SDK caller's inline environment (may use paths, and give a secret's value). */
export const environmentInlineSchema = bodySchema({ source: true, values: true });

export type EnvironmentSource = z.infer<typeof environmentSourceSchema>;

/** One line per problem: `where: what`. */
export function formatIssues(err: z.ZodError, prefix: string): string {
  return err.issues.map((i) => `${[prefix, ...i.path].filter((p) => p !== "").join(".")}: ${i.message}`).join("; ");
}

/** Checks a stored definition (one read back from the versions directory or a hosted store). */
export function parseStoredEnvironment(raw: unknown, where: string): EnvironmentSpec {
  const r = environmentStoredSchema.safeParse(raw);
  if (!r.success) throw new Error(formatIssues(r.error, where));
  if (!r.data.name) throw new Error(`${where}: a stored environment needs its name`);
  return r.data as EnvironmentSpec;
}
