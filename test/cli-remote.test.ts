// sbr with SBR_ROUTER_URL: the same commands, sent to a router elsewhere. Run here against a
// served router whose boxes are real directories (localshell), as a GitHub Actions step would.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer, MemoryLedger, SandboxRouter } from "../src/index.js";
import { localShellProvider } from "./localshell.js";

const exec = promisify(execFile);
let server: Server;
let r: SandboxRouter;
let env: Record<string, string>;
let dir: string;

beforeAll(async () => {
  const p = localShellProvider({ id: "shell" });
  r = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, config: { serverToken: "tok", providers: { shell: { freeTier: { kind: "unlimited" } } } } });
  server = createServer(r).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  dir = await mkdtemp(join(tmpdir(), "sbr-cli-remote-"));
  env = {
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    SBR_HOME: join(dir, "home"),
    SBR_ROUTER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SBR_TOKEN: "tok",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "acme/app",
    GITHUB_RUN_ID: "77",
    GITHUB_RUN_ATTEMPT: "1",
  };
});

afterAll(async () => {
  await new Promise((ok) => server.close(ok));
  await rm(dir, { recursive: true, force: true });
});

const sbr = (args: string[]) =>
  exec("node", ["--import", "tsx", "src/cli.ts", ...args], { env }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
  );

describe("sbr against a remote router", () => {
  it("creates, runs, moves files in and out, and cleans up the run", async () => {
    const made = await sbr(["create", "--json"]);
    expect(made.code).toBe(0);
    const box = JSON.parse(made.stdout) as { id: string; metadata: Record<string, string> };
    expect(box.metadata).toMatchObject({ "github.repository": "acme/app", "github.run_id": "77", "github.run_attempt": "1" });

    // The command's exit code passes through.
    expect((await sbr(["exec", box.id, "--", "echo out; exit 4"])).code).toBe(4);

    const src = join(dir, "src");
    await exec("mkdir", ["-p", src]);
    await writeFile(join(src, "in.txt"), "from the runner");
    expect((await sbr(["push", box.id, src, "--to", "work"])).code).toBe(0);
    expect((await sbr(["exec", box.id, "--", 'cat "$HOME/work/in.txt" > "$HOME/work/out.txt"'])).code).toBe(0);
    const back = join(dir, "back");
    expect((await sbr(["pull", box.id, "out.txt", "--out", back])).code).toBe(0);
    expect(await readFile(join(back, "out.txt"), "utf8")).toBe("from the runner");

    const run = await sbr(["run", "--", "echo hello from a box"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("hello from a box");

    const cleaned = await sbr(["cleanup"]);
    expect(cleaned.code).toBe(0);
    expect(cleaned.stdout).toContain(`killed ${box.id}`);
    expect((await r.get(box.id))?.state).toBe("stopped");
  });

  it("says which commands need a local router", async () => {
    const res = await sbr(["job", "ls"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/only with a local router/);
  });
});
