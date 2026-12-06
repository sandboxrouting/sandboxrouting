// The runner-host audit (src/core/runner-host.ts) on the fake provider's simulated box: each step
// fails alone, with a message that names it, and the others still run.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { builtinProviders } from "../src/index.js";
import { auditRunnerHost, expectedOs, imageName, runnerHostLine, RUNNER_HOST_LIFE_SEC, RUNNER_HOST_STEPS, type RunnerHostResult } from "../src/core/runner-host.js";
import { fakeProvider, router, type FakeOpts, type FakeShell } from "./fake.js";

const realClock = { now: Date.now, advance() {}, set() {} };

function box(shell: FakeShell = {}, more: Partial<FakeOpts> = {}) {
  const p = fakeProvider({ id: "box", tier: { kind: "unlimited" }, capabilities: ["customImage"], isolation: "microvm", shell, ...more });
  const { router: r } = router([p], {}, realClock);
  return { p, r };
}

const audit = (r: Awaited<ReturnType<typeof box>>["r"], opts = {}) => auditRunnerHost(r, "box", { holdSec: 0, ...opts });

function others(res: RunnerHostResult, failed: string) {
  return RUNNER_HOST_STEPS.filter((s) => s !== failed).map((s) => [s, res.steps[s].status]);
}

describe("runner-host audit", () => {
  it("a box that can host a runner passes every step, and is killed", async () => {
    const { p, r } = box();
    const res = await audit(r);
    expect(res).toMatchObject({ provider: "box", outcome: "ok", isolation: "microvm", grantedTimeoutSec: RUNNER_HOST_LIFE_SEC });
    expect(res.error).toBeUndefined();
    for (const s of RUNNER_HOST_STEPS) expect(res.steps[s].status, s).toBe("ok");
    expect(res.steps.image.detail).toBe("Debian GNU/Linux 12 (bookworm)");
    expect(res.steps.reach.detail).toBe("https://example.com 200 (curl)");
    expect(typeof res.createSeconds).toBe("number");
    expect(p.created).toHaveLength(1);
    expect(p.killed).toEqual(p.created);
    expect(runnerHostLine(res)).toMatch(/^ok {4}box +microvm +\d+\.\ds {2}image, detached, reach, files, life \(22500 s\)$/);
  });

  it("detached: a provider that ends leftover processes fails it alone", async () => {
    const { p, r } = box({ killLeftovers: true });
    const res = await audit(r);
    expect(res.outcome).toBe("fail");
    expect(res.steps.detached).toEqual({ status: "fail", error: expect.stringMatching(/process \d+ was gone at the next exec: this provider ends what a command leaves running/) });
    expect(others(res, "detached")).toEqual(others(res, "detached").map(([s]) => [s, "ok"]));
    expect(res.error).toMatch(/^detached: process \d+ was gone/);
    expect(runnerHostLine(res)).toMatch(/^FAIL {2}box .* detached: process \d+ was gone/);
    expect(p.killed).toEqual(p.created);
  });

  it("reach: a provider that refuses outbound requests fails it alone, in curl's words", async () => {
    const { p, r } = box({ offline: true });
    const res = await audit(r);
    expect(res.steps.reach).toEqual({ status: "fail", error: expect.stringContaining("https://example.com: curl got no answer: curl: (7) Failed to connect") });
    expect(others(res, "reach")).toEqual(others(res, "reach").map(([s]) => [s, "ok"]));
    expect(res.error).toMatch(/^reach: /);
    expect(p.killed).toEqual(p.created);
  });

  it("reach: every --reach URL is fetched", async () => {
    const { r } = box();
    const res = await audit(r, { reach: ["https://hub.example/healthz", "https://registry.npmjs.org/"] });
    expect(res.steps.reach.detail).toBe("https://hub.example/healthz 200 (curl), https://registry.npmjs.org/ 200 (curl)");
  });

  it("image: a box running another distribution than the image's fails it alone", async () => {
    const { r } = box({ osRelease: 'PRETTY_NAME="Ubuntu 24.04 LTS"\nID=ubuntu\nID_LIKE=debian\n' });
    const res = await audit(r, { image: "alpine:3.20" });
    expect(res.steps.image).toEqual({ status: "fail", error: "asked for alpine:3.20, the sandbox runs Ubuntu 24.04 LTS (ID ubuntu, not alpine)" });
    expect(others(res, "image")).toEqual(others(res, "image").map(([s]) => [s, "ok"]));
    // A distribution's derivative matches through ID_LIKE.
    expect((await audit(r, { image: "debian:stable-slim" })).steps.image.status).toBe("ok");
    // An image that isn't a distribution's own is only reported.
    expect((await audit(r, { image: "ghcr.io/acme/runner:1" })).steps.image).toEqual({
      status: "ok",
      detail: "Ubuntu 24.04 LTS (ghcr.io/acme/runner:1 is not a distribution's own image, so not compared)",
    });
  });

  it("files: a file the exec's user can't read fails it alone", async () => {
    const { r } = box({ hideFiles: true });
    const res = await audit(r);
    expect(res.steps.files).toEqual({ status: "fail", error: expect.stringMatching(/^the exec's user \(runner\) couldn't read \/tmp\/sbr-runner-host-\w+\/new\/runner-secret: exit 1: cat: .*Permission denied/) });
    expect(others(res, "files")).toEqual(others(res, "files").map(([s]) => [s, "ok"]));
  });

  it("files: the 40 bytes go under a folder that doesn't exist yet", async () => {
    const { p, r } = box();
    const res = await audit(r);
    expect(res.steps.files.status).toBe("ok");
    const [[key, data]] = [...p.files.entries()];
    expect(key).toMatch(/^box-1:\/tmp\/sbr-runner-host-\w+\/new\/runner-secret$/);
    expect(data.byteLength).toBe(40);
  });

  it("life: a provider whose maximum is under a job's lifetime fails it alone, and the rest still run", async () => {
    const { p, r } = box({}, { maxTimeoutSec: 3600 });
    const res = await audit(r);
    expect(res.steps.life).toEqual({ status: "fail", error: "granted 3600 s of the 22500 s a job needs (the provider's maximum is 3600 s)" });
    expect(res.grantedTimeoutSec).toBe(3600);
    expect(others(res, "life")).toEqual(others(res, "life").map(([s]) => [s, "ok"]));
    expect(p.created).toHaveLength(1);
  });

  it("life: a free tier's lifetime cap is asked for once, after the long create is refused", async () => {
    const { r } = box({}, { tier: { kind: "monthly-hours", hours: 100 }, maxLifetimeSec: 1800 });
    const res = await audit(r);
    expect(res.grantedTimeoutSec).toBe(1800);
    expect(res.steps.life.error).toBe("granted 1800 s of the 22500 s a job needs (the provider's maximum is 1800 s)");
    expect(res.steps.detached.status).toBe("ok");
  });

  it("a step that throws is that step's failure; the box is still killed", async () => {
    const { p, r } = box({ throwOn: /sbr-reach/ });
    const res = await audit(r);
    expect(res.steps.reach).toEqual({ status: "fail", error: "connection reset while the command ran" });
    expect(res.steps.files.status).toBe("ok");
    expect(p.killed).toEqual(p.created);
  });

  it("every step throwing still kills the box", async () => {
    const { p, r } = box({ throwOn: /./ });
    const res = await audit(r);
    for (const s of ["image", "detached", "reach", "files"] as const) expect(res.steps[s].status, s).toBe("fail");
    expect(p.created).toHaveLength(1);
    expect(p.killed).toEqual(p.created);
  });

  it("a create that fails is the image step's failure; nothing else runs", async () => {
    const { p, r } = box({}, { createErrors: [Object.assign(new Error("image pull failed"), { status: 400 })] });
    const res = await audit(r);
    expect(res.outcome).toBe("fail");
    expect(res.steps.image.status).toBe("fail");
    expect(res.steps.image.error).toMatch(/^create: .*image pull failed/);
    for (const s of ["detached", "reach", "files", "life"] as const) expect(res.steps[s].status, s).toBe("not run");
    expect(p.created).toEqual([]);
  });

  it("a provider without customImage is skipped, and no sandbox is created", async () => {
    const p = fakeProvider({ id: "plain", tier: { kind: "unlimited" }, shell: {} });
    const { router: r } = router([p], {}, realClock);
    const res = await auditRunnerHost(r, "plain", { holdSec: 0 });
    expect(res).toEqual({
      provider: "plain",
      outcome: "skip",
      steps: { image: { status: "skip" }, detached: { status: "skip" }, reach: { status: "skip" }, files: { status: "skip" }, life: { status: "skip" } },
      error: "cannot run a custom image (no customImage capability)",
    });
    expect(p.created).toEqual([]);
    expect(runnerHostLine(res)).toMatch(/^skip {2}plain +unknown +- {2}cannot run a custom image/);
  });

  it("holds with no exec open for --hold seconds before the last look", async () => {
    const { r } = box();
    const t = Date.now();
    const res = await audit(r, { holdSec: 1 });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1000);
    expect(res.steps.detached.detail).toMatch(/^process \d+ lived 1 s with no exec open$/);
  });
});

describe("image names", () => {
  it.each([
    ["debian:stable-slim", "debian", "debian"],
    ["docker.io/library/debian:12@sha256:abc", "debian", "debian"],
    ["alpine", "alpine", "alpine"],
    ["localhost:5000/ubuntu:24.04", "ubuntu", "ubuntu"],
    ["amazonlinux:2023", "amazonlinux", "amzn"],
    ["ghcr.io/acme/runner:1", "acme/runner", undefined],
    ["python:3.12-slim", "python", undefined],
  ])("%s", (image, name, os) => {
    expect(imageName(image)).toBe(name);
    expect(expectedOs(image)).toBe(os);
  });
});

describe("docs/runner-hosts.md", () => {
  it("has a row for every built-in provider, in the table its capability puts it in", () => {
    const text = readFileSync(new URL("../docs/runner-hosts.md", import.meta.url), "utf8");
    const [image, plain] = text.split("### Providers that can't (no `customImage`)");
    for (const p of builtinProviders()) {
      const table = p.info.capabilities.includes("customImage") ? image! : plain!;
      expect(table, p.info.id).toContain(`| \`${p.info.id}\` (`);
    }
  });
});
