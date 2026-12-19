// The run action's inputs, read and checked in one place. A typo fails the step before anything
// is created, with the input's name in the message.

import type { Capability, Isolation, SandboxSpec } from "../../src/core/types.js";
import { boolInput, input, listInput, type Env } from "./actions.js";

export const DEFAULT_ROUTER_URL = "https://mcp.sandboxrouting.com";

export type WorkspaceMode = "upload" | "clone" | "none";

export interface RunInputs {
  script: string;
  routerUrl: string;
  token: string | undefined;
  spec: SandboxSpec;
  /** Sent to every command in the box (not to the provider's sandbox config). Values are masked. */
  env: Record<string, string>;
  workspace: WorkspaceMode;
  /** Local directory uploaded with `workspace: upload`. */
  workspacePath: string;
  /** Directory in the box the workspace goes to and the script runs in, under $HOME unless absolute. */
  workingDirectory: string;
  artifacts: string[];
  artifactsPath: string;
  keep: boolean;
}

const CAPABILITIES: Capability[] = ["ports", "pause", "customImage", "gpu", "snapshot", "fileList", "extendTimeout"];
const ISOLATIONS: Isolation[] = ["container", "gvisor", "microvm", "vm"];

function num(env: Env, name: string): number | undefined {
  const v = input(env, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`input ${name} must be a positive number, not ${JSON.stringify(v)}`);
  return n;
}

function pairs(env: Env, name: string): Record<string, string> | undefined {
  const lines = listInput(env, name);
  if (!lines.length) return undefined;
  const out: Record<string, string> = {};
  for (const line of lines) {
    const i = line.indexOf("=");
    if (i < 1) throw new Error(`input ${name}: expected KEY=VALUE, got a line without "="`);
    out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

/** `env` lines: KEY=VALUE, one per line (values may contain commas, so only newlines split). */
function envPairs(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of (input(env, "env") ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) throw new Error('input env: expected KEY=VALUE, got a line without "="');
    const key = line.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`input env: ${JSON.stringify(key)} isn't a variable name`);
    out[key] = line.slice(i + 1);
  }
  return out;
}

export function readRunInputs(env: Env): RunInputs {
  const script = input(env, "run");
  if (!script) throw new Error("input run is required: the commands to run in the sandbox");
  const needs = listInput(env, "needs");
  for (const n of needs) if (!CAPABILITIES.includes(n as Capability)) throw new Error(`input needs: ${n} isn't one of ${CAPABILITIES.join(", ")}`);
  const minIsolation = input(env, "min-isolation");
  if (minIsolation && !ISOLATIONS.includes(minIsolation as Isolation)) throw new Error(`input min-isolation must be one of ${ISOLATIONS.join(", ")}`);
  const workspace = (input(env, "workspace") ?? "upload") as WorkspaceMode;
  if (!["upload", "clone", "none"].includes(workspace)) throw new Error("input workspace must be upload, clone or none");
  const list = (name: string) => {
    const l = listInput(env, name);
    return l.length ? l : undefined;
  };
  const environment = input(env, "environment");
  // The router checks the name; this catches a typo (or an object) before anything is created.
  if (environment !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}(@[0-9a-z]+)?$/.test(environment)) throw new Error(`input environment must be an environment's name (or name@version), not ${JSON.stringify(environment)}`);
  const spec: SandboxSpec = {
    environment,
    image: input(env, "image"),
    template: pairs(env, "template"),
    cpu: num(env, "cpu"),
    memoryMiB: num(env, "memory"),
    timeoutSec: num(env, "timeout"),
    providers: list("providers"),
    exclude: list("exclude"),
    prefer: list("prefer"),
    avoid: list("avoid"),
    strategy: input(env, "strategy"),
    needs: needs.length ? (needs as Capability[]) : undefined,
    minIsolation: minIsolation as Isolation | undefined,
    execTimeoutSec: num(env, "exec-timeout"),
  };
  return {
    script,
    routerUrl: input(env, "router-url") ?? DEFAULT_ROUTER_URL,
    token: input(env, "router-key") ?? (env["SBR_TOKEN"] || undefined),
    spec: Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) as SandboxSpec,
    env: envPairs(env),
    workspace,
    workspacePath: input(env, "workspace-path") ?? env["GITHUB_WORKSPACE"] ?? process.cwd(),
    workingDirectory: input(env, "working-directory") ?? "work",
    artifacts: listInput(env, "artifacts"),
    artifactsPath: input(env, "artifacts-path") ?? "sbr-artifacts",
    keep: boolInput(env, "keep", false),
  };
}
