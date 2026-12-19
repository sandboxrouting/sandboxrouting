// `sbr environment check` and `checks` against a router elsewhere (docs/environments.md, "Checking
// it", Over a remote router): REST POST /v1/environments/{ref}/check runs the check on the server
// (only with config environments.restWrites: it makes boxes and records results routing reads),
// GET /v1/environments/checks lists what it recorded, `connectRouter().environments.check/checks`
// call them, and the CLI with SBR_ROUTER_URL prints what it prints locally.

import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connectRouter, createServer, defineProvider, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, type EnvironmentCheckReport, type ProviderAdapter, type ProviderEgress } from "../src/index.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const ALLOW: ProviderEgress = { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", enforced: "outside", dnsWithAllowlist: "allowed" };

/** A provider whose boxes answer the check's probes: allowed destinations reach, the rest are blocked unless `leaky`. */
function probeBox(id: string, leaky = false) {
  let n = 0;
  const created: string[] = [];
  const killed: string[] = [];
  const adapter: ProviderAdapter = defineProvider({
    info: { id, name: id, homepage: "https://example.test", env: [], capabilities: [], isolation: "microvm", freeTier: { tier: { kind: "unlimited" } }, pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 }, egress: ALLOW },
    async create() {
      const psid = `${id}-${++n}`;
      created.push(psid);
      return { providerSandboxId: psid };
    },
    async exec(_psid, cmd) {
      if (cmd.includes("os-release")) return { stdout: 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n', stderr: "", exitCode: 0 };
      if (cmd.includes("sbr_probe()")) {
        const lines = [...cmd.matchAll(/printf '%s %s\\n' '([a-z]\d+)'/g)].map(([, key]) => `${key} ${key!.startsWith("a") || leaky ? "reachable" : "blocked ConnectionRefusedError: [Errno 111] refused"}`);
        return { stdout: `${lines.join("\n")}\n`, stderr: "", exitCode: 0 };
      }
      if (cmd.includes("flushed:")) return { stdout: "flushed:\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    async kill(psid) {
      killed.push(psid);
    },
  });
  return { adapter, created, killed };
}

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
});

async function serve(o: { restWrites?: boolean; token?: string } = {}) {
  const p = probeBox("p", true);
  const q = probeBox("q");
  const clock = { t: T0 };
  const router = new SandboxRouter({
    providers: [p.adapter, q.adapter],
    ledger: new MemoryLedger(),
    env: {},
    now: () => clock.t,
    environments: new MemoryEnvironmentStore([{ name: "offline", network: { mode: "none" } }]),
    config: {
      providers: { p: { freeTier: { kind: "unlimited" } }, q: { freeTier: { kind: "unlimited" } } },
      environments: { restWrites: o.restWrites ?? false },
      ...(o.token ? { serverToken: o.token } : {}),
    },
  });
  const server = createServer(router).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((ok) => server.once("listening", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, router, p, q, clock };
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("POST /v1/environments/{ref}/check", () => {
  it("without environments.restWrites: 405 unsupported, and no box is made", async () => {
    const s = await serve();
    const res = await post(`${s.url}/v1/environments/offline/check`, {});
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: expect.stringMatching(/environments\.restWrites is off/), kind: "unsupported" });
    expect([...s.p.created, ...s.q.created]).toEqual([]);
    expect(await s.router.environments.checks()).toEqual([]);
    // The SDK's remote router gets the router's own error class.
    await expect((await connectRouter({ url: s.url, env: {} })).environments.check("offline")).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("with it: 200 the report (the SDK's shape), recorded unless record: false; a bad body or an old version is 400", async () => {
    const s = await serve({ restWrites: true });
    const res = await post(`${s.url}/v1/environments/offline/check`, { providers: ["q"] });
    expect(res.status).toBe(200);
    const report = (await res.json()) as EnvironmentCheckReport;
    expect(report).toMatchObject({ name: "offline", passed: expect.any(Number), failed: 0, providers: [{ provider: "q", status: "checked", network: { mode: "none", enforcement: "provider" } }] });
    expect(Object.keys(report).sort()).toEqual(["failed", "hash", "name", "passed", "providers", "version"]);
    expect(s.q.killed).toEqual(s.q.created);
    expect(s.p.created).toEqual([]);
    expect((await s.router.environments.checks()).map((r) => `${r.provider}/${r.facet}/${r.result}`).sort()).toEqual(["q/network/pass", "q/start/pass"]);

    const unrecorded = await post(`${s.url}/v1/environments/offline/check`, { providers: ["p"], record: false });
    expect(unrecorded.status).toBe(200);
    expect(((await unrecorded.json()) as EnvironmentCheckReport).failed).toBeGreaterThan(0);
    expect((await s.router.environments.checks({ provider: "p" })).length).toBe(0);

    for (const body of [{ providers: "q" }, { record: "no" }, []]) expect((await post(`${s.url}/v1/environments/offline/check`, body)).status).toBe(400);
    const old = await post(`${s.url}/v1/environments/offline@000000000000/check`, {});
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error: string }).error).toMatch(/isn't offline's current version/);
    const unknown = await post(`${s.url}/v1/environments/nope/check`, {});
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(s.p.created.length + s.q.created.length).toBe(2);
  });
});

describe("connectRouter().environments.check and checks", () => {
  it("runs on the server, records there, and lists it back, filtered, with ignored once older than maxAgeDays", async () => {
    const s = await serve({ restWrites: true, token: "tok" });
    const remote = await connectRouter({ url: s.url, token: "tok", env: {} });
    const report = await remote.environments.check("offline");
    expect(report.providers.map((p) => [p.provider, p.status])).toEqual([
      ["p", "checked"],
      ["q", "checked"],
    ]);
    expect(report.failed).toBeGreaterThan(0);
    expect(report).toEqual(JSON.parse(JSON.stringify(report)));

    const listed = await remote.environments.checks();
    expect(listed).toEqual(await s.router.environments.checks());
    expect(listed.map((r) => `${r.provider}/${r.facet}/${r.result}`).sort()).toEqual(["p/network/fail", "p/start/pass", "q/network/pass", "q/start/pass"]);
    expect((await remote.environments.checks({ provider: "q" })).every((r) => r.provider === "q")).toBe(true);
    expect(await remote.environments.checks({ environment: "other" })).toEqual([]);
    expect(listed.some((r) => "ignored" in r)).toBe(false);

    // A month on, routing no longer counts them, and the records say so.
    s.clock.t += 31 * DAY;
    expect((await remote.environments.checks()).map((r) => r.ignored)).toEqual(listed.map(() => "older than 30 days: ignored"));
  });
});

describe("sbr environment check/checks with SBR_ROUTER_URL", () => {
  const exec = promisify(execFile);
  const sbr = (env: Record<string, string>, args: string[]) =>
    exec("node", ["--import", "tsx", "src/cli.ts", ...args], { env }).then(
      (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
    );

  it("prints the local output: the report's tables, then the recorded results; refused where the server doesn't allow checks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sbr-checks-remote-"));
    try {
      const s = await serve({ restWrites: true, token: "tok" });
      const env = { PATH: process.env["PATH"] ?? "", HOME: dir, SBR_HOME: join(dir, "home"), SBR_ROUTER_URL: s.url, SBR_TOKEN: "tok" };

      const checked = await sbr(env, ["environment", "check", "offline", "--provider", "q"]);
      expect(checked.stderr).toBe("");
      expect(checked.code).toBe(0);
      const lines = checked.stdout.split("\n");
      expect(lines[0]).toMatch(/^environment offline@[0-9a-f]{12}: \d+ passed, 0 failed$/);
      expect(lines).toContain("q: checked · network none (provider)");
      expect(lines.find((l) => l.startsWith("CHECK"))).toMatch(/^CHECK\s+TARGET\s+EXPECT\s+RESULT\s+DETAIL$/);

      // A failing provider: exit 1, as locally.
      const failing = await sbr(env, ["environment", "check", "offline", "--provider", "p", "--json"]);
      expect(failing.code).toBe(1);
      expect((JSON.parse(failing.stdout) as EnvironmentCheckReport).providers[0]).toMatchObject({ provider: "p", status: "checked" });

      s.clock.t += 31 * DAY;
      const listed = await sbr(env, ["environment", "checks", "--provider", "q"]);
      expect(listed.code).toBe(0);
      const rows = listed.stdout.trimEnd().split("\n");
      expect(rows[0]).toMatch(/^PROVIDER\s+FACET\s+RESULT\s+CHECKED\s+ENVIRONMENT\s+NOTE$/);
      expect(rows.slice(1).map((r) => r.split(/\s{2,}/).slice(0, 3))).toEqual([
        ["q", "start", "pass"],
        ["q", "network", "pass"],
      ]);
      expect(rows[2]).toMatch(/none \(provider\) · older than 30 days: ignored$/);

      const refusing = await serve();
      const refused = await sbr({ ...env, SBR_ROUTER_URL: refusing.url }, ["environment", "check", "offline"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(/environments\.restWrites is off/);
      expect(refused.stderr).not.toMatch(/only with a local router/);
      expect((await sbr({ ...env, SBR_ROUTER_URL: refusing.url }, ["environment", "checks"])).stdout).toBe("no recorded checks (run sbr environment check <name>)\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
