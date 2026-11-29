// The few parts of the GitHub Actions runtime this action uses, written out instead of pulling in
// @actions/core: inputs (INPUT_*), outputs, state for the post step, masking, the job summary,
// and workflow commands. Every function takes the environment, so tests pass their own.
//
// Files GitHub reads after a step (GITHUB_OUTPUT, GITHUB_STATE, GITHUB_STEP_SUMMARY, GITHUB_PATH,
// GITHUB_ENV) are appended to with a heredoc delimiter that can't occur in the value.

import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { EOL } from "node:os";

export type Env = Record<string, string | undefined>;

/** An input as the workflow gave it (trimmed), or undefined when empty. */
export function input(env: Env, name: string): string | undefined {
  const v = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`]?.trim();
  return v ? v : undefined;
}

export function boolInput(env: Env, name: string, def: boolean): boolean {
  const v = input(env, name);
  if (v === undefined) return def;
  if (/^(true|yes|1)$/i.test(v)) return true;
  if (/^(false|no|0)$/i.test(v)) return false;
  throw new Error(`input ${name} must be true or false, not ${JSON.stringify(v)}`);
}

/** Lines of a multi-line input, without blanks or # comments. */
export function listInput(env: Env, name: string): string[] {
  return (input(env, name) ?? "")
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

function appendKeyValue(env: Env, fileVar: string, key: string, value: string): void {
  const file = env[fileVar];
  if (!file) throw new Error(`${fileVar} isn't set: is this running in GitHub Actions?`);
  let delimiter: string;
  do delimiter = `sbr_${randomBytes(8).toString("hex")}`;
  while (value.includes(delimiter));
  appendFileSync(file, `${key}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`);
}

export const setOutput = (env: Env, key: string, value: string) => appendKeyValue(env, "GITHUB_OUTPUT", key, value);
export const saveState = (env: Env, key: string, value: string) => appendKeyValue(env, "GITHUB_STATE", key, value);
export const exportVariable = (env: Env, key: string, value: string) => appendKeyValue(env, "GITHUB_ENV", key, value);
/** What `saveState` stored, in the post step. */
export const getState = (env: Env, key: string) => env[`STATE_${key}`] ?? "";

export function addPath(env: Env, dir: string): void {
  const file = env["GITHUB_PATH"];
  if (!file) throw new Error("GITHUB_PATH isn't set: is this running in GitHub Actions?");
  appendFileSync(file, `${dir}${EOL}`);
}

export function appendSummary(env: Env, markdown: string): void {
  const file = env["GITHUB_STEP_SUMMARY"];
  if (file) appendFileSync(file, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
}

/** Workflow command values escape %, CR and LF. */
const escapeData = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

export interface Log {
  write(s: string): void;
}

export class Commands {
  constructor(private readonly out: Log = process.stdout) {}

  /** Hides `secret` in every later log line, each line of a multi-line one too. */
  mask(secret: string | undefined): void {
    if (!secret) return;
    for (const line of secret.split(/\r?\n/)) if (line.trim()) this.out.write(`::add-mask::${escapeData(line)}${EOL}`);
  }

  info(s: string): void {
    this.out.write(`${s}${EOL}`);
  }

  warning(s: string): void {
    this.out.write(`::warning::${escapeData(s)}${EOL}`);
  }

  error(s: string): void {
    this.out.write(`::error::${escapeData(s)}${EOL}`);
  }

  group(title: string): void {
    this.out.write(`::group::${escapeData(title)}${EOL}`);
  }

  endGroup(): void {
    this.out.write(`::endgroup::${EOL}`);
  }
}
