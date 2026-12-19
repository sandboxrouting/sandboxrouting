// Bring-up against the local shell provider: files, repositories (an archive fetched by the router,
// with a fake fetch), the setup script (detached, polled; in the foreground where detached processes
// die), the readiness check, and what happens when any of it fails: the environment's failure stops
// the create (no failover, no mark, no health sample); the infrastructure's fails over.

import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENVIRONMENT_KEY, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, SandboxRouterError, type EnvironmentSpec, type ProviderAdapter } from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

const tier = { kind: "monthly-credit" as const, usd: 30 };
const shells: LocalShell[] = [];
const routers: SandboxRouter[] = [];
const temps: string[] = [];

afterEach(async () => {
  for (const r of routers.splice(0)) {
    for (const id of Object.keys((await r.ledger.read()).sandboxes)) await rm(`/tmp/sbr-env/${id}`, { recursive: true, force: true });
  }
  for (const s of shells.splice(0)) await s.cleanup();
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});

function shell(o: Parameters<typeof localShellProvider>[0]): LocalShell {
  const s = localShellProvider(o);
  shells.push(s);
  return s;
}

function router(providers: ProviderAdapter[], envs: EnvironmentSpec[], fetch?: typeof globalThis.fetch) {
  const store = new MemoryEnvironmentStore(envs);
  const r = new SandboxRouter({ providers, ledger: new MemoryLedger(), env: {}, environments: store, bringUp: { pollMs: 50, ...(fetch ? { fetch } : {}) } });
  routers.push(r);
  return { r, store };
}

async function rejection(p: Promise<unknown>): Promise<SandboxRouterError> {
  try {
    await p;
  } catch (err) {
    return err as SandboxRouterError;
  }
  throw new Error("expected the create to fail");
}

describe("bring-up", () => {
  it("setup through sudo keeps the environment's variables, where sudo resets them and ignores -E", async () => {
    // A box where the user isn't root and sudo works without a password but resets the environment,
    // ignoring -E with a warning and setting HOME to root's (sudo-rs, as on current Ubuntu runners):
    // `id` and `sudo` on PATH say so.
    const fake = await mkdtemp(join(tmpdir(), "sbr-fake-sudo-"));
    temps.push(fake);
    await writeFile(join(fake, "id"), '#!/bin/sh\nif [ "$1" = -u ]; then echo 1000; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
    await writeFile(
      join(fake, "sudo"),
      [
        "#!/bin/sh",
        "while [ $# -gt 0 ]; do case \"$1\" in -E) echo \"sudo: preserving the entire environment is not supported, '-E' is ignored\" >&2; shift ;; -*) shift ;; *) break ;; esac; done",
        'exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const a = shell({ id: "a", tier, createEnv: true });
    const { r } = router([a], [{ name: "vars", env: { PATH: `${fake}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, GREETING: "it's \"quoted\"\nand two lines" }, setup: { script: 'printf "%s" "$GREETING" > saw.txt; echo here > "$HOME/home-saw"' } }]);
    const sbx = await r.create({ environment: "vars" });
    const home = a.dirs.get(sbx.providerSandboxId)!;
    expect(readFileSync(join(home, "saw.txt"), "utf8")).toBe('it\'s "quoted"\nand two lines');
    // $HOME is the box's, as the setup's user had it, not root's.
    expect(readFileSync(join(home, "home-saw"), "utf8")).toBe("here\n");
    const bringUp = (await r.ledger.read()).sandboxes[sbx.id]!.environment!.bringUp!;
    expect(bringUp).toMatchObject({ state: "done", asRoot: "sudo" });
    expect(bringUp.logTail ?? "").not.toMatch(/-E/);
  });

  it("files, a setup script and a readiness check, before create returns", async () => {
    const a = shell({ id: "a", tier });
    const { r, store } = router(
      [a],
      [
        {
          name: "py",
          files: { "cfg/app.toml": { content: "debug = true\n", mode: 0o600 }, "bin/hello": { content: Buffer.from("#!/bin/sh\necho hi\n").toString("base64"), encoding: "base64", mode: 0o755 } },
          setup: {
            script: "echo installing; cat cfg/app.toml > setup-saw.txt; (sleep 0.3; touch ready.flag) &",
            ready: { command: "test -f ready.flag", timeoutSec: 10, intervalSec: 0.1 },
          },
        },
      ],
    );
    const v = (await store.get("py"))!;
    const sbx = await r.create({ environment: "py" });
    const home = a.dirs.get(sbx.providerSandboxId)!;
    expect(readFileSync(join(home, "cfg/app.toml"), "utf8")).toBe("debug = true\n");
    expect(statSync(join(home, "cfg/app.toml")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "bin/hello")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(home, "setup-saw.txt"), "utf8")).toBe("debug = true\n");
    expect(existsSync(join(home, "ready.flag"))).toBe(true);

    // The record, its metadata, the view and the handle say what it was made from and how bring-up went.
    const rec = (await r.ledger.read()).sandboxes[sbx.id]!;
    expect(rec.state).toBe("running");
    expect(rec.metadata[ENVIRONMENT_KEY]).toBe(`py@${v.hash}`);
    expect(rec.environment).toMatchObject({ name: "py", version: v.hash, hash: v.hash, start: "default", network: { mode: "open", enforcement: "none" } });
    expect(rec.environment!.bringUp).toMatchObject({ state: "done", asRoot: expect.stringMatching(/^(root|sudo|user)$/), logTail: "installing\n" });
    expect(rec.environment!.bringUp!.setupMs).toBeGreaterThanOrEqual(0);
    expect(rec.environment!.bringUp!.readyMs).toBeGreaterThanOrEqual(0);
    expect((await r.get(sbx.id))!.environment).toBe(`py@${v.hash}`);
    expect(sbx.environment?.bringUp?.state).toBe("done");
    expect((await r.connect(sbx.id)).environment?.name).toBe("py");
    // The adapter got an ordinary spec: no environment, no network policy.
    expect(a.specs.get(sbx.providerSandboxId)).not.toHaveProperty("environment");
  });

  it("a box with no environment has no environment in its record or view", async () => {
    const a = shell({ id: "a", tier });
    const { r } = router([a], []);
    const sbx = await r.create({});
    expect((await r.ledger.read()).sandboxes[sbx.id]).not.toHaveProperty("environment");
    expect(await r.get(sbx.id)).not.toHaveProperty("environment");
    expect(sbx.environment).toBeUndefined();
  });

  it("the setup script's failure stops the create: no failover, no mark, no health sample, the log tail in the error", async () => {
    const a = shell({ id: "a", tier, rate: 0.000001 });
    const b = shell({ id: "b", tier, rate: 0.00001 });
    const { r } = router([a, b], [{ name: "broken", setup: { script: "echo compiling; echo 'error: no such package' >&2; exit 3" } }]);
    const err = await rejection(r.create({ environment: "broken", strategy: "cheapest" }));
    expect(err).toBeInstanceOf(SandboxRouterError);
    expect(err.kind).toBe("invalid");
    expect(err.message).toMatch(/^environment broken: setup exited 3 \(on a, sandbox sbr_\S+, now killed\)/);
    expect(err.message).toContain("compiling\nerror: no such package");
    expect(a.created).toHaveLength(1);
    expect(b.created).toHaveLength(0);
    expect(a.killed).toEqual(a.created);
    const data = await r.ledger.read();
    const [rec] = Object.values(data.sandboxes);
    expect(rec).toMatchObject({ state: "failed", provider: "a" });
    expect(rec!.environment!.bringUp).toMatchObject({ state: "failed", logTail: expect.stringContaining("no such package") });
    expect(data.marks).toEqual([]);
    expect((data.health["a"] ?? []).filter((s) => !s.ok)).toEqual([]);
  });

  it("a readiness check that never passes is the environment's failure too", async () => {
    const a = shell({ id: "a", tier });
    const b = shell({ id: "b", tier });
    const { r } = router([a, b], [{ name: "slow", setup: { ready: { command: "test -f never", timeoutSec: 0.3, intervalSec: 0.05 } } }]);
    const err = await rejection(r.create({ environment: "slow" }));
    expect(err.kind).toBe("invalid");
    expect(err.message).toMatch(/environment slow: ready check didn't pass in 0\.3s \(last: exit 1/);
    expect(a.created.length + b.created.length).toBe(1);
  });

  it("an infrastructure failure during bring-up fails over, with a health sample", async () => {
    const a = shell({
      id: "a",
      tier,
      rate: 0.000001,
      execHook: (_id, command) => (command.includes("setup.exit") ? Object.assign(new Error("connection reset"), { status: 503 }) : undefined),
    });
    const b = shell({ id: "b", tier, rate: 0.00001 });
    const { r } = router([a, b], [{ name: "py", setup: { script: "echo ok > done.txt" } }]);
    const sbx = await r.create({ environment: "py", strategy: "cheapest" });
    expect(sbx.provider).toBe("b");
    expect(sbx.route.map((x) => [x.provider, x.outcome])).toEqual([
      ["a", "failed"],
      ["b", "created"],
    ]);
    expect(sbx.route[0]!.detail).toMatch(/environment py: bring-up failed: .*connection reset/);
    expect(a.killed).toEqual(a.created);
    const data = await r.ledger.read();
    const failed = Object.values(data.sandboxes).find((s) => s.provider === "a")!;
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed.environment!.bringUp!.state).toBe("failed");
    expect(data.health["a"]!.some((s) => !s.ok && s.kind === "transient")).toBe(true);
    expect(readFileSync(join(b.dirs.get(sbx.providerSandboxId)!, "done.txt"), "utf8")).toBe("ok\n");
  });

  it("a detached setup outlives a provider's per-command limit", async () => {
    const a = shell({ id: "a", tier, info: { maxExecSec: 1 } });
    // Like a provider that cuts every command off after a second.
    const exec = a.exec.bind(a);
    a.exec = (id, command, opts, ctx) => exec(id, command, { ...opts, timeoutSec: Math.min(opts.timeoutSec ?? 1, 1) }, ctx);
    const { r } = router([a], [{ name: "long", setup: { script: "sleep 1.6; echo finished > long.txt", timeoutSec: 30 } }]);
    const sbx = await r.create({ environment: "long" });
    expect(readFileSync(join(a.dirs.get(sbx.providerSandboxId)!, "long.txt"), "utf8")).toBe("finished\n");
    expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.bringUp!.setupMs).toBeGreaterThanOrEqual(1500);
  });

  it("runs in the foreground where the provider ends detached processes", async () => {
    const a = shell({ id: "a", tier, info: { detached: false, maxExecSec: 60 } });
    const commands: string[] = [];
    const exec = a.exec.bind(a);
    a.exec = (id, command, opts, ctx) => {
      commands.push(command);
      return exec(id, command, opts, ctx);
    };
    const { r } = router([a], [{ name: "fg", setup: { script: "echo fg > fg.txt", timeoutSec: 30 } }]);
    const sbx = await r.create({ environment: "fg" });
    expect(readFileSync(join(a.dirs.get(sbx.providerSandboxId)!, "fg.txt"), "utf8")).toBe("fg\n");
    expect(commands.some((c) => c.includes("setsid"))).toBe(false);
  });

  it("a setup that doesn't finish in its time limit fails", async () => {
    const a = shell({ id: "a", tier });
    const { r } = router([a], [{ name: "hang", setup: { script: "sleep 30", timeoutSec: 1 } }]);
    const err = await rejection(r.create({ environment: "hang" }));
    expect(err.message).toMatch(/environment hang: setup didn't finish in 1s/);
  });

  it("a GitHub repository: the router fetches the archive and pushes it; setup runs in it", async () => {
    const src = await mkdtemp(join(tmpdir(), "sbr-env-repo-"));
    temps.push(src);
    await mkdir(join(src, "app-0123abc"));
    await writeFile(join(src, "app-0123abc", "README.md"), "# app\n");
    const tgz = spawnSync("tar", ["-czf", "-", "-C", src, "app-0123abc"]).stdout as Buffer;
    const calls: { url: string; auth?: string }[] = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.["authorization"] });
      return new Response(new Uint8Array(tgz), { status: 200 });
    }) as typeof globalThis.fetch;
    const a = shell({ id: "a", tier });
    const { r } = router([a], [{ name: "app", repos: [{ url: "https://github.com/acme/app", ref: "main" }], setup: { script: "ls > files.txt" } }], fetch);
    const sbx = await r.create({ environment: "app" });
    const home = a.dirs.get(sbx.providerSandboxId)!;
    expect(readFileSync(join(home, "app/README.md"), "utf8")).toBe("# app\n");
    // The setup's working directory is the first repository.
    expect(readFileSync(join(home, "app/files.txt"), "utf8")).toContain("README.md");
    expect(calls).toEqual([{ url: "https://codeload.github.com/acme/app/tar.gz/main", auth: undefined }]);
  });

  it("a private repository: the router reads the token and fetches with it; the box never gets it", async () => {
    const src = await mkdtemp(join(tmpdir(), "sbr-env-repo-"));
    temps.push(src);
    await mkdir(join(src, "x"));
    await writeFile(join(src, "x", "secret.txt"), "private\n");
    const tgz = spawnSync("tar", ["-czf", "-", "-C", src, "x"]).stdout as Buffer;
    const calls: { url: string; auth?: string }[] = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.["authorization"] });
      return new Response(new Uint8Array(tgz), { status: 200 });
    }) as typeof globalThis.fetch;
    // A provider that injects nothing, with no broker: the token's binding is the router's only.
    const a = shell({ id: "a", tier, createEnv: true });
    const { r } = router([a], [], fetch);
    const sbx = await r.create({
      environment: { name: "priv", secrets: { GH_TOKEN: { value: "ghp_secretvalue123", preset: "github" } }, repos: [{ url: "https://github.com/acme/priv", auth: { secret: "GH_TOKEN" } }] },
    });
    expect(calls).toEqual([{ url: "https://api.github.com/repos/acme/priv/tarball", auth: "Bearer ghp_secretvalue123" }]);
    expect(readFileSync(join(a.dirs.get(sbx.providerSandboxId)!, "priv/secret.txt"), "utf8")).toBe("private\n");
    // The box has neither the token nor a placeholder for it.
    expect(a.specs.get(sbx.providerSandboxId)!.env["GH_TOKEN"]).toBeUndefined();
    expect(a.specs.get(sbx.providerSandboxId)!.nativeSecrets).toBeUndefined();
  });

  it("a repository the router can't fetch is the environment's failure, before or without a box", async () => {
    const fetch = (async () => new Response("nope", { status: 404 })) as unknown as typeof globalThis.fetch;
    const a = shell({ id: "a", tier });
    const b = shell({ id: "b", tier });
    const { r } = router([a, b], [{ name: "gone", repos: [{ url: "https://github.com/acme/gone" }] }], fetch);
    const err = await rejection(r.create({ environment: "gone" }));
    expect(err.kind).toBe("invalid");
    expect(err.message).toMatch(/fetching https:\/\/github\.com\/acme\/gone: HTTP 404 \(a private repository needs auth\.secret\)/);
    expect(a.created.length + b.created.length).toBe(1);
  });
});

describe("bring-up: repositories cloned in the box", () => {
  it("via git: a shallow clone (at a ref: init, fetch, checkout); a failed clone is the environment's failure", async () => {
    const seen: string[] = [];
    let fail = false;
    const a = shell({
      id: "a",
      tier,
      execHook: (_id, command) => {
        if (!/git (clone|init)/.test(command)) return undefined;
        seen.push(command);
        return fail ? { stdout: "", stderr: "fatal: repository not found", exitCode: 128 } : { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const { r } = router(
      [a],
      [
        { name: "lab", repos: [{ url: "https://gitlab.com/acme/lib.git" }, { url: "https://gitlab.com/acme/tools", ref: "v1.2", path: "t", depth: 0 }] },
      ],
    );
    await r.create({ environment: "lab" });
    expect(seen[0]).toMatch(/^git clone -q --depth 1 'https:\/\/gitlab\.com\/acme\/lib\.git' '\/.+\/lib'$/);
    expect(seen[1]).toMatch(/git init -q; git remote add origin 'https:\/\/gitlab\.com\/acme\/tools'; git fetch -q origin 'v1\.2'; git checkout -q FETCH_HEAD$/);
    fail = true;
    const err = await rejection(r.create({ environment: "lab" }));
    expect(err.kind).toBe("invalid");
    expect(err.message).toMatch(/cloning https:\/\/gitlab\.com\/acme\/lib\.git failed \(exit 128\): fatal: repository not found/);
  });
});

describe("bring-up and the lifecycle", () => {
  it("a box still in bring-up can't be connected to; the sweep ends one whose bring-up never finished", async () => {
    const a = shell({ id: "a", tier });
    let now = Date.parse("2026-12-01T00:00:00Z");
    const r = new SandboxRouter({ providers: [a], ledger: new MemoryLedger(), env: {}, now: () => now });
    routers.push(r);
    const start = new Date(now).toISOString();
    await r.ledger.update((d) => {
      d.sandboxes["sbr_pendingbox01"] = {
        id: "sbr_pendingbox01",
        provider: "a",
        state: "running",
        providerSandboxId: "a-77",
        cpu: 1,
        memoryMiB: 1024,
        createdAt: start,
        metadata: {},
        expiresAt: new Date(now + 24 * 3600_000).toISOString(),
        segments: [{ start }],
        environment: { name: "py", version: "abc", hash: "abc", start: "default", network: { mode: "open", enforcement: "none" }, bringUp: { state: "pending", timeoutSec: 600 } },
      };
    });
    await expect(r.connect("sbr_pendingbox01")).rejects.toThrow(/still being set up \(environment py\)/);
    now += 600_000; // within the time limit plus margin
    expect(await r.sweep()).toMatchObject({ failed: 0 });
    now += 301_000;
    expect(await r.sweep()).toMatchObject({ failed: 1 });
    const rec = (await r.ledger.read()).sandboxes["sbr_pendingbox01"]!;
    expect(rec).toMatchObject({ state: "failed", error: "environment py: bring-up never finished (process exited?)" });
    expect(rec.environment!.bringUp!.state).toBe("failed");
    expect(a.killed).toContain("a-77");
  });

  it("a moved box is made from the same environment version", async () => {
    const a = shell({ id: "a", tier });
    const { r, store } = router([a], [{ name: "py", files: { "marker.txt": { content: "v1" } } }]);
    const v1 = (await store.get("py"))!;
    const old = await r.create({ environment: "py" });
    await old.commands.run("mkdir -p work && echo hi > work/x.txt");
    store.put({ name: "py", files: { "marker.txt": { content: "v2" } } });
    const moved = await r.move(old.id);
    expect(moved.environment?.version).toBe(v1.hash);
    expect(readFileSync(join(a.dirs.get(moved.providerSandboxId)!, "marker.txt"), "utf8")).toBe("v1");
    expect(readFileSync(join(a.dirs.get(moved.providerSandboxId)!, "work/x.txt"), "utf8")).toBe("hi\n");
  });

  it("jobs pin the environment's version at submit", async () => {
    const a = shell({ id: "a", tier });
    const { r, store } = router([a], [{ name: "py", cpu: 1 }], undefined);
    const v1 = (await store.get("py"))!;
    const job = await r.jobs.submit({ sandbox: { environment: "py" }, steps: [{ run: "true" }] });
    store.put({ name: "py", cpu: 2 });
    expect((await r.ledger.read()).jobs[job.id]!.spec.sandbox?.environment).toBe(`py@${v1.hash}`);
    await expect(r.jobs.submit({ sandbox: { environment: "nope" }, steps: [{ run: "true" }] })).rejects.toMatchObject({ kind: "invalid" });
  });

  it("a job's boxes are made from the pinned version", async () => {
    const a = shell({ id: "a", tier });
    const { r, store } = router([a], [{ name: "py", files: { "marker.txt": { content: "v1" } } }]);
    const v1 = (await store.get("py"))!;
    const view = await r.jobs.run({ sandbox: { environment: "py" }, steps: [{ run: "cat $HOME/marker.txt" }] });
    expect(view.state).toBe("succeeded");
    const box = (await r.ledger.read()).sandboxes[view.placements[0]!.sandboxId]!;
    expect(box.metadata[ENVIRONMENT_KEY]).toBe(`py@${v1.hash}`);
  });
});
