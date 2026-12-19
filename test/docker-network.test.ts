// Network policies on real Docker (docs/environments-plan.md 6.5): `none` puts the box on an
// internal network with nothing else on it; `limited` adds the egress proxy, which allows exactly
// the policy's destinations; setNetwork narrows a running box; `sbr environment check` probes it.
// Every destination is a server in this process, reached through names the proxy maps to this
// machine: nothing here touches the internet. Skipped when Docker isn't running.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MemoryLedger, SandboxRouter, compileNetwork, dockerProvider } from "../src/index.js";
import type { Sandbox } from "../src/index.js";

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  execFileSync("docker", ["image", "inspect", "node:22-alpine"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

const IMAGE = "alpine:3.20";
/** The default bridge's gateway: this machine, as containers on the bridge reach it. */
const gateway = () => execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]).toString().trim();

function serve(name: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => res.end(`hello from ${name}\n`));
  return new Promise((r) => server.listen(0, "0.0.0.0", () => r({ server, port: (server.address() as AddressInfo).port })));
}

const containers = (filter: string) => execFileSync("docker", ["ps", "-aq", "--filter", filter]).toString().trim();

describe.skipIf(!dockerUp)("docker: network policies (real containers)", () => {
  let allowed: { server: Server; port: number };
  let other: { server: Server; port: number };
  let router: SandboxRouter;
  let gw = "";

  beforeAll(async () => {
    allowed = await serve("allowed");
    other = await serve("other");
    gw = gateway();
    router = new SandboxRouter({
      providers: [dockerProvider],
      config: {
        defaults: { timeoutSec: 240 },
        providers: { docker: { options: { egressProxyHosts: { "allowed.test": "host-gateway", "other.test": "host-gateway" } } } },
      },
      ledger: new MemoryLedger(),
      env: {},
    });
  });
  afterAll(async () => {
    await new Promise((r) => allowed?.server.close(r));
    await new Promise((r) => other?.server.close(r));
  });

  const fetchIn = (sbx: Sandbox, url: string, direct = false) =>
    sbx.commands.run(`${direct ? "env -u http_proxy -u HTTP_PROXY " : ""}wget -qO- -T 5 ${url} 2>&1; echo "exit=$?"`, { timeoutSec: 60 });

  it("limited: reaches exactly the allowed destinations, through the proxy only", async () => {
    const sbx = await router.create({ image: IMAGE, network: { mode: "limited", allow: [`allowed.test:${allowed.port}`] } });
    const net = execFileSync("docker", ["inspect", "-f", '{{index .Config.Labels "sandboxrouting.net"}}', sbx.providerSandboxId]).toString().trim();
    try {
      expect(net).toMatch(/^sbr-net-/);
      const env = await sbx.commands.run("env | grep -i _proxy | sort");
      expect(env.stdout).toContain("HTTP_PROXY=http://sbr-egress:3128");

      // Allowed: the name on its port.
      const ok = await fetchIn(sbx, `http://allowed.test:${allowed.port}/`);
      expect(ok.stdout).toContain("hello from allowed");
      // The same name on another port, another name, the same machine by address: refused by the proxy.
      for (const url of [`http://allowed.test:${other.port}/`, `http://other.test:${other.port}/`, `http://${gw}:${allowed.port}/`, "http://169.254.169.254/latest/meta-data/"]) {
        const r = await fetchIn(sbx, url);
        expect(r.stdout, url).not.toContain("hello from");
        expect(r.stdout, url).toMatch(/403|Forbidden|exit=1/);
      }
      // Around the proxy: no route at all.
      const direct = await fetchIn(sbx, `http://${gw}:${allowed.port}/`, true);
      expect(direct.stdout).not.toContain("hello from");
      // Root can't undo it: the box has no NET_ADMIN, and the block isn't in the box anyway.
      const flush = await sbx.commands.run("ip route add default via 10.0.0.1 2>&1; echo exit=$?");
      expect(flush.stdout).toMatch(/exit=[12]/);
    } finally {
      await sbx.kill();
    }
    // Box, proxy and network all gone.
    expect(containers(`name=${net.replace(/^sbr-net-/, "sbr-egress-")}`)).toBe("");
    expect(execFileSync("docker", ["network", "ls", "-q", "--filter", `name=${net}`]).toString().trim()).toBe("");
  }, 180_000);

  it("none: nothing else on the box's network, no proxy", async () => {
    const sbx = await router.create({ image: IMAGE, network: { mode: "none" } });
    const net = execFileSync("docker", ["inspect", "-f", '{{index .Config.Labels "sandboxrouting.net"}}', sbx.providerSandboxId]).toString().trim();
    try {
      const members = execFileSync("docker", ["network", "inspect", net, "-f", "{{range .Containers}}{{.Name}} {{end}}"]).toString().trim().split(/\s+/);
      expect(members).toHaveLength(1);
      expect(containers(`name=${net.replace(/^sbr-net-/, "sbr-egress-")}`)).toBe("");
      for (const url of [`http://allowed.test:${allowed.port}/`, `http://${gw}:${allowed.port}/`]) {
        const r = await fetchIn(sbx, url);
        expect(r.stdout, url).not.toContain("hello from");
        const d = await fetchIn(sbx, url, true);
        expect(d.stdout, url).not.toContain("hello from");
      }
    } finally {
      await sbx.kill();
    }
  }, 180_000);

  it("open with a deny list: everything but the denied destinations", async () => {
    const sbx = await router.create({ image: IMAGE, network: { mode: "open", deny: [`other.test`, `other.test:${other.port}`] } });
    try {
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).toContain("hello from allowed");
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).not.toContain("hello from");
      expect((await fetchIn(sbx, "http://169.254.169.254/")).stdout).not.toContain("hello from");
    } finally {
      await sbx.kill();
    }
  }, 180_000);

  it("setNetwork narrows a running box, widens a cut-off one, and cuts it off again", async () => {
    const sbx = await router.create({ image: IMAGE, network: { mode: "open", deny: ["blocked.invalid"] } });
    const id = sbx.providerSandboxId;
    const ctx = { env: {}, options: {} } as Parameters<NonNullable<typeof dockerProvider.setNetwork>>[2];
    try {
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).toContain("hello from other");
      await dockerProvider.setNetwork!(id, compileNetwork({ mode: "limited", allow: [`allowed.test:${allowed.port}`] }), ctx);
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).not.toContain("hello from");
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).toContain("hello from allowed");
      await dockerProvider.setNetwork!(id, compileNetwork({ mode: "none" }), ctx);
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).not.toContain("hello from");
      // Back from none: the proxy is started again (this process made the box).
      await dockerProvider.setNetwork!(id, compileNetwork({ mode: "limited", allow: [`other.test:${other.port}`] }), ctx);
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).toContain("hello from other");
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).not.toContain("hello from");
    } finally {
      await sbx.kill();
    }
  }, 240_000);

  it("setNetwork cuts a connection opened under the wider policy that the new one refuses", async () => {
    // Streams forever, until the client goes: a download (or a daemon's tunnel) setup left running.
    const stream = createServer((_req, res) => {
      res.writeHead(200);
      const t = setInterval(() => res.write("tick\n"), 100);
      res.on("close", () => clearInterval(t));
    });
    const streamPort = await new Promise<number>((r) => stream.listen(0, "0.0.0.0", () => r((stream.address() as AddressInfo).port)));
    const sbx = await router.create({ image: IMAGE, network: { mode: "open", deny: ["blocked.invalid"] } });
    const ctx = { env: {}, options: {} } as Parameters<NonNullable<typeof dockerProvider.setNetwork>>[2];
    try {
      const started = await sbx.commands.run(`(wget -qO /tmp/stream -T 30 http://other.test:${streamPort}/ >/dev/null 2>&1 &) ; sleep 1; pgrep wget >/dev/null && echo running`);
      expect(started.stdout).toContain("running");
      // Narrowed to a policy that allows something else: the stream's connection is cut at once.
      await dockerProvider.setNetwork!(sbx.providerSandboxId, compileNetwork({ mode: "limited", allow: [`allowed.test:${allowed.port}`] }), ctx);
      const after = await sbx.commands.run("sleep 1; pgrep wget >/dev/null && echo running || echo gone");
      expect(after.stdout.trim()).toBe("gone");
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).toContain("hello from allowed");
    } finally {
      await sbx.kill();
      await new Promise((r) => stream.close(r));
    }
  }, 240_000);

  it("an environment's setup network is replaced by the runtime one after setup", async () => {
    const sbx = await router.create({
      image: IMAGE,
      environment: {
        name: "netsetup",
        network: { mode: "limited", allow: [`allowed.test:${allowed.port}`] },
        setup: {
          network: { mode: "limited", allow: [`allowed.test:${allowed.port}`, `other.test:${other.port}`] },
          script: `wget -qO /tmp/setup.txt -T 5 http://other.test:${other.port}/`,
        },
      },
    });
    try {
      expect((await sbx.commands.run("cat /tmp/setup.txt")).stdout).toContain("hello from other");
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).not.toContain("hello from");
      expect((await fetchIn(sbx, `http://allowed.test:${allowed.port}/`)).stdout).toContain("hello from allowed");
      expect(sbx.environment?.network).toMatchObject({ mode: "limited", enforcement: "router" });
    } finally {
      await sbx.kill();
    }
  }, 240_000);

  it("an open environment with a limited setup network: setup runs limited, the box is open after", async () => {
    const sbx = await router.create({
      image: IMAGE,
      environment: {
        name: "opensetup",
        setup: {
          network: { mode: "limited", allow: [`allowed.test:${allowed.port}`] },
          script: `(wget -qO- -T 5 http://other.test:${other.port}/ && echo reached || echo blocked) > /tmp/setup-other.txt; wget -qO /tmp/setup-allowed.txt -T 5 http://allowed.test:${allowed.port}/`,
        },
      },
    });
    try {
      expect((await sbx.commands.run("cat /tmp/setup-allowed.txt")).stdout).toContain("hello from allowed");
      expect((await sbx.commands.run("tail -n1 /tmp/setup-other.txt")).stdout.trim()).toBe("blocked");
      expect((await fetchIn(sbx, `http://other.test:${other.port}/`)).stdout).toContain("hello from other");
    } finally {
      await sbx.kill();
    }
  }, 240_000);

  it("sbr environment check: every probe on a limited environment passes", async () => {
    const report = await router.environments.check(
      { name: "checked", network: { mode: "limited", allow: [`allowed.test:${allowed.port}`] }, env: { MODE: "test" } },
      { providers: ["docker"], blocked: { host: "other.test", ip: gw, ports: [other.port] }, spec: { image: "python:3.12-slim" }, probeTimeoutSec: 3 },
    );
    const docker = report.providers[0]!;
    expect(docker.status, docker.reason).toBe("checked");
    expect(docker.network).toMatchObject({ mode: "limited", enforcement: "router", policy: { mode: "limited" } });
    const failed = docker.rows.filter((r) => r.result === "fail");
    expect(failed, JSON.stringify(failed)).toEqual([]);
    const byCheck = (c: string) => docker.rows.filter((r) => r.check === c);
    expect(byCheck("allow").map((r) => r.result)).toEqual(["pass"]);
    // other.test and the gateway address on its port, each directly and through the proxy.
    expect(byCheck("blocked").map((r) => r.result)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(byCheck("variables").every((r) => r.result === "pass")).toBe(true);
    expect(report.failed).toBe(0);
  }, 240_000);

  it("sbr environment check: the setup-network row probes through the proxy too, and fails when the narrowing didn't happen", async () => {
    const env = {
      name: "checked-setup",
      network: { mode: "limited" as const, allow: [`allowed.test:${allowed.port}`] },
      setup: { network: { mode: "limited" as const, allow: [`allowed.test:${allowed.port}`, `other.test:${other.port}`] }, script: "true" },
    };
    const opts = { providers: ["docker"], blocked: { host: "203.0.113.9", ip: "203.0.113.9", ports: [9] }, spec: { image: "python:3.12-slim" }, probeTimeoutSec: 3 };
    const setupRows = (r: Awaited<ReturnType<SandboxRouter["environments"]["check"]>>) => r.providers[0]!.rows.filter((x) => x.check === "setup");
    const good = await router.environments.check(env, opts);
    expect(setupRows(good).map((r) => [r.target, r.result])).toEqual([
      [`other.test:${other.port} (direct)`, "pass"],
      [`other.test:${other.port} (via the box's proxy)`, "pass"],
    ]);
    // A provider whose narrowing after setup quietly did nothing: the proxy still lets the setup-only host through.
    const lying = { ...dockerProvider, setNetwork: async () => undefined };
    const r2 = new SandboxRouter({
      providers: [lying],
      config: { defaults: { timeoutSec: 240 }, providers: { docker: { options: { egressProxyHosts: { "allowed.test": "host-gateway", "other.test": "host-gateway" } } } } },
      ledger: new MemoryLedger(),
      env: {},
    });
    const bad = await r2.environments.check(env, opts);
    expect(setupRows(bad).map((r) => r.result)).toEqual(["pass", "fail"]);
  }, 300_000);
});
