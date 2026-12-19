// `sbr environment …` as a person runs it: locally (the directory form next to the config file,
// $EDITOR, drafts promoted by a person) and against a remote router (SBR_ROUTER_URL) over REST.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer, MemoryEnvironmentStore, MemoryLedger, SandboxRouter } from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

// Each test starts the CLI several times (about 0.6 s each under tsx), so each has 30 s, not 5.
const run = promisify(execFile);
const temps: string[] = [];
afterAll(async () => {
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});

function cli(env: Record<string, string | undefined>) {
  return (...args: string[]) =>
    run("node", ["--import", "tsx", "src/cli.ts", ...args], { env: env as NodeJS.ProcessEnv }).then(
      (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
    );
}

describe("sbr environment, local", () => {
  let dir: string;
  let sbr: ReturnType<typeof cli>;
  let envDir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sbr-env-cli-"));
    temps.push(dir);
    envDir = join(dir, "environments");
    await writeFile(join(dir, "config.json"), JSON.stringify({ environments: { definitions: { "from-config": { cpu: 1 } } } }));
    await writeFile(join(dir, "setup.sh"), "pip install -r requirements.txt\n");
    await writeFile(join(dir, "base.json"), JSON.stringify({ description: "from a file", env: { A: "1" }, files: { "notes.txt": { path: "notes.txt" } } }));
    await writeFile(join(dir, "notes.txt"), "hello\n");
    sbr = cli({ PATH: process.env["PATH"], HOME: dir, SBR_HOME: join(dir, "home"), SBR_CONFIG: join(dir, "config.json"), SBR_DOCKER: "0" });
  });

  it("creates the directory form, lists, shows, plans, diffs an edit, and deletes", async () => {
    const made = await sbr("environment", "create", "py", "--from", join(dir, "base.json"), "--image", "python:3.12", "--allow", "api.openai.com", "--preset", "pypi", "--setup-file", join(dir, "setup.sh"));
    expect(made.code, made.stderr).toBe(0);
    const v1 = made.stdout.trim();
    expect(v1).toMatch(/^py@[0-9a-f]{12}$/);
    expect(made.stderr).toContain(`created environment py in ${join(envDir, "py.json")}`);
    expect(made.stderr).toContain("allows: network may reach api.openai.com");
    expect(made.stderr).toContain("allows: network may reach the hosts of preset pypi");
    expect((await readdir(envDir)).sort()).toEqual(["py.json", "py.setup.sh"]);
    const file = JSON.parse(await readFile(join(envDir, "py.json"), "utf8"));
    expect(file).toMatchObject({ image: "python:3.12", setup: { script: { file: "py.setup.sh" } }, files: { "notes.txt": { content: "hello\n" } }, network: { mode: "limited", allow: ["api.openai.com"], presets: ["pypi"] } });
    expect(await readFile(join(envDir, "py.setup.sh"), "utf8")).toBe("pip install -r requirements.txt\n");
    expect((await sbr("environments", "create", "py")).stderr).toMatch(/conflict: environment py already exists/);

    const [list, json, show, showJson, plan, explain] = await Promise.all([
      sbr("environment", "list"),
      sbr("environment", "list", "--json"),
      sbr("environment", "show", "py"),
      sbr("environment", "show", v1, "--json"),
      sbr("environment", "plan", "py"),
      sbr("environment", "plan", "py", "--explain"),
    ]);
    expect(list.stdout.trimEnd()).toMatch(/^NAME\s+VERSION\s+DESCRIPTION\nfrom-config\s+[0-9a-f]{12}\npy\s+[0-9a-f]{12}\s+from a file$/);
    expect(JSON.parse(json.stdout).map((e: { name: string }) => e.name)).toEqual(["from-config", "py"]);
    expect(show.stdout).toContain(`${v1}  from a file`);
    expect(show.stdout).toContain('"script": "pip install -r requirements.txt\\n"');
    expect(JSON.parse(showJson.stdout)).toMatchObject({ name: "py", spec: { image: "python:3.12" } });
    // No provider is configured here, so none can make it: every one is listed with its reason.
    expect(plan.code).toBe(1);
    expect(plan.stdout).toContain(`environment ${v1} · strategy free-first`);
    expect(plan.stdout).toContain("no provider can make this environment");
    expect(explain.stdout).toMatch(/PROVIDER\s+START\s+NETWORK\s+SETUP\s+REPOS\s+ENV\s+CHECKED\s+VERDICT/);
    expect(explain.stdout).toMatch(/\nexedev\s+.*per-exec\s+never\s+skip: /);

    // $EDITOR edits the file; the edit is checked, saved, and what it widens is printed.
    const editor = { ...process.env, EDITOR: `sed -i 's/api.openai.com/api.anthropic.com/'` };
    const edited = await cli({ ...editor, HOME: dir, SBR_HOME: join(dir, "home"), SBR_CONFIG: join(dir, "config.json"), SBR_DOCKER: "0" })("environment", "edit", "py");
    expect(edited.code, edited.stderr).toBe(0);
    const v2 = edited.stdout.trim();
    expect(v2).not.toBe(v1);
    expect(edited.stderr).toContain(`saved py (was ${v1.split("@")[1]})`);
    expect(edited.stderr).toContain("now allows: network may reach api.anthropic.com");
    // A broken edit saves nothing and keeps the edit for the person.
    const broken = await cli({ ...process.env, EDITOR: `sed -i 's/"image"/"imaje"/'`, HOME: dir, SBR_HOME: join(dir, "home"), SBR_CONFIG: join(dir, "config.json"), SBR_DOCKER: "0" })("environment", "edit", "py");
    expect(broken.code).toBe(1);
    expect(broken.stderr).toMatch(/imaje.*your edit is in /s);
    expect((await sbr("environment", "show", "py", "--json")).stdout).toContain(v2.split("@")[1]!);

    const diff = await sbr("environment", "diff", v1, v2);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain(`~ network.allow: ["api.openai.com"] → ["api.anthropic.com"]`);
    expect(diff.stdout).toContain(`${v2} allows what ${v1} didn't:\n  network may reach api.anthropic.com`);

    // A name in the config file is changed there.
    expect((await sbr("environment", "delete", "from-config")).stderr).toMatch(/defined in the config file/);
    expect((await sbr("environment", "edit", "from-config")).stderr).toMatch(/defined in the config file/);

    expect((await sbr("environment", "delete", "py")).code).toBe(0);
    expect(await readdir(envDir)).toEqual([]);
    expect((await sbr("environment", "delete", "py")).stderr).toMatch(/not_found: environment "py" not found/);
    // A box made from the old version still resolves it.
    expect((await sbr("environment", "show", v2)).code).toBe(0);
  }, 30_000);

  it("promotes a draft a person reviewed; route and create take --environment/-E", async () => {
    await mkdir(envDir, { recursive: true });
    await writeFile(join(envDir, "web.json"), JSON.stringify({ image: "node:22" }));
    await writeFile(join(envDir, "web.draft.json"), JSON.stringify({ name: "web", image: "node:22", secrets: { NPM_TOKEN: { ref: "op://CI/npm/token", hosts: ["registry.npmjs.org"] } } }));
    // The draft is invisible until promoted.
    expect(JSON.parse((await sbr("environment", "show", "web", "--json")).stdout).spec.secrets).toBeUndefined();
    expect((await sbr("environment", "show", "web")).stderr).toContain("a draft of web waits for review: sbr environment promote web");
    const promoted = await sbr("environment", "promote", "web");
    expect(promoted.code, promoted.stderr).toBe(0);
    expect(promoted.stderr).toContain("now allows: secret NPM_TOKEN (op://CI/npm/token), sent to registry.npmjs.org");
    expect((await readdir(envDir)).sort()).toEqual(["web.json"]);
    expect(JSON.parse((await sbr("environment", "show", "web", "--json")).stdout).spec.secrets.NPM_TOKEN.ref).toBe("op://CI/npm/token");
    expect((await sbr("environment", "promote", "web")).stderr).toMatch(/no draft to promote/);

    const unknown = await sbr("route", "-E", "nope");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('environment "nope" not found');
    const known = await sbr("route", "--environment", "web");
    expect(known.stdout).toContain("no provider can take this request");
    expect((await sbr("create", "-E", "nope")).stderr).toContain('environment "nope" not found');
    expect((await sbr("environment", "frobnicate")).code).toBe(2);
  }, 30_000);

  it("route --explain and environment checks: each provider's last check (none recorded here)", async () => {
    const [routeExplain, checks] = await Promise.all([sbr("route", "-E", "from-config", "--explain"), sbr("environment", "checks")]);
    expect(routeExplain.stdout).toMatch(/PROVIDER\s+START\s+NETWORK\s+SETUP\s+REPOS\s+ENV\s+CHECKED\s+VERDICT/);
    expect(routeExplain.stdout).toMatch(/\nexedev\s+.*never\s+skip: /);
    expect(checks.stdout.trim()).toBe("no recorded checks (run sbr environment check <name>)");
  }, 30_000);
});

describe("sbr environment, remote", () => {
  let server: Server;
  let shell: LocalShell;
  let store: MemoryEnvironmentStore;
  let sbr: ReturnType<typeof cli>;
  let dir: string;

  beforeAll(async () => {
    shell = localShellProvider({ id: "shell" });
    store = new MemoryEnvironmentStore([{ name: "py", setup: { script: 'echo ready > "$HOME/ready"' } }]);
    const r = new SandboxRouter({
      providers: [shell],
      ledger: new MemoryLedger(),
      env: {},
      environments: store,
      bringUp: { pollMs: 50 },
      config: { serverToken: "tok", environments: { restWrites: true }, providers: { shell: { freeTier: { kind: "unlimited" } } } },
    });
    server = createServer(r).listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    dir = await mkdtemp(join(tmpdir(), "sbr-env-cli-remote-"));
    temps.push(dir);
    sbr = cli({ PATH: process.env["PATH"], HOME: dir, SBR_HOME: join(dir, "home"), SBR_ROUTER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SBR_TOKEN: "tok" });
  });
  afterAll(async () => {
    await new Promise((ok) => server.close(ok));
    await shell.cleanup();
  });

  it("lists, shows, plans, creates, edits and deletes over REST; runs a box made from one", async () => {
    const [list, plan] = await Promise.all([sbr("environment", "list"), sbr("environment", "plan", "py")]);
    expect(list.stdout.trimEnd()).toMatch(/^NAME\s+VERSION\s+DESCRIPTION\npy\s+[0-9a-f]{12}$/);
    expect(plan.code).toBe(0);
    expect(plan.stdout).toMatch(/1\. shell {2}\[[a-z-]+\] {2}start default, network open, setup on-create/);

    const made = await sbr("environment", "create", "web", "--image", "node:22");
    expect(made.code, made.stderr).toBe(0);
    expect((await store.get("web"))!.spec.image).toBe("node:22");
    const edited = await cli({ PATH: process.env["PATH"], HOME: dir, SBR_ROUTER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SBR_TOKEN: "tok", EDITOR: "sed -i s/node:22/node:24/" })("environment", "edit", "web");
    expect(edited.code, edited.stderr).toBe(0);
    expect((await store.get("web"))!.spec.image).toBe("node:24");
    expect((await sbr("environment", "delete", "web")).code).toBe(0);
    expect(await store.get("web")).toBeUndefined();
    // A draft an MCP client proposed on the server, promoted by a person over REST.
    expect((await sbr("environment", "promote", "py")).stderr).toMatch(/no draft to promote/);
    await store.saveDraft("py", { name: "py", description: "proposed", network: { mode: "limited", allow: ["pypi.org"] }, setup: { script: 'echo ready > "$HOME/ready"' } });
    const promoted = await sbr("environment", "promote", "py");
    expect(promoted.code, promoted.stderr).toBe(0);
    expect(promoted.stdout.trim()).toBe(`py@${(await store.get("py"))!.hash}`);
    expect((await store.get("py"))!.spec.description).toBe("proposed");
    expect(await store.getDraft("py")).toBeUndefined();
    await store.save("py", { name: "py", setup: { script: 'echo ready > "$HOME/ready"' } }, { baseVersion: (await store.get("py"))!.hash });

    const ran = await sbr("run", "-E", "py", "--", 'cat "$HOME/ready"');
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stdout.trim()).toBe("ready");
    expect(ran.stderr).toMatch(/\[sbr\] shell sbr_\S+ \(environment py\)/);
  }, 30_000);
});
