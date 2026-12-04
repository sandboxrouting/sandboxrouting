// The canary for sealed brokered secrets, on real Docker: the key never enters the container,
// requests through the gateway reach the service with it, responses come back with it scrubbed,
// and the container can reach nothing else: not the internet, not this machine's services.
// Skipped when Docker isn't running.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Broker, LocalBrokerClient, MemoryLedger, SandboxRouter, dockerProvider } from "../src/index.js";

let dockerUp = false;
try {
  execFileSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  dockerUp = true;
} catch {
  /* skip */
}

const IMAGE = "alpine:3.20";
const KEY = "sk-proj-CANARY-0123456789abcdef";

describe.skipIf(!dockerUp)("docker: sealed brokered secrets (real containers)", () => {
  let upstream: Server;
  let upstreamPort = 0;
  const seen: IncomingHttpHeaders[] = [];
  let broker: Broker;

  beforeAll(async () => {
    // Listens on every interface, like a service on this machine the box must not reach.
    upstream = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null, path: req.url, echo: `your key is ${KEY}` }));
    });
    await new Promise<void>((r) => upstream.listen(0, "0.0.0.0", r));
    upstreamPort = (upstream.address() as AddressInfo).port;
    broker = new Broker({ adminToken: "canary-admin-token-0123", upstream: () => `http://127.0.0.1:${upstreamPort}` });
    // The relay reaches the broker through the default bridge: it listens beyond loopback.
    await broker.listen(0, "0.0.0.0");
  });
  afterAll(async () => {
    await broker?.close();
    await new Promise((r) => upstream?.close(r));
  });

  it("keeps the key out of the box, carries it to the service, and blocks every other way out", async () => {
    const router = new SandboxRouter({
      providers: [dockerProvider],
      config: { defaults: { timeoutSec: 180 } },
      ledger: new MemoryLedger(),
      env: {},
      broker: new LocalBrokerClient(broker),
    });
    const sbx = await router.create({
      image: IMAGE,
      secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } },
      minSecretProtection: "sealed",
    });
    const net = execFileSync("docker", ["inspect", "-f", '{{index .Config.Labels "sandboxrouting.net"}}', sbx.providerSandboxId]).toString().trim();
    try {
      expect((await sbx.info())!.metadata["sandboxrouting.secretProtection"]).toBe("sealed");

      // Nowhere in the box: not its env, not any process's environment.
      const env = await sbx.commands.run("env; cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n'");
      expect(env.stdout).not.toContain(KEY);
      expect(env.stdout).toMatch(/OPENAI_API_KEY=sbr_ph_/);
      expect(env.stdout).toMatch(/OPENAI_BASE_URL=http:\/\/sbr-broker:\d+\/g\/sbr_gt_[\w-]+\/OPENAI_API_KEY\/v1/);

      // What an SDK does: base URL + path, the placeholder as its bearer token.
      const call = await sbx.commands.run('wget -qO- -T 10 --header "Authorization: Bearer $OPENAI_API_KEY" "$OPENAI_BASE_URL/models"');
      expect(call.exitCode).toBe(0);
      const body = JSON.parse(call.stdout) as { auth: string; path: string; echo: string };
      expect(body.path).toBe("/v1/models");
      expect(body.auth).toMatch(/^Bearer sbr_ph_/);
      expect(call.stdout).not.toContain(KEY);
      expect(body.echo).toMatch(/your key is sbr_ph_/);
      expect(seen.at(-1)!.authorization).toBe(`Bearer ${KEY}`);

      // An unbound name: the broker refuses it.
      const other = await sbx.commands.run('wget -S -O- -T 10 "${OPENAI_BASE_URL%/OPENAI_API_KEY/v1}/GITHUB_TOKEN/user" 2>&1');
      expect(other.stdout).toMatch(/404/);

      // Every other way out is closed: the internet, by name and by address, and this machine.
      const bridge = execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]).toString().trim();
      for (const target of ["http://1.1.1.1/", "http://example.com/", `http://${bridge}:${upstreamPort}/`]) {
        const out = await sbx.commands.run(`wget -qO- -T 5 ${target}`);
        expect(out.exitCode, target).not.toBe(0);
      }
    } finally {
      await sbx.kill();
    }
    // The grant, the relay and the network go with the box.
    expect(broker.size).toBe(0);
    expect(execFileSync("docker", ["ps", "-a", "-q", "--filter", `name=${net.replace("sbr-net-", "sbr-relay-")}`]).toString().trim()).toBe("");
    expect(execFileSync("docker", ["network", "ls", "-q", "--filter", `name=${net}`]).toString().trim()).toBe("");
  }, 180_000);

  it("without sealed, a Docker box keeps its network and the secret is brokered", async () => {
    const router = new SandboxRouter({ providers: [dockerProvider], config: { defaults: { timeoutSec: 120 } }, ledger: new MemoryLedger(), env: {}, broker: new LocalBrokerClient(broker) });
    const sbx = await router.create({ image: IMAGE, secrets: { OPENAI_API_KEY: { value: KEY, preset: "openai" } } });
    try {
      expect((await sbx.info())!.metadata["sandboxrouting.secretProtection"]).toBe("brokered");
      expect(execFileSync("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}}", sbx.providerSandboxId]).toString().trim()).toBe("bridge");
      expect((await sbx.commands.run("env")).stdout).not.toContain(KEY);
      // The same request the sealed box can't make: this box reaches the host's service.
      const bridge = execFileSync("docker", ["network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}"]).toString().trim();
      expect((await sbx.commands.run(`wget -qO- -T 5 http://${bridge}:${upstreamPort}/`)).exitCode).toBe(0);
    } finally {
      await sbx.kill();
    }
  }, 120_000);
});
