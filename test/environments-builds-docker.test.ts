// Prepared builds on real Docker: `docker commit` of the set-up container, boxes started from the
// image, the secret-baking check, and the sweep deleting a retired image. Skipped without Docker.

import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { dockerProvider, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, type EnvironmentSpec, type ProviderAdapter } from "../src/index.js";

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

const IMAGE = "alpine:3.20";
const made = new Set<string>();
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const imageExists = (ref: string) => {
  try {
    docker("image", "inspect", ref);
    return true;
  } catch {
    return false;
  }
};

afterAll(() => {
  for (const ref of made) {
    try {
      docker("rmi", "-f", ref);
    } catch {
      /* already gone */
    }
  }
});

function routerFor(envs: EnvironmentSpec[], config: Record<string, unknown> = {}) {
  const store = new MemoryEnvironmentStore(envs);
  const r = new SandboxRouter({ providers: [dockerProvider], ledger: new MemoryLedger(), env: {}, environments: store, bringUp: { pollMs: 100 }, config: { defaults: { timeoutSec: 300 }, ...config } });
  return { r, store };
}

// A name per run, so parallel runs on one Docker don't share images.
const tag = Math.random().toString(36).slice(2, 8);

describe.skipIf(!dockerUp)("preparation on Docker (real containers)", () => {
  it("commits the set-up container; later boxes start from the image with setup done and no variable baked in", async () => {
    const env: EnvironmentSpec = {
      name: `dk-${tag}`,
      image: IMAGE,
      env: { GREETING: "hello-from-env" },
      files: { "app/config.txt": { content: "v1\n" } },
      setup: {
        script: 'echo run >> /root/setup-runs.txt; mkdir -p /opt/tool && echo "$GREETING" | wc -c > /opt/tool/len',
        ready: { command: "test -f /opt/tool/len", intervalSec: 0.2 },
      },
    };
    const { r } = routerFor([env]);
    const report = await r.environments.prepare(env.name, { wait: true });
    const build = report.builds[0]!;
    expect(build).toMatchObject({ provider: "docker", status: "ready", usable: true });
    made.add(build.ref!);
    // Named with the ledger's id: another ledger's router on this daemon never touches it.
    expect(build.ref).toBe(`sbr-${env.name}-${build.hash}-${(await r.ledger.read()).id}:prepared`);
    expect(build.bytes).toBeGreaterThan(0);
    // The image carries the label the orphan sweep lists by, and none of the request's variables.
    expect(docker("image", "inspect", "-f", '{{index .Config.Labels "sandboxrouting.prepared"}}', build.ref!)).toBe("1");
    expect(docker("image", "inspect", "-f", "{{json .Config.Env}}", build.ref!)).not.toContain("GREETING");
    expect(await (dockerProvider as ProviderAdapter).listPrepared!("sbr-", { env: {}, options: {} })).toContainEqual({ ref: build.ref, name: build.artifact });

    const sbx = await r.create({ environment: env.name });
    try {
      expect((await r.ledger.read()).sandboxes[sbx.id]!.environment!.start).toBe("prepared");
      expect((await sbx.commands.run("cat /root/setup-runs.txt")).stdout).toBe("run\n");
      expect((await sbx.commands.run("cat /opt/tool/len")).stdout.trim()).toBe("15");
      expect((await sbx.commands.run("cat /root/app/config.txt")).stdout).toBe("v1\n");
      // The box from the image gets its own variables at create, as any box.
      expect((await sbx.commands.run('echo "$GREETING"')).stdout.trim()).toBe("hello-from-env");
    } finally {
      await sbx.kill();
    }

    // Superseded: retired after the grace period, and the sweep removes the image.
    const { r: r2, store: s2 } = routerFor([env], { environments: { retireAfterSec: 0 } });
    await r2.ledger.update((d) => void Object.assign(d.environmentBuilds, { [build.key]: (() => {
      const copy = { ...build } as Record<string, unknown>;
      for (const k of ["status", "usable", "why", "current"]) delete copy[k];
      return copy;
    })() }));
    s2.put({ ...env, setup: { ...env.setup, script: "true" } });
    await r2.sweep({ remote: true });
    expect(imageExists(build.ref!)).toBe(false);
    expect((await r2.ledger.read()).environmentBuilds).toEqual({});
  }, 180_000);

  it("with a network policy: the image keeps none of the build box's proxy variables or network; a box from it gets its own", async () => {
    const env: EnvironmentSpec = { name: `net-${tag}`, image: IMAGE, network: { mode: "none" }, setup: { script: "echo ok > /root/done" } };
    const { r } = routerFor([env]);
    const build = (await r.environments.prepare(env.name, { wait: true })).builds[0]!;
    if (build.ref) made.add(build.ref);
    expect(build).toMatchObject({ status: "ready", usable: true });
    expect(docker("image", "inspect", "-f", "{{json .Config.Env}}", build.ref!)).not.toContain("sbr-egress");
    expect(docker("image", "inspect", "-f", '{{index .Config.Labels "sandboxrouting.net"}}', build.ref!)).toBe("");

    const sbx = await r.create({ environment: env.name });
    try {
      expect((await r.ledger.read()).sandboxes[sbx.id]!.environment).toMatchObject({ start: "prepared", network: { mode: "none", enforcement: "router" } });
      expect((await sbx.commands.run("cat /root/done")).stdout).toBe("ok\n");
      // Its own internal network, as any box with a policy.
      expect(docker("inspect", "-f", "{{.HostConfig.NetworkMode}}", sbx.providerSandboxId)).toMatch(/^sbr-net-/);
      expect(docker("inspect", "-f", '{{index .Config.Labels "sandboxrouting.net"}}', sbx.providerSandboxId)).toMatch(/^sbr-net-/);
    } finally {
      await sbx.kill();
    }
  }, 180_000);

  it("a setup script that writes the marker to a file fails the build, and leaves no image", async () => {
    const env: EnvironmentSpec = { name: `leak-${tag}`, image: IMAGE, env: { API_TOKEN: "tok-123456" }, setup: { script: "printenv > /etc/build-env" } };
    const { r } = routerFor([env]);
    const build = (await r.environments.prepare(env.name, { wait: true })).builds[0]!;
    if (build.ref) made.add(build.ref);
    expect(build).toMatchObject({ status: "failed", usable: false, uncacheable: expect.stringContaining("secret") });
    expect(build.lastError).toContain("/etc/build-env");
    expect(imageExists(`sbr-${env.name}-${build.hash}:prepared`)).toBe(false);
    // The boxes it made are over.
    for (const rec of Object.values((await r.ledger.read()).sandboxes)) expect(rec.state).not.toBe("running");
  }, 180_000);
});
