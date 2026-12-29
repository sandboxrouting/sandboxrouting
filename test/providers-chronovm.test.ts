// The ChronoVM adapter, driven against a local server that speaks its edge API: create a VM, run
// commands, move files, sleep and wake it, checkpoint it, and let the sweep reap a VM that
// outlives its deadline (ChronoVM has no TTL). None of it has been run against the live service.
import { describe, expect, it } from "vitest";
import { fakeRun, lifecycle, mock, routerFor, type Req } from "./restmock.js";
import { NoProviderAvailableError, type ProviderAdapter, type SandboxRouter as Router } from "../src/index.js";
import { chronovmProvider } from "../src/providers/chronovm.js";
import { ratePerSecond } from "../src/core/metering.js";

/** A create the provider refuses fails the plan with the given kind, and leaves that mark. */
async function refused(router: Router, provider: string, kind: string, spec = {}) {
  const err = await router.create({ timeoutSec: 60, ...spec }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(NoProviderAvailableError);
  expect((err as NoProviderAvailableError).attempts[0]).toMatchObject({ provider, outcome: "failed", kind });
  expect((await router.ledger.read()).marks.some((m) => m.provider === provider && m.kind === kind)).toBe(true);
}

/** Deleting a VM the provider no longer has is not an error. */
async function killsGone(adapter: ProviderAdapter, env: (url: string) => Record<string, string>, id: string) {
  const { url, seen } = await mock((r) => (r.method === "POST" ? { status: 404, json: { error: "not found" } } : undefined));
  await expect(adapter.kill(id, { env: env(url), options: {} })).resolves.toBeUndefined();
  expect(seen.length).toBeGreaterThan(0);
}

const perHour = (p: ProviderAdapter, cpu: number, mem: number) => ratePerSecond(p.info.pricing, cpu, mem) * 3600;

describe("terms", () => {
  it("prices a 4 vCPU / 8 GiB box at the $0.015/h its page says, asleep at $0", () => {
    expect(perHour(chronovmProvider, 4, 8192)).toBeCloseTo(0.015, 9);
    expect(chronovmProvider.info.pricing.defaultCpu).toBe(4);
    expect(chronovmProvider.info.pricing.defaultMemoryMiB).toBe(8192);
  });

  it("declares the free tier ChronoVM advertises", () => {
    expect(chronovmProvider.info.freeTier.tier).toEqual({ kind: "one-time-credit", usd: 5 });
    expect(chronovmProvider.info.freeTier.concurrency).toBe(2);
    expect(chronovmProvider.info.freeTier.requiresCard).toBe(false);
    expect(chronovmProvider.info.isolation).toBe("vm");
  });
});

describe("chronovm", () => {
  const env = (url: string) => ({ CHRONOVM_API_KEY: "cv_t", CHRONOVM_BASE_URL: url });

  /** A mock that answers ChronoVM's edge API; `state` tracks the one VM it knows about. */
  const server = async () => {
    const files = new Map<string, Buffer>();
    const state = { id: "vm_1", status: "running", sleeps: 0, wakes: 0, stops: 0, checkpoints: [] as string[] };
    const { url, seen } = await mock((r: Req) => {
      if (r.headers.authorization !== "Bearer cv_t") return { status: 401, json: { error: "unauthorized" } };
      if (r.method === "POST" && r.path === "/edge/v1/sandboxes") {
        expect(r.json()).toEqual({ template: "smp-4vcpu", vcpus: 4, mem_mib: 8192 });
        return { json: { vm_id: state.id, status: "running" } };
      }
      if (r.method === "GET" && r.path === "/edge/v1/sandboxes") {
        return { json: { sandboxes: [{ sandbox_id: state.id, status: state.status }] } };
      }
      const m = /^\/edge\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(r.path);
      if (!m) return undefined;
      const [, id, rest] = m;
      if (id !== state.id) return { status: 404, json: { error: "not found" } };
      if (r.method === "POST" && rest === "/exec") {
        const b = r.json();
        expect(b.timeout_secs).toBeGreaterThan(0);
        // The boot check is a bare `true`; a real command is wrapped so `timeout` can end it.
        if (b.cmd === "true") return { json: { ok: true, daemon: { exit_code: 0, clean_stdout: "" } } };
        // The command is wrapped: `timeout -s KILL N sh -c '<the command>'`.
        expect(b.cmd).toMatch(/^timeout -s KILL \d+ sh -c '/);
        if (state.status === "sleeping") return { status: 409, json: { error: "VM_SLEEPING", message: "VM is asleep" } };
        const out = fakeRun(b.cmd);
        return { json: { ok: true, daemon: { exit_code: out.code, clean_stdout: out.stdout } } };
      }
      if (r.path.endsWith("/files")) {
        const p = r.query.get("path")!;
        if (r.method === "PUT") {
          files.set(p, r.body);
          return { json: { path: p, size: r.body.length } };
        }
        if (r.method === "GET") return files.has(p) ? { raw: files.get(p)! } : { status: 404, json: { error: "no such file" } };
        return { json: { deleted: true } };
      }
      if (r.method === "POST" && rest === "/sleep") {
        state.status = "sleeping";
        state.sleeps++;
        return { json: { ok: true, daemon: { status: "sleeping" } } };
      }
      if (r.method === "POST" && rest === "/wake") {
        state.status = "running";
        state.wakes++;
        return { json: { ok: true, daemon: { status: "running" } } };
      }
      if (r.method === "POST" && rest === "/stop") {
        state.stops++;
        state.status = "stopped";
        return { json: { ok: true, daemon: { status: "stopped" } } };
      }
      if (r.method === "POST" && rest === "/checkpoint") {
        const ckpt = String(r.json().ckpt_id);
        state.checkpoints.push(ckpt);
        return { json: { ok: true, daemon: { ckpt_id: ckpt, merkle_root: "abc" } } };
      }
      return undefined;
    });
    return { url, seen, state, files };
  };

  it("creates a VM, runs commands, moves files, sleeps and wakes it, and stops it", async () => {
    const { url, seen, state } = await server();
    const { router } = routerFor(chronovmProvider, env(url));
    const sbx = await lifecycle(router, { files: true });
    expect(sbx.provider).toBe("chronovm");
    expect(sbx.providerSandboxId).toBe("vm_1");
    expect(seen).toContain("POST /edge/v1/sandboxes");
    expect(seen).toContain("POST /edge/v1/sandboxes/vm_1/exec");
    expect(seen).toContain("PUT /edge/v1/sandboxes/vm_1/files");
    expect(seen).toContain("POST /edge/v1/sandboxes/vm_1/stop");
    expect(state.stops).toBe(1);

    // Create takes no variables: they ride on every command instead (info.envAtCreate === false).
    const ctx = { env: env(url), options: {} };
    await chronovmProvider.pause!("vm_1", ctx);
    expect(state.sleeps).toBe(1);
    await chronovmProvider.resume!("vm_1", ctx);
    expect(state.wakes).toBe(1);
    await chronovmProvider.snapshotForReuse!("vm_1", "sbr-env-abc", ctx);
    expect(state.checkpoints).toEqual(["sbr-env-abc"]);
    const listed = await chronovmProvider.listAlive!(ctx);
    expect(listed).toEqual(["vm_1"]);
  });

  it("sizes a VM from the request, and falls back to the default template", async () => {
    const bodies: unknown[] = [];
    const { url } = await mock((r) => {
      if (r.method === "POST" && r.path === "/edge/v1/sandboxes") {
        bodies.push(r.json());
        return { json: { vm_id: "vm_2" } };
      }
      if (r.path === "/edge/v1/sandboxes/vm_2/exec") return { json: { daemon: { exit_code: 0, clean_stdout: "" } } };
      return undefined;
    });
    const ctx = { env: env(url), options: {} };
    await chronovmProvider.create({ cpu: 2, memoryMiB: 2048, timeoutSec: 120, env: {}, metadata: {}, nativeTemplate: "base" } as never, ctx);
    await chronovmProvider.create({ cpu: 64, memoryMiB: 999_999, timeoutSec: 120, env: {}, metadata: {} } as never, ctx);
    expect(bodies).toEqual([
      { template: "base", vcpus: 2, mem_mib: 2048 },
      // Clamped to ChronoVM's ranges, with the default template.
      { template: "smp-4vcpu", vcpus: 8, mem_mib: 16384 },
    ]);
  });

  it("lists a directory through one find call", async () => {
    const { url } = await mock((r) => {
      if (r.path === "/edge/v1/sandboxes/vm_1/exec") {
        expect(r.json().cmd).toContain("find '/tmp' -mindepth 1 -maxdepth 1");
        return { json: { daemon: { exit_code: 0, clean_stdout: "d\t4096\td\nf\t12\ta.txt\n" } } };
      }
      return undefined;
    });
    const ctx = { env: env(url), options: {} };
    expect(await chronovmProvider.listFiles!("vm_1", "/tmp", ctx)).toEqual([
      { name: "d", path: "/tmp/d", isDir: true, size: 4096 },
      { name: "a.txt", path: "/tmp/a.txt", isDir: false, size: 12 },
    ]);
  });

  it("is deleted by the sweep at the deadline, since ChronoVM has no TTL", async () => {
    const { url, seen } = await mock((r) => {
      if (r.method === "POST" && r.path === "/edge/v1/sandboxes") return { json: { vm_id: "vm_3" } };
      if (r.path === "/edge/v1/sandboxes/vm_3/exec") return { json: { daemon: { exit_code: 0, clean_stdout: "" } } };
      if (r.method === "POST" && r.path === "/edge/v1/sandboxes/vm_3/stop") return { json: { ok: true } };
      return undefined;
    });
    const { router, clock } = routerFor(chronovmProvider, env(url));
    const sbx = await router.create({ timeoutSec: 60 });
    clock.t += 61_000;
    const swept = await router.sweep();
    expect(swept.reaped).toBe(1);
    expect(seen).toContain("POST /edge/v1/sandboxes/vm_3/stop");
    expect(sbx.providerSandboxId).toBe("vm_3");
  });

  it("marks spent credit as quota and a full slot as a rate limit", async () => {
    let status = 402;
    const { url } = await mock(() => ({ status, json: { error: status === 402 ? "insufficient credit" : "concurrent sandbox limit reached" } }));
    await refused(routerFor(chronovmProvider, env(url)).router, "chronovm", "quota");
    status = 429;
    await refused(routerFor(chronovmProvider, env(url)).router, "chronovm", "rate_limit");
  });

  it("treats a VM that is already gone as killed", () => killsGone(chronovmProvider, env, "vm_gone"));
});