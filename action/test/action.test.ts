// The actions end to end, as the runner would run them: inputs from INPUT_*, GitHub's command
// files in a temp directory, a served router whose boxes are real directories with a real shell.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connectRouter, createServer, MemoryLedger, SandboxRouter } from "../../src/index.js";
import { localShellProvider } from "../../test/localshell.js";
import { postStep, runStep } from "../src/run.js";
import { setupPostStep, setupStep } from "../src/setup.js";
import type { Env } from "../src/actions.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** What GitHub reads back from a command file (key<<delimiter … delimiter). */
async function readCommandFile(path: string): Promise<Record<string, string>> {
  const text = existsSync(path) ? await readFile(path, "utf8") : "";
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^([^<]+)<<(.+)$/.exec(lines[i]!);
    if (!m) continue;
    const value: string[] = [];
    while (lines[++i] !== m[2]) value.push(lines[i]!);
    out[m[1]!] = value.join("\n");
  }
  return out;
}

class Captured {
  text = "";
  write(s: string) {
    this.text += s;
  }
}

async function world(inputs: Record<string, string>, config: object = {}) {
  const p = localShellProvider({ id: "shell" });
  const router = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, config: { serverToken: "sbrk_test_key", providers: { shell: { freeTier: { kind: "unlimited" } } }, ...config } });
  const server: Server = createServer(router).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  cleanup.push(() => new Promise((ok) => server.close(ok)));
  const dir = await mkdtemp(join(tmpdir(), "sbr-action-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const env: Env = {
    PATH: process.env["PATH"],
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_JOB: "test",
    GITHUB_WORKSPACE: workspace,
    GITHUB_OUTPUT: join(dir, "output"),
    GITHUB_STATE: join(dir, "state"),
    GITHUB_ENV: join(dir, "env"),
    GITHUB_PATH: join(dir, "path"),
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    RUNNER_TEMP: join(dir, "runner-temp"),
    "INPUT_ROUTER-URL": `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    "INPUT_ROUTER-KEY": "sbrk_test_key",
    ...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
  };
  const stdout = new Captured();
  const stderr = new Captured();
  /** The post step's environment: GitHub turns saved state into STATE_* variables. */
  const postEnv = async (): Promise<Env> => ({ ...env, ...Object.fromEntries(Object.entries(await readCommandFile(env["GITHUB_STATE"]!)).map(([k, v]) => [`STATE_${k}`, v])) });
  return { router, p, env, dir, workspace, stdout, stderr, postEnv };
}

describe("sandboxrouting/action", () => {
  it("uploads the workspace, streams the script, pulls artifacts, writes outputs and a summary, and kills the box", async () => {
    const w = await world({
      run: 'cat input.txt; echo "token is $API_TOKEN" >&2; mkdir -p reports; echo "<ok/>" > reports/junit.xml',
      env: "API_TOKEN=s3cr3t-value",
      artifacts: "reports/*.xml",
    });
    await writeFile(join(w.workspace, "input.txt"), "hello from the checkout\n");

    expect(await runStep({ env: w.env, stdout: w.stdout, stderr: w.stderr })).toBe(0);
    expect(w.stdout.text).toContain("hello from the checkout");
    expect(w.stderr.text).toContain("token is s3cr3t-value");
    // Masked before anything could print it.
    expect(w.stdout.text.indexOf("::add-mask::s3cr3t-value")).toBeLessThan(w.stdout.text.indexOf("hello from the checkout"));
    expect(w.stdout.text).toContain("::add-mask::sbrk_test_key");

    const out = await readCommandFile(w.env["GITHUB_OUTPUT"]!);
    expect(out).toMatchObject({ provider: "shell", "exit-code": "0" });
    expect(await readFile(join(w.workspace, "sbr-artifacts/reports/junit.xml"), "utf8")).toBe("<ok/>\n");
    expect(await readFile(w.env["GITHUB_STEP_SUMMARY"]!, "utf8")).toMatch(/passed[\s\S]*shell/);

    const view = await w.router.get(out["sandbox-id"]!);
    expect(view?.state).toBe("stopped");
    expect(view?.metadata).toMatchObject({ "github.repository": "acme/app", "github.run_id": "123" });
  });

  it("fails with the script's exit code, and still pulls the artifacts", async () => {
    const w = await world({ run: "echo partial > report.txt; exit 3", artifacts: "report.txt" });
    expect(await runStep({ env: w.env, stdout: w.stdout, stderr: w.stderr })).toBe(3);
    expect(await readFile(join(w.workspace, "sbr-artifacts/report.txt"), "utf8")).toBe("partial\n");
    expect(w.stdout.text).toContain("::error::the script exited 3");
    expect((await readCommandFile(w.env["GITHUB_OUTPUT"]!))["exit-code"]).toBe("3");
  });

  it("refuses a bad input before creating anything", async () => {
    const w = await world({ run: "true", "min-isolation": "steel" });
    expect(await runStep({ env: w.env, stdout: w.stdout, stderr: w.stderr })).toBe(1);
    expect(w.stdout.text).toContain("::error::input min-isolation");
    expect(w.p.created).toEqual([]);
  });

  it("makes the box from the environment input: its setup has run before the script", async () => {
    const config = { environments: { definitions: { ci: { setup: { script: 'echo prepared > "$HOME/marker"' }, metadata: { team: "ci" } } } } };
    const w = await world({ run: 'echo "marker=$(cat "$HOME/marker")"', environment: "ci", workspace: "none" }, config);
    expect(await runStep({ env: w.env, stdout: w.stdout, stderr: w.stderr })).toBe(0);
    expect(w.stdout.text).toContain("marker=prepared");
    const view = await w.router.get((await readCommandFile(w.env["GITHUB_OUTPUT"]!))["sandbox-id"]!);
    expect(view?.environment).toMatch(/^ci@[0-9a-f]{12}$/);
    expect(view?.metadata).toMatchObject({ team: "ci", "github.run_id": "123" });
  });

  it("refuses a malformed environment input before creating anything, and the router refuses an unknown one", async () => {
    const bad = await world({ run: "true", environment: "Not A Name" });
    expect(await runStep({ env: bad.env, stdout: bad.stdout, stderr: bad.stderr })).toBe(1);
    expect(bad.stdout.text).toContain("::error::input environment");
    expect(bad.p.created).toEqual([]);
    const unknown = await world({ run: "true", environment: "nope", workspace: "none" });
    expect(await runStep({ env: unknown.env, stdout: unknown.stdout, stderr: unknown.stderr })).toBe(1);
    expect(unknown.stdout.text).toContain('environment "nope" not found');
    expect(unknown.p.created).toEqual([]);
  });

  it("post kills a box the main step left behind (a cancelled job), and leaves a kept one", async () => {
    const w = await world({ run: "true", keep: "true", workspace: "none" });
    expect(await runStep({ env: w.env, stdout: w.stdout, stderr: w.stderr })).toBe(0);
    const id = (await readCommandFile(w.env["GITHUB_OUTPUT"]!))["sandbox-id"]!;
    expect((await w.router.get(id))?.state).toBe("running");

    await postStep({ env: await w.postEnv(), stdout: w.stdout });
    expect((await w.router.get(id))?.state).toBe("running"); // keep: true

    // The main step died after saving the id (no keep recorded): the post step kills it.
    const state = await w.postEnv();
    await postStep({ env: { ...state, STATE_keep: "" }, stdout: w.stdout });
    expect((await w.router.get(id))?.state).toBe("stopped");
  });
});

describe("sandboxrouting/action/setup", () => {
  it("puts sbr on PATH for the job, and its post step kills only this job's sandboxes", async () => {
    const w = await world({});
    expect(await setupStep({ env: w.env, stdout: w.stdout, cliPath: "/opt/sbr.mjs" })).toBe(0);
    const exported = await readCommandFile(w.env["GITHUB_ENV"]!);
    expect(exported).toMatchObject({ SBR_ROUTER_URL: w.env["INPUT_ROUTER-URL"], SBR_TOKEN: "sbrk_test_key" });
    expect(exported["SBR_JOB_INSTANCE"]).toMatch(/^[0-9a-f-]{36}$/);
    const bin = (await readFile(w.env["GITHUB_PATH"]!, "utf8")).trim();
    expect(await readFile(join(bin, "sbr"), "utf8")).toContain('exec node "/opt/sbr.mjs" "$@"');

    // This job's sandbox, and a matrix sibling's (same run, attempt and job name).
    const mine = await (await connectRouter({ url: exported["SBR_ROUTER_URL"], token: "sbrk_test_key", env: { ...w.env, ...exported } })).create();
    const sibling = await (await connectRouter({ url: exported["SBR_ROUTER_URL"], token: "sbrk_test_key", env: { ...w.env, SBR_JOB_INSTANCE: "other" } })).create();

    await setupPostStep({ env: await w.postEnv(), stdout: w.stdout });
    expect((await w.router.get(mine.id))?.state).toBe("stopped");
    expect((await w.router.get(sibling.id))?.state).toBe("running");
  });
});
