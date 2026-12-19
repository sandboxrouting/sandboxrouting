// A scheduled check on real Docker: config environments.checks.schedule names an environment with
// network "none"; runScheduledChecks makes a box on the docker provider, probes it (nothing gets
// out), records the result, kills the box, and routing shows the check's date. Nothing here touches
// the internet: the canary is a documentation address on an internal network. Skipped when Docker
// isn't running or the image isn't there.

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { MemoryLedger, SandboxRouter, dockerProvider } from "../src/index.js";

const IMAGE = "python:3.12-slim";
let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

describe.skipIf(!dockerUp)("docker: a scheduled check (real containers)", () => {
  it("runs the due check, passes, records it, kills its box; not due again until everyHours", async () => {
    const router = new SandboxRouter({
      providers: [dockerProvider],
      config: {
        defaults: { timeoutSec: 240 },
        environments: {
          definitions: { offline: { image: IMAGE, network: { mode: "none" }, env: { MODE: "check" } } },
          checks: { schedule: [{ environment: "offline", providers: ["docker"], everyHours: 24 }] },
        },
      },
      ledger: new MemoryLedger(),
      env: {},
    });
    const r = await router.environments.runScheduledChecks({ budgetMs: 60_000, check: { blocked: { host: "203.0.113.9", ip: "203.0.113.9", ports: [9] }, probeTimeoutSec: 3 } });
    expect(r.errors).toEqual([]);
    expect(r.ran).toHaveLength(1);
    expect(r.ran[0], JSON.stringify(r.ran[0])).toMatchObject({ environment: "offline", provider: "docker", status: "checked", failed: 0 });
    expect([r.passed, r.failed, r.deferred]).toEqual([1, 0, 0]);

    const recorded = await router.environments.checks({ provider: "docker" });
    expect(recorded.map((x) => [x.facet, x.result]).sort()).toEqual([
      ["network", "pass"],
      ["start", "pass"],
    ]);
    const net = recorded.find((x) => x.facet === "network")!;
    // Docker enforces it outside the box (its sealed network), which the plan calls "router".
    expect(net).toMatchObject({ environment: "offline", mode: "none", enforcement: "router" });

    // The box is gone: its record ended and no container carries its id.
    const sandbox = net.sandbox!;
    expect((await router.get(sandbox))?.state).not.toBe("running");
    expect(execFileSync("docker", ["ps", "-aq", "--filter", `label=sandboxrouting.id=${sandbox}`]).toString().trim()).toBe("");

    const plan = await router.environments.plan("offline");
    expect(plan.providers.find((p) => p.provider === "docker")!.lastCheck).toMatchObject({ environment: "offline", network: "pass" });
    expect(plan.route.ordered.map((e) => e.provider)).toEqual(["docker"]);
    expect((await router.environments.runScheduledChecks()).ran).toEqual([]);
  }, 240_000);
});
