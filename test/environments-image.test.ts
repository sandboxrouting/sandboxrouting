// The OCI image tier (docs/environments-plan.md 7.3, config environments.imageBuilder): an image
// built from the environment's recipe with Docker, kept as an ordinary build (`<env>@<hash>/oci-image`)
// in the one builds lifecycle, and started from by customImage providers that have no prepared
// build of their own. A fake `docker` first (what is run, what is pushed), then real Docker with a
// local image and no registry.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineProvider,
  deleteFromRegistry,
  dockerProvider,
  IMAGE_TARGET,
  imageBuilderTarget,
  imageBuildProblem,
  imageTag,
  MemoryEnvironmentStore,
  MemoryLedger,
  parseImageRef,
  SandboxRouter,
  type EnvironmentSpec,
  type ExecResult,
  type ProviderAdapter,
  type ResolvedSpec,
} from "../src/index.js";

const PY: EnvironmentSpec = { name: "py", image: "python:3.12-slim", files: { "conf.txt": { content: "x=1\n" } }, setup: { script: "echo built > /opt/marker" } };

function fakeDocker(o: { fail?: RegExp } = {}) {
  const runs: string[][] = [];
  const images = new Map<string, string>(); // tag -> artifact
  const run = async (args: string[]): Promise<ExecResult> => {
    runs.push(args);
    const line = args.join(" ");
    if (o.fail?.test(line)) return { stdout: "", stderr: "boom", exitCode: 1 };
    if (args[0] === "build") {
      const tag = args[args.indexOf("-t") + 1]!;
      const artifact = args.find((a) => a.startsWith("sandboxrouting.artifact="))!.split("=")[1]!;
      images.set(tag, artifact);
    }
    if (args[0] === "image") return { stdout: "12345\n", stderr: "", exitCode: 0 };
    if (args[0] === "images") return { stdout: [...images.keys()].join("\n") + "\n", stderr: "", exitCode: 0 };
    if (args[0] === "rmi") images.delete(args[2]!);
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  // The registry: nothing pushed is found there (deletion has its own tests below).
  const fetched: string[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    fetched.push(`${init?.method ?? "GET"} ${String(url)}`);
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { runs, images, run, fetch, fetched };
}

function customImageProvider(id: string, o: { prepares?: boolean } = {}) {
  const images: (string | undefined)[] = [];
  const execs: string[] = [];
  let n = 0;
  const adapter: ProviderAdapter = defineProvider({
    info: {
      id,
      name: id,
      homepage: "https://example.com",
      env: [],
      capabilities: ["customImage"],
      isolation: "microvm",
      freeTier: { tier: { kind: "unlimited" } },
      pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      ...(o.prepares ? { prepareVersion: "1" } : {}),
    },
    create: async (spec) => {
      images.push(spec.prepared?.ref ?? spec.image);
      return { providerSandboxId: `${id}-${++n}` };
    },
    exec: async (_id, command) => {
      execs.push(command);
      return { stdout: command.includes("HOME") ? "/root\n" : "", stderr: "", exitCode: 0 };
    },
    writeFile: async () => undefined,
    kill: async () => undefined,
    ...(o.prepares ? { buildPrepared: async (req: { name: string }) => ({ ref: `native:${req.name}` }) } : {}),
  });
  return { adapter, images, execs };
}

function router(providers: ProviderAdapter[], imageBuilder: ProviderAdapter, envs: EnvironmentSpec[] = [PY], registry?: string) {
  return new SandboxRouter({
    providers,
    ledger: new MemoryLedger(),
    env: {},
    environments: new MemoryEnvironmentStore(envs),
    imageBuilder,
    bringUp: { pollMs: 10 },
    config: {
      environments: { imageBuilder: { via: "docker", ...(registry ? { registry } : {}) } },
      providers: Object.fromEntries(providers.map((p) => [p.info.id, { freeTier: { kind: "unlimited" } }])),
    },
  });
}

describe("the image tier's rules", () => {
  it("tags sbr-<env>:<hash12>, under the registry when there is one", () => {
    expect(imageTag("sbr-py-0123456789ab")).toBe("sbr-py:0123456789ab");
    expect(imageTag("sbr-py-ci-0123456789ab", "ghcr.io/acme/envs")).toBe("ghcr.io/acme/envs/sbr-py-ci:0123456789ab");
    expect(() => imageTag("other")).toThrow(/artifact name/);
  });

  it("builds only an environment with an image, no repositories, and a setup network docker build enforces", () => {
    const spec = (env: Partial<ResolvedSpec["environment"]>, s: Partial<ResolvedSpec> = {}) => ({ image: "alpine:3.20", ...s, environment: { name: "e", version: "v", hash: "v", ref: "e@v", ...env } }) as ResolvedSpec;
    expect(imageBuildProblem(spec({}))).toBeUndefined();
    expect(imageBuildProblem(spec({}, { image: undefined }))).toMatch(/no image/);
    expect(imageBuildProblem(spec({ repos: [{ url: "https://github.com/a/b" }] }))).toMatch(/repositories are never baked/);
    expect(imageBuildProblem(spec({}, { network: { mode: "none" } }))).toBeUndefined();
    expect(imageBuildProblem(spec({}, { network: { mode: "limited", allow: ["pypi.org"] } }))).toMatch(/docker build can't enforce/);
    // The setup network is what setup runs with.
    expect(imageBuildProblem(spec({ setup: { script: "x", network: { mode: "open" } } }, { network: { mode: "limited", allow: ["pypi.org"] } }))).toBeUndefined();
  });

  it("buildPrepared: a Dockerfile in a temp dir, --network from setup, pushed only with a registry", async () => {
    const d = fakeDocker();
    const local = imageBuilderTarget({ via: "docker" }, d.run);
    const req = { name: "sbr-py-0123456789ab", base: { image: "alpine:3.20" }, dockerfile: "FROM alpine:3.20\n", files: {}, cpu: 1, memoryMiB: 512, timeoutSec: 60, metadata: {} };
    expect(await local.buildPrepared!({ ...req, setupNetwork: { mode: "none" } }, { env: {}, options: {} })).toEqual({ ref: "sbr-py:0123456789ab", bytes: 12345 });
    expect(d.runs[0]!.slice(0, 3)).toEqual(["build", "--network", "none"]);
    expect(d.runs.some((r) => r[0] === "push")).toBe(false);
    await expect(local.buildPrepared!({ ...req, setupNetwork: { mode: "limited", allow: ["pypi.org"] } }, { env: {}, options: {} })).rejects.toThrow(/can't enforce/);

    const p = fakeDocker();
    const pushed = imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, p.run, p.fetch);
    expect((await pushed.buildPrepared!(req, { env: {}, options: {} })).ref).toBe("reg.example/envs/sbr-py:0123456789ab");
    expect(p.runs.map((r) => r[0])).toEqual(["build", "image", "push"]);
    expect(p.runs[0]!.slice(0, 3)).toEqual(["build", "--network", "default"]);
    // Listing: this tier's images for this registry, named as artifacts.
    expect(await pushed.listPrepared!("sbr-", { env: {}, options: {} })).toEqual([{ ref: "reg.example/envs/sbr-py:0123456789ab", name: "sbr-py-0123456789ab" }]);
    expect(await local.listPrepared!("sbr-", { env: {}, options: {} })).toEqual([{ ref: "sbr-py:0123456789ab", name: "sbr-py-0123456789ab" }]);
    const failing = imageBuilderTarget({ via: "docker" }, fakeDocker({ fail: /^build/ }).run);
    await expect(failing.buildPrepared!(req, { env: {}, options: {} })).rejects.toThrow(/docker build failed/);
  });
});

describe("image builds in the builds lifecycle", () => {
  it("prepare queues an oci-image build; a customImage provider without builds of its own starts from it, setup skipped", async () => {
    const d = fakeDocker();
    const p = customImageProvider("p");
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run, d.fetch), [PY], "reg.example/envs");
    const report = await r.environments.prepare("py", { wait: true });
    expect(report.skipped).toEqual([]);
    expect(report.builds).toHaveLength(1);
    const b = report.builds[0]!;
    expect(b).toMatchObject({ provider: IMAGE_TARGET, status: "ready", via: "recipe", usable: true, current: true, bytes: 12345 });
    expect(b.key).toBe(`py@${b.hash}/${IMAGE_TARGET}`);
    const id = (await r.ledger.read()).id!;
    expect(b.ref).toBe(`reg.example/envs/sbr-py:${b.hash}-${id}`);
    // The recipe: FROM the image, the files, the setup script; no variables, no repositories.
    const dockerfile = d.runs.find((x) => x[0] === "build")!;
    expect(dockerfile).toContain(`sandboxrouting.artifact=sbr-py-${b.hash}-${id}`);

    const sbx = await r.create({ environment: "py" });
    expect(p.images.at(-1)).toBe(b.ref);
    expect(sbx.environment).toMatchObject({ start: "image", build: b.key });
    // The script ran in the image, not in the box.
    expect(p.execs.some((c) => c.includes("setup.sh"))).toBe(false);
    expect((await r.environments.builds("py"))[0]!.usedAt).toBeTruthy();
    const plan = await r.environments.plan("py");
    expect(plan.providers[0]!.plan.start.via).toBe("image");
  });

  it("a provider's own prepared build wins; a template, or no registry (except docker), means no image", async () => {
    const d = fakeDocker();
    const own = customImageProvider("own", { prepares: true });
    const other = customImageProvider("other");
    const r = router([own.adapter, other.adapter], imageBuilderTarget({ via: "docker" }, d.run), [PY, { ...PY, name: "tpl", template: { other: "their-template" } }]);
    // Without a registry only the docker provider could start from the image: nothing here can.
    const report = await r.environments.prepare("py", { providers: [IMAGE_TARGET] });
    expect(report.skipped).toEqual([{ provider: IMAGE_TARGET, reason: expect.stringMatching(/only the docker provider/) }]);
    // Native builds are still offered.
    expect((await r.environments.prepare("py")).builds.map((x) => x.provider)).toEqual(["own"]);
  });

  it("skips environments it can't build, with the reason; the tier off says so", async () => {
    const d = fakeDocker();
    const p = customImageProvider("p");
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/x" }, d.run, d.fetch), [
      { name: "repo", image: "alpine:3.20", repos: [{ url: "https://github.com/a/b", via: "git" }], setup: { script: "true" } },
      { name: "lim", image: "alpine:3.20", network: { mode: "limited", allow: ["pypi.org"], minEnforcement: "advisory" }, setup: { script: "true" } },
    ], "reg.example/x");
    expect((await r.environments.prepare("repo", { providers: [IMAGE_TARGET] })).skipped[0]!.reason).toMatch(/never baked/);
    const off = new SandboxRouter({ providers: [p.adapter], ledger: new MemoryLedger(), env: {}, environments: new MemoryEnvironmentStore([PY]), config: { providers: { p: { freeTier: { kind: "unlimited" } } } } });
    expect((await off.environments.prepare("py", { providers: [IMAGE_TARGET] })).skipped[0]!.reason).toMatch(/image tier is off/);
  });

  it("the sweep retires a superseded image and deletes it with docker rmi; orphans named like ours go too", async () => {
    const d = fakeDocker();
    const p = customImageProvider("p");
    const store = new MemoryEnvironmentStore([PY]);
    let now = Date.parse("2026-12-19T00:00:00Z");
    const r = new SandboxRouter({
      providers: [p.adapter],
      ledger: new MemoryLedger(),
      env: {},
      environments: store,
      imageBuilder: imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run, d.fetch),
      now: () => now,
      config: { environments: { retireAfterSec: 60, imageBuilder: { via: "docker", registry: "reg.example/envs" } }, providers: { p: { freeTier: { kind: "unlimited" } } } },
    });
    const first = (await r.environments.prepare("py", { wait: true })).builds[0]!;
    await store.save("py", { ...PY, setup: { script: "echo v2 > /opt/marker" } }, { baseVersion: (await store.get("py"))!.hash });
    // An orphan: named like ours (this ledger's id), no record knows it. Another ledger's, and a
    // name from before ledgers had ids, are left alone.
    const id = (await r.ledger.read()).id!;
    d.images.set(`reg.example/envs/sbr-py:aaaaaaaaaaaa-${id}`, `sbr-py-aaaaaaaaaaaa-${id}`);
    d.images.set("reg.example/envs/sbr-py:bbbbbbbbbbbb-0000ffff", "sbr-py-bbbbbbbbbbbb-0000ffff");
    d.images.set("reg.example/envs/sbr-py:cccccccccccc", "sbr-py-cccccccccccc");
    now += 120_000;
    await r.sweep({ remote: true });
    const after = await r.environments.builds("py");
    expect(after.find((x) => x.key === first.key)).toBeUndefined();
    const removed = d.runs.filter((x) => x[0] === "rmi").map((x) => x[2]);
    expect(removed).toEqual(expect.arrayContaining([first.ref, `reg.example/envs/sbr-py:aaaaaaaaaaaa-${id}`]));
    expect(removed).not.toContain("reg.example/envs/sbr-py:bbbbbbbbbbbb-0000ffff");
    expect(removed).not.toContain("reg.example/envs/sbr-py:cccccccccccc");
    // The pushed copy was looked for in the registry too (this one answers 404: already gone).
    expect(d.fetched).toContain(`HEAD https://reg.example/v2/envs/sbr-py/manifests/${first.ref!.split(":").pop()}`);
    // The sweep ran the queued... nothing: the new version's image is built only when asked or lazily.
    expect(after.every((x) => x.status !== "retired")).toBe(true);
  });

  it("lazy: a create on a provider that prepares nothing queues an image build there", async () => {
    const d = fakeDocker();
    const p = customImageProvider("p");
    // Files only: the fake box runs no setup script, but files make it worth an image too.
    const files: EnvironmentSpec = { name: "py", image: "python:3.12-slim", files: { "conf.txt": { content: "x=1\n" } } };
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run, d.fetch), [files], "reg.example/envs");
    r.setPrepareDefault("lazy");
    await r.create({ environment: "py" });
    expect((await r.environments.builds("py")).map((b) => [b.provider, b.status])).toEqual([[IMAGE_TARGET, "queued"]]);
    await r.environments.runBuilds();
    await r.create({ environment: "py" });
    expect(p.images.at(-1)).toMatch(/^reg\.example\/envs\/sbr-py:/);
  });
});

/** A registry in memory: tags to digests, deletion on or off, optionally behind a login. */
function fakeRegistry(o: { tags: Record<string, string>; deletes?: boolean; auth?: "basic" | "bearer" }) {
  const tags = { ...o.tags };
  const calls: string[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    calls.push(`${method} ${url.pathname}${auth ? ` (${auth.split(" ")[0]})` : ""}`);
    if (url.pathname === "/token") return auth === "Basic dTpw" ? Response.json({ token: "tok" }) : new Response(null, { status: 401 });
    if (o.auth === "basic" && auth !== "Basic dTpw") return new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="r"' } });
    if (o.auth === "bearer" && auth !== "Bearer tok") return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${url.origin}/token",service="reg"` } });
    const m = /^\/v2\/(.+)\/(manifests|tags)\/(.+)$/.exec(url.pathname)!;
    if (m[2] === "tags") return Response.json({ name: m[1], tags: Object.keys(tags).length ? Object.keys(tags) : null });
    const ref = m[3]!;
    if (method === "DELETE") {
      if (!o.deletes) return new Response(null, { status: 405 });
      const had = Object.entries(tags).filter(([, d]) => d === ref);
      for (const [t] of had) delete tags[t];
      return new Response(null, { status: had.length ? 202 : 404 });
    }
    const digest = tags[ref];
    return digest ? new Response(null, { status: 200, headers: { "docker-content-digest": digest } }) : new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { tags, calls, fetch };
}

describe("deleting a pushed image from its registry", () => {
  it("reads refs as Docker does: a host part, else Docker Hub; plain HTTP only on loopback", () => {
    expect(parseImageRef("localhost:5000/sbr/sbr-py:abc")).toEqual({ host: "localhost:5000", base: "http://localhost:5000", repo: "sbr/sbr-py", tag: "abc" });
    expect(parseImageRef("ghcr.io/acme/sbr-py:abc")).toMatchObject({ base: "https://ghcr.io", repo: "acme/sbr-py" });
    expect(parseImageRef("acme/sbr-py:abc")).toMatchObject({ host: "registry-1.docker.io", repo: "acme/sbr-py" });
    expect(() => parseImageRef("localhost:5000/sbr/x")).toThrow(/no tag/);
  });

  it("deletes the tag's manifest by digest; already gone is fine", async () => {
    const reg = fakeRegistry({ tags: { a: "sha256:1", b: "sha256:2" }, deletes: true });
    expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", reg.fetch)).toBe("deleted");
    expect(reg.tags).toEqual({ b: "sha256:2" });
    expect(reg.calls).toContain("DELETE /v2/sbr/sbr-py/manifests/sha256:1");
    expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", reg.fetch)).toBe("gone");
  });

  it("keeps a manifest another tag points at, and leaves it to a registry that won't delete", async () => {
    const shared = fakeRegistry({ tags: { a: "sha256:1", b: "sha256:1" }, deletes: true });
    expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", shared.fetch)).toBe("shared");
    expect(shared.calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    const off = fakeRegistry({ tags: { a: "sha256:1" } });
    expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", off.fetch)).toBe("refused");
    const locked = fakeRegistry({ tags: { a: "sha256:1" }, deletes: true, auth: "basic" });
    const old = process.env["DOCKER_CONFIG"];
    process.env["DOCKER_CONFIG"] = "/nonexistent-sbr-docker-config";
    try {
      expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", locked.fetch)).toBe("refused");
    } finally {
      if (old === undefined) delete process.env["DOCKER_CONFIG"];
      else process.env["DOCKER_CONFIG"] = old;
    }
    // Unreachable: transient, so the sweep tries again.
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof globalThis.fetch;
    await expect(deleteFromRegistry("localhost:5000/sbr/sbr-py:a", down)).rejects.toMatchObject({ kind: "transient" });
  });

  it("answers a login challenge with Docker's saved login (Basic, or a Bearer token from the realm)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sbr-docker-config-"));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ auths: { "localhost:5000": { auth: "dTpw" } } }));
    const old = process.env["DOCKER_CONFIG"];
    process.env["DOCKER_CONFIG"] = dir;
    try {
      const basic = fakeRegistry({ tags: { a: "sha256:1" }, deletes: true, auth: "basic" });
      expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", basic.fetch)).toBe("deleted");
      const bearer = fakeRegistry({ tags: { a: "sha256:1" }, deletes: true, auth: "bearer" });
      expect(await deleteFromRegistry("localhost:5000/sbr/sbr-py:a", bearer.fetch)).toBe("deleted");
      expect(bearer.calls).toContain("GET /token (Basic)");
      expect(bearer.calls).toContain("DELETE /v2/sbr/sbr-py/manifests/sha256:1 (Bearer)");
    } finally {
      if (old === undefined) delete process.env["DOCKER_CONFIG"];
      else process.env["DOCKER_CONFIG"] = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("docker", ["image", "inspect", "alpine:3.20"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

describe.skipIf(!dockerUp)("the image tier on real Docker (local image, no registry)", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const t of made) execFileSync("docker", ["rmi", "-f", t], { stdio: "ignore" });
  });

  it("builds FROM the image with the files and setup, and the docker provider starts from it", async () => {
    const env: EnvironmentSpec = {
      name: "imgtest",
      image: "alpine:3.20",
      network: { mode: "none" },
      files: { "/etc/sbr-image.conf": { content: "from=image\n" } },
      setup: { script: "echo built-in-image > /opt-marker; date +%s%N > /built-at" },
    };
    const r = new SandboxRouter({
      providers: [dockerProvider],
      ledger: new MemoryLedger(),
      env: {},
      environments: new MemoryEnvironmentStore([env]),
      config: { defaults: { timeoutSec: 120 }, environments: { imageBuilder: { via: "docker" } } },
    });
    const report = await r.environments.prepare("imgtest", { providers: [IMAGE_TARGET], wait: true });
    const b = report.builds[0]!;
    expect(b, JSON.stringify(report)).toMatchObject({ status: "ready", provider: IMAGE_TARGET });
    made.push(b.ref!);
    expect(b.ref).toBe(`sbr-imgtest:${b.hash}-${(await r.ledger.read()).id}`);
    expect(execFileSync("docker", ["image", "inspect", "-f", '{{index .Config.Labels "sandboxrouting.image"}}', b.ref!]).toString().trim()).toBe("1");

    const sbx = await r.create({ environment: "imgtest" });
    try {
      expect(sbx.environment).toMatchObject({ start: "image", build: b.key });
      expect((await sbx.commands.run("cat /opt-marker /etc/sbr-image.conf")).stdout).toBe("built-in-image\nfrom=image\n");
      const builtAt = (await sbx.commands.run("cat /built-at")).stdout;
      const again = await r.create({ environment: "imgtest" });
      try {
        // The same image: setup ran once, at build time.
        expect((await again.commands.run("cat /built-at")).stdout).toBe(builtAt);
      } finally {
        await again.kill();
      }
    } finally {
      await sbx.kill();
    }
  }, 300_000);
});

let registryImage = false;
try {
  if (dockerUp) {
    execFileSync("docker", ["image", "inspect", "registry:2"], { stdio: "ignore", timeout: 10_000 });
    registryImage = true;
  }
} catch {
  /* skip */
}

describe.skipIf(!registryImage)("the image tier on real Docker, pushed to a real registry", () => {
  let container = "";
  let registry = "";
  let base = "";
  const made: string[] = [];
  beforeAll(async () => {
    // registry:2 on a free loopback port, with deletion on (it is off by default).
    container = execFileSync("docker", ["run", "-d", "--rm", "-e", "REGISTRY_STORAGE_DELETE_ENABLED=true", "-p", "127.0.0.1::5000", "--label", "sandboxrouting.test=registry", "registry:2"]).toString().trim();
    const port = execFileSync("docker", ["port", container, "5000/tcp"]).toString().trim().split("\n")[0]!.split(":").pop();
    registry = `localhost:${port}/sbr`;
    base = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${base}/v2/`).then((r) => r.ok, () => false)) return;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    throw new Error("the registry didn't come up");
  }, 60_000);
  afterAll(() => {
    for (const t of made) execFileSync("docker", ["rmi", "-f", t], { stdio: "ignore" });
    if (container) execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  });

  const localImage = (ref: string) => {
    try {
      execFileSync("docker", ["image", "inspect", ref], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };

  it("prepare pushes; a box starts from the pulled image with setup done; retiring deletes it from the registry", async () => {
    const env: EnvironmentSpec = {
      name: "regtest",
      image: "alpine:3.20",
      network: { mode: "none" },
      files: { "/etc/sbr-registry.conf": { content: "from=registry\n" } },
      setup: { script: "echo pushed > /opt-marker; date +%s%N > /built-at" },
    };
    const store = new MemoryEnvironmentStore([env]);
    let now = Date.now();
    const r = new SandboxRouter({
      providers: [dockerProvider],
      ledger: new MemoryLedger(),
      env: {},
      environments: store,
      now: () => now,
      config: { defaults: { timeoutSec: 120 }, environments: { retireAfterSec: 60, imageBuilder: { via: "docker", registry } } },
    });
    const report = await r.environments.prepare("regtest", { providers: [IMAGE_TARGET], wait: true });
    const b = report.builds[0]!;
    expect(b, JSON.stringify(report)).toMatchObject({ status: "ready", provider: IMAGE_TARGET });
    made.push(b.ref!);
    const tag = `${b.hash}-${(await r.ledger.read()).id}`;
    expect(b.ref).toBe(`${registry}/sbr-regtest:${tag}`);

    // In the registry: the tag, and its manifest.
    const tags = (await (await fetch(`${base}/v2/sbr/sbr-regtest/tags/list`)).json()) as { tags: string[] };
    expect(tags.tags).toEqual([tag]);
    const manifest = await fetch(`${base}/v2/sbr/sbr-regtest/manifests/${tag}`, { method: "HEAD", headers: { Accept: "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json" } });
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("docker-content-digest")).toMatch(/^sha256:/);

    // Gone from this machine: the box's create pulls it from the registry.
    execFileSync("docker", ["rmi", "-f", b.ref!], { stdio: "ignore" });
    expect(localImage(b.ref!)).toBe(false);
    const sbx = await r.create({ environment: "regtest" });
    try {
      expect(sbx.environment).toMatchObject({ start: "image", build: b.key });
      expect(localImage(b.ref!)).toBe(true);
      expect((await sbx.commands.run("cat /opt-marker /etc/sbr-registry.conf")).stdout).toBe("pushed\nfrom=registry\n");
      // Setup ran at build time, not in the box.
      expect((await sbx.commands.run("test -s /built-at && echo yes")).stdout).toBe("yes\n");
    } finally {
      await sbx.kill();
    }

    // A new version supersedes it; after the grace period the sweep retires it and deletes both copies.
    await store.save("regtest", { ...env, setup: { script: "echo v2 > /opt-marker" } }, { baseVersion: (await store.get("regtest"))!.hash });
    now += 120_000;
    await r.sweep({ remote: true });
    expect((await r.environments.builds("regtest")).find((x) => x.key === b.key)).toBeUndefined();
    expect(localImage(b.ref!)).toBe(false);
    const after = (await (await fetch(`${base}/v2/sbr/sbr-regtest/tags/list`)).json()) as { tags: string[] | null };
    expect(after.tags ?? []).not.toContain(tag);
    expect((await fetch(`${base}/v2/sbr/sbr-regtest/manifests/${tag}`, { method: "HEAD" })).status).toBe(404);
  }, 300_000);
});
