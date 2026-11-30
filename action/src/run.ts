// sandboxrouting/action: run a script in a sandbox the router picks, from a GitHub Actions job.
//
//   create → record the id for the post step → workspace in → run (streamed) → artifacts out →
//   summary → kill
//
// The id is saved before anything else is done with the box, so the post step kills it however
// this step ends: failed, cancelled, or crashed. Killing twice is safe. Its deadline (`timeout`)
// and the router's sweep take whatever even the post step misses.

import { join, resolve } from "node:path";
import { connectRouter, type RemoteSandbox } from "../../src/client/remote.js";
import { pullPaths, pushDir } from "../../src/client/transfer.js";
import { NoProviderAvailableError, classify, type RouteAttempt } from "../../src/core/errors.js";
import { shellQuote } from "../../src/core/sandbox.js";
import { appendSummary, Commands, getState, input, saveState, setOutput, type Env, type Log } from "./actions.js";
import { DEFAULT_ROUTER_URL, readRunInputs, type RunInputs } from "./inputs.js";

export const STATE_SANDBOXES = "sandboxes";
export const STATE_KEEP = "keep";

export interface StepDeps {
  env: Env;
  /** Where the box's output and the action's own lines go. Default process.stdout/stderr. */
  stdout?: Log;
  stderr?: Log;
  fetch?: typeof fetch;
}

/** A box path as a shell word: relative paths are under $HOME. */
const boxDir = (p: string) => (p.startsWith("/") ? shellQuote(p) : `"$HOME"/${shellQuote(p)}`);

function routeTable(route: RouteAttempt[]): string {
  if (!route.length) return "";
  const rows = route.map((a) => `| ${a.provider} | ${a.outcome}${a.lane ? ` (${a.lane})` : ""} | ${(a.detail ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160)} |`);
  return ["", "| Provider | Outcome | Why |", "| --- | --- | --- |", ...rows, ""].join("\n");
}

/** Runs the step; resolves with the exit code the step should end with. */
export async function runStep(deps: StepDeps): Promise<number> {
  const { env } = deps;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cmd = new Commands(stdout);
  let inputs: RunInputs;
  try {
    inputs = readRunInputs(env);
  } catch (err) {
    cmd.error((err as Error).message);
    return 1;
  }
  cmd.mask(inputs.token);
  for (const v of Object.values(inputs.env)) cmd.mask(v);
  if (!inputs.token) cmd.warning("no router-key input and no SBR_TOKEN: the router will refuse unless it takes anonymous calls");

  const router = await connectRouter({ url: inputs.routerUrl, token: inputs.token, env, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const started = Date.now();
  let sbx: RemoteSandbox;
  try {
    sbx = await router.create(inputs.spec);
  } catch (raw) {
    const err = raw instanceof NoProviderAvailableError ? raw : classify(raw);
    cmd.error(`no sandbox: ${err.message}`);
    appendSummary(env, `### sandboxrouting\n\nNo sandbox could be created: ${err.message.split("\n")[0]}\n${raw instanceof NoProviderAvailableError ? routeTable(raw.attempts) : ""}`);
    return 1;
  }
  // First, before anything can fail: the post step kills what is recorded here.
  saveState(env, STATE_SANDBOXES, [getState(env, STATE_SANDBOXES), sbx.id].filter(Boolean).join(","));
  saveState(env, STATE_KEEP, String(inputs.keep));
  setOutput(env, "sandbox-id", sbx.id);
  setOutput(env, "provider", sbx.provider);
  setOutput(env, "route", JSON.stringify(sbx.route));
  cmd.info(`sandbox ${sbx.id} on ${sbx.provider}${sbx.route.at(-1)?.lane ? ` (${sbx.route.at(-1)!.lane})` : ""}`);

  let exitCode = 1;
  let failure: string | undefined;
  try {
    const dir = inputs.workingDirectory;
    if (inputs.workspace === "upload") {
      cmd.group(`Upload ${inputs.workspacePath}`);
      const sent = await pushDir(sbx, inputs.workspacePath, { to: dir });
      cmd.info(`${sent.bytes} bytes in ${sent.parts} part${sent.parts === 1 ? "" : "s"}`);
      cmd.endGroup();
    } else if (inputs.workspace === "clone") {
      const repo = env["GITHUB_REPOSITORY"];
      const sha = env["GITHUB_SHA"];
      if (!repo || !sha) throw new Error("workspace: clone needs GITHUB_REPOSITORY and GITHUB_SHA");
      const url = `${env["GITHUB_SERVER_URL"] ?? "https://github.com"}/${repo}.git`;
      cmd.group(`Clone ${repo}@${sha.slice(0, 12)} in the sandbox`);
      const r = await sbx.commands.run(`git clone --quiet --filter=blob:none ${shellQuote(url)} ${boxDir(dir)} && git -C ${boxDir(dir)} checkout --quiet ${shellQuote(sha)}`, {
        onStdout: (d) => stdout.write(d),
        onStderr: (d) => stderr.write(d),
      });
      cmd.endGroup();
      if (r.exitCode !== 0) throw new Error(`git clone exited ${r.exitCode} (the image needs git, and the repository must be public)`);
    }

    const r = await sbx.commands.run(`mkdir -p ${boxDir(dir)} && cd ${boxDir(dir)} && exec sh -e -c ${shellQuote(inputs.script)}`, {
      env: inputs.env,
      onStdout: (d) => stdout.write(d),
      onStderr: (d) => stderr.write(d),
    });
    exitCode = r.exitCode;
    if (exitCode !== 0) failure = `the script exited ${exitCode}`;
  } catch (raw) {
    failure = classify(raw).message;
  }

  // Artifacts even when the script failed: test reports matter most then.
  if (inputs.artifacts.length) {
    try {
      const out = resolve(env["GITHUB_WORKSPACE"] ?? process.cwd(), inputs.artifactsPath);
      const got = await pullPaths(sbx, inputs.artifacts, out, { from: inputs.workingDirectory });
      cmd.info(got.bytes ? `artifacts: ${got.bytes} bytes into ${join(inputs.artifactsPath)}` : `artifacts: nothing matched ${inputs.artifacts.join(", ")}`);
    } catch (raw) {
      cmd.warning(`couldn't pull the artifacts: ${classify(raw).message}`);
    }
  }

  if (!inputs.keep) await sbx.kill().catch((raw) => cmd.warning(`couldn't kill ${sbx.id} (the post step tries again): ${classify(raw).message}`));
  const view = await sbx.info().catch(() => undefined);
  const seconds = Math.round((Date.now() - started) / 1000);
  setOutput(env, "exit-code", String(exitCode));
  setOutput(env, "duration-sec", String(seconds));
  if (view) setOutput(env, "cost-usd", view.costUsd.toFixed(6));
  appendSummary(
    env,
    [
      `### sandboxrouting: ${failure ? `failed (${failure})` : "passed"}`,
      "",
      `Ran on **${sbx.provider}** (\`${sbx.id}\`) for ${seconds} s${view ? `, about $${view.costUsd.toFixed(4)} at list price` : ""}${inputs.keep ? "; kept running" : ""}.`,
      routeTable(sbx.route),
    ].join("\n"),
  );
  if (failure) {
    cmd.error(failure);
    return exitCode === 0 ? 1 : exitCode;
  }
  return 0;
}

/** The post step: kills every sandbox this step recorded, unless told to keep them. Never fails the job. */
export async function postStep(deps: StepDeps): Promise<void> {
  const { env } = deps;
  const cmd = new Commands(deps.stdout ?? process.stdout);
  const ids = getState(env, STATE_SANDBOXES).split(",").filter(Boolean);
  if (!ids.length || getState(env, STATE_KEEP) === "true") return;
  const token = input(env, "router-key") ?? (env["SBR_TOKEN"] || undefined);
  const router = await connectRouter({ url: input(env, "router-url") ?? DEFAULT_ROUTER_URL, token, env, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  for (const id of ids) {
    // Safe twice: a sandbox the main step already killed stays stopped.
    await router.kill(id).then(
      () => cmd.info(`killed ${id}`),
      (raw) => cmd.warning(`couldn't kill ${id}; its timeout or the router's sweep will: ${classify(raw).message}`),
    );
  }
}
