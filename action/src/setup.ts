// sandboxrouting/action/setup: puts `sbr` on PATH and points it (and connectRouter in your own
// code) at the router, for the rest of the job. Its post step kills what this job left running.
//
// Each job gets its own instance id (SBR_JOB_INSTANCE), recorded on every sandbox sbr or
// connectRouter makes, so the post step kills this job's sandboxes and not those of a matrix
// sibling, which shares the run, attempt and job name.

import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectRouter } from "../../src/client/remote.js";
import { classify } from "../../src/core/errors.js";
import { addPath, Commands, exportVariable, getState, input, saveState, type Env } from "./actions.js";
import { DEFAULT_ROUTER_URL } from "./inputs.js";
import type { StepDeps } from "./run.js";

export const STATE_INSTANCE = "instance";
export const STATE_CLEANUP = "cleanup";

export interface SetupDeps extends StepDeps {
  /** The bundled CLI (dist/sbr.js) the `sbr` command runs. */
  cliPath: string;
}

export async function setupStep(deps: SetupDeps): Promise<number> {
  const { env } = deps;
  const cmd = new Commands(deps.stdout ?? process.stdout);
  const url = input(env, "router-url") ?? DEFAULT_ROUTER_URL;
  const token = input(env, "router-key");
  const cleanup = (input(env, "cleanup") ?? "true").toLowerCase() !== "false";

  const bin = join(env["RUNNER_TEMP"] ?? "/tmp", "sandboxrouting-bin");
  await mkdir(bin, { recursive: true });
  const wrapper = join(bin, "sbr");
  // JSON.stringify quotes the path for sh, spaces and all (it holds no $ or backticks).
  await writeFile(wrapper, `#!/bin/sh\nexec node ${JSON.stringify(deps.cliPath)} "$@"\n`);
  await chmod(wrapper, 0o755);
  addPath(env, bin);

  const instance = randomUUID();
  exportVariable(env, "SBR_ROUTER_URL", url);
  exportVariable(env, "SBR_JOB_INSTANCE", instance);
  if (token) {
    cmd.mask(token);
    exportVariable(env, "SBR_TOKEN", token);
  } else if (!env["SBR_TOKEN"]) {
    cmd.warning("no router-key input and no SBR_TOKEN: sbr's calls will be refused unless the router takes anonymous ones");
  }
  saveState(env, STATE_INSTANCE, instance);
  saveState(env, STATE_CLEANUP, String(cleanup));
  cmd.info(`sbr is on PATH, talking to ${url}`);
  return 0;
}

/** Kills the live sandboxes this job made (its instance id). Never fails the job. */
export async function setupPostStep(deps: StepDeps): Promise<void> {
  const { env } = deps;
  const cmd = new Commands(deps.stdout ?? process.stdout);
  const instance = getState(env, STATE_INSTANCE);
  if (!instance || getState(env, STATE_CLEANUP) === "false") return;
  const token = input(env, "router-key") ?? (env["SBR_TOKEN"] || undefined);
  const router = await connectRouter({ url: input(env, "router-url") ?? DEFAULT_ROUTER_URL, token, env, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  let left: Awaited<ReturnType<typeof router.list>>;
  try {
    left = (await router.list()).filter((s) => s.metadata["github.job_instance"] === instance);
  } catch (raw) {
    cmd.warning(`couldn't list this job's sandboxes; their timeouts or the router's sweep will stop them: ${classify(raw).message}`);
    return;
  }
  for (const s of left) {
    await router.kill(s.id).then(
      () => cmd.info(`killed ${s.id} (${s.provider})`),
      (raw) => cmd.warning(`couldn't kill ${s.id}: ${classify(raw).message}`),
    );
  }
}

export type { Env };
