// The OCI image tier (docs/environments-plan.md 7.3, config environments.imageBuilder): an image
// built from the environment's recipe with Docker, kept as an ordinary build (`<env>@<hash>/oci-image`)
// in the one builds lifecycle, and started from by customImage providers that have no prepared
// build of their own. A fake `docker` first (what is run, what is pushed), then real Docker with a
// local image and no registry.

import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  defineProvider,
  dockerProvider,
  IMAGE_TARGET,
  imageBuilderTarget,
  imageBuildProblem,
  imageTag,
  MemoryEnvironmentStore,
  MemoryLedger,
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
  return { runs, images, run };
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
    const pushed = imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, p.run);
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
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run), [PY], "reg.example/envs");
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
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/x" }, d.run), [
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
      imageBuilder: imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run),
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
    // The sweep ran the queued... nothing: the new version's image is built only when asked or lazily.
    expect(after.every((x) => x.status !== "retired")).toBe(true);
  });

  it("lazy: a create on a provider that prepares nothing queues an image build there", async () => {
    const d = fakeDocker();
    const p = customImageProvider("p");
    // Files only: the fake box runs no setup script, but files make it worth an image too.
    const files: EnvironmentSpec = { name: "py", image: "python:3.12-slim", files: { "conf.txt": { content: "x=1\n" } } };
    const r = router([p.adapter], imageBuilderTarget({ via: "docker", registry: "reg.example/envs" }, d.run), [files], "reg.example/envs");
    r.setPrepareDefault("lazy");
    await r.create({ environment: "py" });
    expect((await r.environments.builds("py")).map((b) => [b.provider, b.status])).toEqual([[IMAGE_TARGET, "queued"]]);
    await r.environments.runBuilds();
    await r.create({ environment: "py" });
    expect(p.images.at(-1)).toMatch(/^reg\.example\/envs\/sbr-py:/);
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
