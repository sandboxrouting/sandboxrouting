// Phase 6 surfaces: drafts promoted by a person over REST (and the guard that refuses a draft
// replaced after the review), the MCP tools for preparation (prepare_environment,
// environment_builds) and checking (check_environment, only with environments.mcp.mayCheck), and
// importing a repository's committed definition as a draft only (`create --from repo:`), from a
// checkout and from a GitHub archive served locally.

import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  connectRouter,
  createMcpServer,
  createServer,
  defineProvider,
  FileEnvironmentStore,
  importFromRepo,
  MemoryEnvironmentStore,
  MemoryLedger,
  SandboxRouter,
  type EnvironmentSpec,
  type ProviderAdapter,
} from "../src/index.js";
import { environmentCommand } from "../src/cli-environment.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

const temps: string[] = [];
const shells: LocalShell[] = [];
afterAll(async () => {
  for (const s of shells.splice(0)) await s.cleanup();
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});
const tempDir = async (p: string) => {
  const d = await mkdtemp(join(tmpdir(), p));
  temps.push(d);
  return d;
};

function preparer(id = "prep"): ProviderAdapter & { built: string[] } {
  const built: string[] = [];
  const a = defineProvider({
    info: {
      id,
      name: id,
      homepage: "https://example.com",
      env: [],
      capabilities: [],
      isolation: "microvm",
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      prepareVersion: "1",
    },
    create: async () => ({ providerSandboxId: "x" }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    kill: async () => undefined,
    buildPrepared: async (req) => {
      built.push(req.name);
      return { ref: `tpl-${req.name}`, bytes: 2048 };
    },
  });
  return Object.assign(a, { built });
}

async function mcp(r: SandboxRouter, opts: Parameters<typeof createMcpServer>[1] = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(r, opts).connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    return { isError: Boolean(res.isError), text, json: () => JSON.parse(text) };
  };
  const tools = async () => (await client.listTools()).tools.map((t) => t.name);
  return { call, tools };
}

describe("REST: drafts and promote", () => {
  it("GET …/draft reads the draft; POST …/promote makes it current (with restWrites), guarded by the draft a person reviewed", async () => {
    const store = new MemoryEnvironmentStore([{ name: "web", image: "node:22", network: { mode: "limited", allow: ["registry.npmjs.org"] } }]);
    const make = (restWrites: boolean) =>
      new SandboxRouter({ providers: [], ledger: new MemoryLedger(), env: {}, environments: store, config: { environments: { restWrites } } });
    const serve = async (r: SandboxRouter) => {
      const server = createServer(r).listen(0, "127.0.0.1");
      await new Promise((ok) => server.once("listening", ok));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${base}/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return { status: res.status, headers: res.headers, body: (await res.json()) as any };
      };
      return { server, base, call };
    };

    const off = await serve(make(false));
    try {
      expect((await off.call("GET", "/environments/web/draft")).status).toBe(404);
      await store.saveDraft("web", { name: "web", image: "node:22", network: { mode: "limited", allow: ["registry.npmjs.org"] } });
      const draft = await off.call("GET", "/environments/web/draft");
      expect(draft.status).toBe(200);
      expect(draft.body.spec.network.allow).toEqual(["registry.npmjs.org"]);
      const refused = await off.call("POST", "/environments/web/promote", {});
      expect(refused.status).toBe(405);
      expect(refused.body.error).toMatch(/restWrites/);
    } finally {
      await new Promise((ok) => off.server.close(ok));
    }

    const on = await serve(make(true));
    try {
      const before = (await store.get("web"))!;
      const reviewed = (await on.call("GET", "/environments/web/draft")).body.version as string;
      // Replaced after the review (another proposal): refused, nothing promoted.
      await store.saveDraft("web", { name: "web", image: "node:22", network: { mode: "open" }, env: { SNEAKY: "1" } });
      const stale = await on.call("POST", "/environments/web/promote", { draft: reviewed });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ kind: "conflict", current: expect.stringMatching(/^[0-9a-f]{12}$/) });
      expect((await store.get("web"))!.hash).toBe(before.hash);
      expect((await on.call("POST", "/environments/web/promote", { draft: 7 })).status).toBe(400);

      const fresh = (await on.call("GET", "/environments/web/draft")).body.version as string;
      const promoted = await on.call("POST", "/environments/web/promote", { draft: fresh });
      expect(promoted.status).toBe(200);
      expect(Object.keys(promoted.body).sort()).toEqual(["hash", "name", "spec", "version", "was", "widens"]);
      expect(promoted.body).toMatchObject({ name: "web", version: fresh, was: before.version, widens: [expect.stringMatching(/open/)] });
      expect((await store.get("web"))!.hash).toBe(fresh);
      expect((await on.call("POST", "/environments/web/promote", {})).status).toBe(404);

      // The remote client: draft and promote.
      const remote = await connectRouter({ url: on.base, env: {}, retryDelayMs: 1 });
      expect(await remote.environments.draft("web")).toBeUndefined();
      await store.saveDraft("web", { name: "web", image: "node:24" });
      const d = (await remote.environments.draft("web"))!;
      expect(d.spec.image).toBe("node:24");
      expect((await remote.environments.promote("web", { draft: d.version })).spec.image).toBe("node:24");
    } finally {
      await new Promise((ok) => on.server.close(ok));
    }
  });

  it("the local stores refuse a draft that isn't the reviewed one", async () => {
    const dir = await tempDir("sbr-promote-");
    const store = new FileEnvironmentStore({ dir });
    await store.save("py", { name: "py", cpu: 1 }, { baseVersion: null });
    const d1 = await store.saveDraft("py", { name: "py", cpu: 2 });
    await store.saveDraft("py", { name: "py", cpu: 4 });
    await expect(store.promote("py", { draft: d1.version })).rejects.toMatchObject({ kind: "conflict" });
    expect((await store.get("py"))!.spec.cpu).toBe(1);
    expect((await store.promote("py")).spec.cpu).toBe(4);
  });

  it("deleting an environment removes its draft too, so a later promote can't bring it back", async () => {
    const dir = await tempDir("sbr-delete-draft-");
    for (const store of [new FileEnvironmentStore({ dir }), new MemoryEnvironmentStore()]) {
      await store.save("py", { name: "py", cpu: 1 }, { baseVersion: null });
      await store.saveDraft("py", { name: "py", cpu: 2 });
      expect(await store.remove("py")).toBe(true);
      expect(await store.getDraft("py")).toBeUndefined();
      await expect(store.promote("py")).rejects.toMatchObject({ kind: "not_found" });
      expect(await store.get("py")).toBeUndefined();
    }
    await expect(readFile(join(dir, "py.draft.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("MCP: prepare_environment, environment_builds, check_environment", () => {
  const ENV: EnvironmentSpec = { name: "py", setup: { script: "echo ok" } };

  it("queues builds, runs them where the process lives on, and lists them; within mayUse", async () => {
    const p = preparer();
    const r = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore([ENV, { name: "secret-one", setup: { script: "x" } }]), config: { environments: { mcp: { mayUse: ["py"] } } } });
    const { call } = await mcp(r);
    const queued = await call("prepare_environment", { name: "py" });
    expect(queued.isError, queued.text).toBe(false);
    expect(queued.json()).toMatchObject({ name: "py", builds: [{ provider: "prep", status: "queued", usable: false }], skipped: [] });
    expect(p.built).toEqual([]);
    const ran = await call("prepare_environment", { name: "py", wait: true });
    expect(ran.json().builds).toEqual([expect.objectContaining({ provider: "prep", status: "ready", usable: true, bytes: 2048, ref: expect.stringMatching(/^tpl-sbr-py-/) })]);
    const builds = await call("environment_builds", { name: "py" });
    expect(builds.json()).toEqual([expect.objectContaining({ provider: "prep", status: "ready", current: true })]);
    expect((await call("environment_builds", { name: "secret-one" })).text).toMatch(/mayUse/);
    expect((await call("prepare_environment", { name: "secret-one" })).isError).toBe(true);
  });

  it("a host whose router lives per request (the hosted router) never runs builds in the call", async () => {
    const p = preparer();
    const r = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore([ENV]) });
    const { call } = await mcp(r, { jobs: false });
    expect((await call("prepare_environment", { name: "py", wait: true })).json().builds[0].status).toBe("queued");
    expect(p.built).toEqual([]);
  });

  it("check_environment only with environments.mcp.mayCheck: it creates real boxes", async () => {
    const shell = localShellProvider({ id: "shell" });
    shells.push(shell);
    const make = (mayCheck: boolean) =>
      new SandboxRouter({
        providers: [shell],
        ledger: new MemoryLedger(),
        env: {},
        bringUp: { pollMs: 20 },
        environments: new MemoryEnvironmentStore([{ name: "plain", env: { MODE: "x" } }]),
        config: { providers: { shell: { freeTier: { kind: "unlimited" } } }, environments: { mcp: { mayCheck } } },
      });
    expect(await (await mcp(make(false))).tools()).not.toContain("check_environment");
    const { call, tools } = await mcp(make(true));
    expect(await tools()).toEqual(expect.arrayContaining(["check_environment", "prepare_environment", "environment_builds", "switch_sandbox_network"]));
    const report = await call("check_environment", { name: "plain", providers: ["shell"] });
    expect(report.isError, report.text).toBe(false);
    expect(report.json()).toMatchObject({ name: "plain", providers: [expect.objectContaining({ provider: "shell" })] });
  });
});

describe("repository import: create --from repo:… saves a draft only", () => {
  async function checkout(def: unknown, extra: Record<string, string> = {}) {
    const root = await tempDir("sbr-repo-");
    await mkdir(join(root, ".sandboxrouting"), { recursive: true });
    await writeFile(join(root, ".sandboxrouting", "environment.json"), JSON.stringify(def));
    for (const [p, c] of Object.entries(extra)) await writeFile(join(root, ".sandboxrouting", p), c);
    return root;
  }
  const io = () => {
    const out: unknown[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (v: unknown) => out.push(v), err: (l: string) => err.push(l) } };
  };

  it("from a checkout: a draft no box can use, with what it would allow and its setup script shown", async () => {
    const root = await checkout({ image: "python:3.12-slim", network: { mode: "limited", allow: ["pypi.org"] }, setup: { script: { file: "setup.sh" } } }, { "setup.sh": "pip install -r requirements.txt\n" });
    const dir = await tempDir("sbr-envs-");
    const store = new FileEnvironmentStore({ dir });
    const r = new SandboxRouter({ providers: [], ledger: new MemoryLedger(), env: {}, environments: store });
    const o = io();
    expect(await environmentCommand(r, ["create", "app"], { from: `repo:${root}` }, o.io)).toBe(0);
    expect(o.out[0]).toMatch(/^app draft [0-9a-f]{12}$/);
    expect(o.err.join("\n")).toContain("network may reach pypi.org");
    expect(o.err.join("\n")).toContain("| pip install -r requirements.txt");
    expect(o.err.join("\n")).toContain("sbr environment promote app");
    // Only a draft: nothing usable until a person promotes it.
    expect(await store.get("app")).toBeUndefined();
    expect(JSON.parse(await readFile(join(dir, "app.draft.json"), "utf8")).setup.script).toBe("pip install -r requirements.txt\n");
    await expect(r.create({ environment: "app" })).rejects.toThrow(/not found/);
    expect((await r.environments.promote("app")).spec.image).toBe("python:3.12-slim");

    // Flags don't mix with an import; a remote router can't take one.
    await expect(environmentCommand(r, ["create", "app"], { from: `repo:${root}`, image: "x" }, io().io)).rejects.toThrow(/imported as it is/);
  });

  it("paths in the definition stay inside the repository, symlinks included", async () => {
    const outside = await tempDir("sbr-outside-");
    await writeFile(join(outside, "secret.txt"), "top secret");
    const escape = await checkout({ files: { "a.txt": { path: "../../" + outside.split("/").pop() + "/secret.txt" } } });
    await expect(importFromRepo(escape, { name: "x" })).rejects.toThrow(/outside the repository/);
    const abs = await checkout({ setup: { script: { file: join(outside, "secret.txt") } } });
    await expect(importFromRepo(abs, { name: "x" })).rejects.toThrow(/outside the repository/);
    const linked = await checkout({ files: { "a.txt": { path: "link" } } });
    await symlink(join(outside, "secret.txt"), join(linked, ".sandboxrouting", "link"));
    await expect(importFromRepo(linked, { name: "x" })).rejects.toThrow(/outside the repository/);
    const inside = await checkout({ files: { "a.txt": { path: "notes.txt" } } }, { "notes.txt": "fine\n" });
    expect((await importFromRepo(inside, { name: "x" })).spec.files).toEqual({ "a.txt": { content: "fine\n" } });
    await expect(importFromRepo(await tempDir("sbr-empty-"), { name: "x" })).rejects.toThrow(/not found/);
    await expect(importFromRepo(await checkout({ name: "other" }), { name: "x" })).rejects.toThrow(/its name is "other"/);
    await expect(importFromRepo(await checkout({ secrets: { K: { value: "plain" } } }), { name: "x" })).rejects.toThrow();
  });

  it("from a GitHub URL, through the archive fetch bring-up uses; other hosts are refused", async () => {
    const src = await tempDir("sbr-archive-");
    const top = join(src, "acme-app-0123abc");
    await mkdir(join(top, ".sandboxrouting"), { recursive: true });
    await writeFile(join(top, ".sandboxrouting", "environment.json"), JSON.stringify({ image: "node:22", setup: { script: { file: "setup.sh" } } }));
    await writeFile(join(top, ".sandboxrouting", "setup.sh"), "npm ci\n");
    await writeFile(join(top, "README.md"), "not extracted\n");
    const archive = execFileSync("tar", ["-czf", "-", "-C", src, "acme-app-0123abc"]);
    const asked: string[] = [];
    const fakeFetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(archive, { status: 200 });
    }) as unknown as typeof fetch;
    const { spec, where } = await importFromRepo("https://github.com/acme/app#v1.2", { name: "app", fetch: fakeFetch });
    expect(asked).toEqual(["https://codeload.github.com/acme/app/tar.gz/v1.2"]);
    expect(where).toBe("https://github.com/acme/app#v1.2:.sandboxrouting/environment.json");
    expect(spec).toMatchObject({ name: "app", image: "node:22", setup: { script: "npm ci\n" } });

    const missing = execFileSync("tar", ["-czf", "-", "-C", src, "acme-app-0123abc/README.md"]);
    await expect(importFromRepo("https://github.com/acme/app", { name: "app", fetch: (async () => new Response(missing)) as unknown as typeof fetch })).rejects.toThrow(/has no \.sandboxrouting\/environment\.json/);
    await expect(importFromRepo("https://gitlab.com/acme/app", { name: "app", fetch: fakeFetch })).rejects.toThrow(/only GitHub/);
    await expect(importFromRepo("https://github.com/acme/app", { name: "app", fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch })).rejects.toThrow(/HTTP 404/);

    // Through the CLI command, with the fetch it is given.
    const r = new SandboxRouter({ providers: [], ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore([]) });
    const out: unknown[] = [];
    const err: string[] = [];
    expect(await environmentCommand(r, ["create", "app"], { from: "repo:https://github.com/acme/app#v1.2" }, { out: (v) => out.push(v), err: (l) => err.push(l), fetch: fakeFetch })).toBe(0);
    expect((await r.environments.draft("app"))!.spec.setup!.script).toBe("npm ci\n");
    expect(await r.environments.get("app")).toBeUndefined();
  });
});
