// Fixes from the router-core review of environments: each test failed before its fix.

import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Broker, Secrets, compileNetwork, contentVersion, createMcpServer, createServer, FileEnvironmentStore, mergeEnvironment, presetTable, MemoryEnvironmentStore, MemoryLedger, NoProviderAvailableError, SandboxRouter, type EnvironmentSpec, type ProviderAdapter, type ProviderEgress } from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";
import { generateCa } from "../src/broker/ca.js";
import { toWireNetwork } from "../src/broker/policy.js";

const tier = { kind: "monthly-credit" as const, usd: 30 };
const shells: LocalShell[] = [];
const routers: SandboxRouter[] = [];

afterEach(async () => {
  for (const r of routers.splice(0)) {
    for (const id of Object.keys((await r.ledger.read()).sandboxes)) await rm(`/tmp/sbr-env/${id}`, { recursive: true, force: true });
  }
  for (const s of shells.splice(0)) await s.cleanup();
});

function shell(o: Parameters<typeof localShellProvider>[0]): LocalShell {
  const s = localShellProvider(o);
  shells.push(s);
  return s;
}

function router(providers: ProviderAdapter[], envs: EnvironmentSpec[], extra: Partial<ConstructorParameters<typeof SandboxRouter>[0]> = {}) {
  const store = new MemoryEnvironmentStore(envs);
  const r = new SandboxRouter({ providers, ledger: new MemoryLedger(), env: {}, environments: store, bringUp: { pollMs: 50 }, ...extra });
  routers.push(r);
  return { r, store };
}

/** Docker's egress description, verbatim. */
const dockerEgress: ProviderEgress = {
  control: "force-proxy",
  match: ["host", "wildcard", "ip", "ipv6", "cidr4", "cidr6", "port"],
  denylist: ["host", "wildcard", "ip", "ipv6", "cidr4", "cidr6"],
  denyWins: true,
  setAt: "create",
  liveUpdate: true,
  dnsWithAllowlist: "proxy",
  enforced: "outside",
};

const fakeBroker = () => ({ url: "http://broker.example:8080", resolves: false, grant: async () => ({ token: "sbr_gt_x" }), extend: async () => undefined, revoke: async () => undefined });

describe("1. sealed means the box reaches the broker and nothing else", () => {
  it("a network policy that still allows something makes a gateway secret brokered, and sealed skips the provider", async () => {
    const d = shell({ id: "docker", tier: { kind: "unlimited" }, rate: 0, info: { egress: dockerEgress } });
    const { r } = router([d], [{ name: "e", network: { mode: "open", deny: ["203.0.113.66"] } }], { broker: fakeBroker() });
    const secrets = { OPENAI_API_KEY: { preset: "openai", value: "sk-test" } };
    const err = await r.create({ environment: "e", minSecretProtection: "sealed", secrets }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoProviderAvailableError);
    expect(String((err as Error).message)).toMatch(/network policy lets the box reach more than the broker/);
    // Asked for no more than brokered, it routes, and says brokered.
    const sbx = await r.create({ environment: "e", secrets });
    const spec = d.specs.get(sbx.providerSandboxId)!;
    expect(spec.metadata["sandboxrouting.secretProtection"]).toBe("brokered");
    expect(spec.egressAllow).toBeUndefined();
  });

  it("with no network policy (or none at all) the box is still sealed", async () => {
    const d = shell({ id: "docker", tier: { kind: "unlimited" }, rate: 0, info: { egress: dockerEgress } });
    const { r } = router([d], [{ name: "none", network: { mode: "none" } }, { name: "plain" }], { broker: fakeBroker() });
    const secrets = { OPENAI_API_KEY: { preset: "openai", value: "sk-test" } };
    for (const environment of ["none", "plain"]) {
      const sbx = await r.create({ environment, minSecretProtection: "sealed", secrets });
      const spec = d.specs.get(sbx.providerSandboxId)!;
      expect(spec.metadata["sandboxrouting.secretProtection"]).toBe("sealed");
      expect(spec.egressAllow).toEqual(["http://broker.example:8080"]);
    }
  });
});

describe("2. a request's network inherits what it doesn't say, and only narrows", () => {
  it("an omitted dns stays off; dns: true is refused", () => {
    const env = contentVersion({ name: "py", network: { mode: "limited", allow: ["pypi.org", "files.pythonhosted.org"], dns: false } });
    const out = mergeEnvironment(env, { environment: "py", network: { mode: "limited", allow: ["pypi.org"] } }).spec;
    expect(compileNetwork(out.network).dns).toBe(false);
    expect(out.network?.allow).toEqual(["pypi.org"]);
    expect(() => mergeEnvironment(env, { environment: "py", network: { mode: "limited", allow: ["pypi.org"], dns: true } })).toThrow(/DNS off/);
  });

  it("minEnforcement is inherited, and may only get stronger", () => {
    const env = contentVersion({ name: "py", network: { mode: "limited", allow: ["pypi.org", "a.example"], minEnforcement: "provider" } });
    const out = mergeEnvironment(env, { environment: "py", network: { mode: "limited", allow: ["pypi.org"] } }).spec;
    expect(out.network?.minEnforcement).toBe("provider");
    expect(() => mergeEnvironment(env, { environment: "py", network: { mode: "limited", allow: ["pypi.org"], minEnforcement: "router" } })).toThrow(/weaker/);
    const loose = contentVersion({ name: "l", network: { mode: "limited", allow: ["pypi.org"], minEnforcement: "advisory" } });
    expect(mergeEnvironment(loose, { environment: "l", network: { mode: "limited", minEnforcement: "provider" } }).spec.network?.minEnforcement).toBe("provider");
  });

  it("allow (and the deny list) come from the environment when the request names none", () => {
    const env = contentVersion({ name: "py", network: { mode: "limited", allow: ["pypi.org"], presets: ["github"], deny: ["203.0.113.9"] } });
    const out = mergeEnvironment(env, { environment: "py", network: { mode: "limited", deny: ["198.51.100.1"] } }).spec;
    expect(out.network?.allow).toContain("pypi.org");
    expect(out.network?.allow).toContain("github.com");
    expect(out.network?.deny).toEqual(["203.0.113.9", "198.51.100.1"]);
  });
});

describe("3. presets compare with the router's table", () => {
  it("a preset config replaced doesn't bring back the built-in hosts", () => {
    const table = presetTable({ github: { hosts: ["git.internal.example"] } });
    const env = contentVersion({ name: "e", network: { mode: "limited", presets: ["github"] } });
    expect(() => mergeEnvironment(env, { environment: "e", network: { mode: "limited", allow: ["github.com", "api.github.com"] } }, { presets: table })).toThrow(/isn't allowed/);
    const ok = mergeEnvironment(env, { environment: "e", network: { mode: "limited", allow: ["git.internal.example"] } }, { presets: table }).spec;
    expect(ok.network?.allow).toEqual(["git.internal.example"]);
  });

  it("a config-only preset works in a narrowing request", () => {
    const table = presetTable({ internal: { hosts: ["a.internal.example", "b.internal.example"] } });
    const env = contentVersion({ name: "e", network: { mode: "limited", presets: ["internal"] } });
    const out = mergeEnvironment(env, { environment: "e", network: { mode: "limited", allow: ["a.internal.example"] } }, { presets: table }).spec;
    expect(out.network?.allow).toEqual(["a.internal.example"]);
  });

  it("the router passes its table to the facets (setup network compared with config's presets)", async () => {
    const egress: ProviderEgress = { control: "allowlist", match: ["host"], setAt: "create", enforced: "outside", dnsWithAllowlist: "allowed" };
    const a = shell({ id: "a", tier, info: { egress } });
    const { r } = router([a], [{ name: "e", network: { mode: "limited", allow: ["a.internal.example", "b.internal.example"] }, setup: { script: "true", network: { mode: "limited", presets: ["internal"] } } }], {
      config: { environments: { networkPresets: { internal: { hosts: ["a.internal.example", "b.internal.example"] } } } },
    });
    const plan = await r.environments.plan("e");
    expect(plan.providers[0]!.plan.problem).toBeUndefined();
  });
});

describe("4. a box whose network still has to be locked isn't anybody's yet", () => {
  const afterCreate: ProviderEgress = { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "after-create", enforced: "outside" };

  it("an after-create lock with nothing else to bring up: no connect, no reuse by key, and a crash is reaped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let lockCalled = false;
    const a = shell({ id: "a", tier, rate: 0.00001, info: { egress: afterCreate } });
    a.setNetwork = async () => {
      lockCalled = true;
      await gate;
    };
    const envs = [{ name: "locked", network: { mode: "limited" as const, allow: ["pypi.org"] } }];
    let clock = Date.now();
    const ledger = new MemoryLedger();
    const { r } = router([a], envs, { ledger, now: () => clock });
    const p = r.create({ environment: "locked" }, { idempotencyKey: "k1" });
    while (!lockCalled) await new Promise((res) => setTimeout(res, 5));
    const [rec] = Object.values((await ledger.read()).sandboxes);
    expect(rec!.state).toBe("creating");
    const { r: other } = router([a], envs, { ledger, now: () => clock });
    await expect(other.connect(rec!.id)).rejects.toThrow(/still being created/);
    await expect(other.create({ environment: "locked" }, { idempotencyKey: "k1" })).rejects.toThrow(/still in progress/);
    // The process locking it is gone: past the create limit, the sweep fails it and kills the box.
    clock += 11 * 60_000;
    const swept = await other.sweep({ builds: false });
    expect(swept.failed).toBe(1);
    const after = (await ledger.read()).sandboxes[rec!.id]!;
    expect(after.state).toBe("failed");
    expect("providerSandboxId" in after && after.providerSandboxId).toBe(a.created[0]);
    expect(a.killed).toContain(a.created[0]);
    release();
    await expect(p).rejects.toThrow();
  });

  it("a request-only network locked after create: running only once the lock is in force", async () => {
    const a = shell({ id: "a", tier, rate: 0.00001, info: { egress: afterCreate } });
    const seen: string[] = [];
    const { r } = router([a], []);
    a.setNetwork = async () => {
      const [rec] = Object.values((await r.ledger.read()).sandboxes);
      seen.push(rec!.state);
    };
    const sbx = await r.create({ network: { mode: "limited", allow: ["pypi.org"] } });
    expect(seen).toEqual(["creating"]);
    expect((await r.get(sbx.id))?.state).toBe("running");
  });

  it("a setup network with no script, narrowed before the box is anybody's", async () => {
    const live: ProviderEgress = { control: "allowlist", match: ["host"], setAt: "create", liveUpdate: true, enforced: "outside", dnsWithAllowlist: "allowed" };
    const a = shell({ id: "a", tier, info: { egress: live } });
    const seen: string[] = [];
    const { r } = router([a], [{ name: "e", network: { mode: "limited", allow: ["pypi.org"] }, setup: { network: { mode: "limited", allow: ["pypi.org", "github.com"] } } }]);
    a.setNetwork = async (_id, n) => {
      const [rec] = Object.values((await r.ledger.read()).sandboxes);
      seen.push(`${rec!.state}:${n.allow.map((e) => e.text).join(",")}`);
    };
    const sbx = await r.create({ environment: "e" });
    expect(seen).toEqual(["creating:pypi.org"]);
    expect(a.specs.get(sbx.providerSandboxId)!.compiledNetwork!.allow.map((e) => e.text)).toEqual(["github.com", "pypi.org"]);
  });
});

describe("5. REST and MCP use only an environment's current version", () => {
  const eg: ProviderEgress = { control: "allowlist", match: ["host", "wildcard", "ip", "cidr4"], setAt: "create", enforced: "outside" };

  async function narrowed(config: object = {}) {
    const root = await mkdtemp(join(tmpdir(), "sbr-envs-"));
    const store = new FileEnvironmentStore({ dir: join(root, "environments"), versionsDir: join(root, "versions") });
    const a = shell({ id: "a", tier, rate: 0.00001, info: { egress: eg } });
    const { r } = router([a], [], { environments: store, config });
    const v1 = await r.environments.save("ci", { network: { mode: "open" } }, { baseVersion: null });
    await r.create({ environment: "ci" });
    const v2 = await r.environments.save("ci", { network: { mode: "limited", allow: ["pypi.org"] } }, { baseVersion: v1.version });
    return { r, a, v1, v2, root };
  }

  it("REST create, jobs and switches refuse an older version; the current one by name@version works", async () => {
    const { r, v1, v2, root } = await narrowed();
    const server = createServer(r).listen(0, "127.0.0.1");
    try {
      await new Promise((ok) => server.once("listening", ok));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const post = async (path: string, body: unknown) => {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as { error?: string; id?: string } };
      };
      const old = await post("/sandboxes", { environment: `ci@${v1.version}` });
      expect(old.status).toBe(400);
      expect(old.body.error).toMatch(/isn't ci's current version/);
      const job = await post("/jobs", { sandbox: { environment: `ci@${v1.version}` }, steps: [{ run: "true" }] });
      expect(job.status).toBe(400);
      expect(job.body.error).toMatch(/current version/);
      const cur = await post("/sandboxes", { environment: `ci@${v2.version}` });
      expect(cur.status).toBe(201);
      const sw = await post(`/sandboxes/${cur.body.id}/network`, { environment: `ci@${v1.version}` });
      expect(sw.status).toBe(400);
      expect(sw.body.error).toMatch(/current version/);
    } finally {
      await new Promise((ok) => server.close(ok));
      await rm(root, { recursive: true, force: true });
    }
  });

  it("MCP refuses it too; the SDK, and REST with environments.allowOldVersions, may pin", async () => {
    const { r, v1, root } = await narrowed();
    const [ta, tb] = InMemoryTransport.createLinkedPair();
    await createMcpServer(r).connect(ta);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(tb);
    const res = await client.callTool({ name: "create_sandbox", arguments: { environment: `ci@${v1.version}` } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toMatch(/current version/);
    await client.close();
    // The SDK is a person's surface.
    const sdk = await r.create({ environment: `ci@${v1.version}` });
    expect(sdk.environment?.version).toBe(v1.version);
    await rm(root, { recursive: true, force: true });

    const allowed = await narrowed({ environments: { allowOldVersions: true } });
    const server = createServer(allowed.r).listen(0, "127.0.0.1");
    try {
      await new Promise((ok) => server.once("listening", ok));
      const res2 = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/sandboxes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ environment: `ci@${allowed.v1.version}` }) });
      expect(res2.status).toBe(201);
    } finally {
      await new Promise((ok) => server.close(ok));
      await rm(allowed.root, { recursive: true, force: true });
    }
  });
});

describe("6. narrowing the broker proxy's policy cuts what it no longer allows", () => {
  it("an open tunnel to a destination the new policy refuses is cut; one it allows stays; revoking cuts the rest", async () => {
    const echo = createNetServer((sock) => sock.pipe(sock));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const echo2 = createNetServer((sock) => sock.pipe(sock));
    await new Promise<void>((r) => echo2.listen(0, "127.0.0.1", r));
    const p1 = (echo.address() as AddressInfo).port;
    const p2 = (echo2.address() as AddressInfo).port;
    const broker = new Broker({ adminToken: "review-core-admin-token-0123", proxy: { ca: generateCa() } });
    await broker.listen();
    const port = Number(new URL(broker.url).port);
    try {
      const { token } = await broker.grant({ id: "sbx_t", expiresAt: Date.now() + 600_000, secrets: [], network: toWireNetwork(compileNetwork({ mode: "limited", allow: [`127.0.0.1:${p1}`, `127.0.0.1:${p2}`] })) });
      const auth = `Basic ${Buffer.from(`sbr:${token}`).toString("base64")}`;
      const open = async (target: number): Promise<Socket> => {
        const sock = netConnect(port, "127.0.0.1");
        await new Promise<void>((r) => sock.once("connect", () => r()));
        sock.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth}\r\n\r\n`);
        const line = await new Promise<string>((r) => sock.once("data", (c) => r(c.toString())));
        expect(line).toMatch(/ 200 /);
        return sock;
      };
      const echoes = (sock: Socket, text: string) =>
        new Promise<string>((r) => {
          sock.once("data", (c) => r(c.toString()));
          sock.once("close", () => r("closed"));
          sock.write(text);
        });
      const a = await open(p1);
      const b = await open(p2);
      expect(await echoes(a, "a1")).toBe("a1");
      const aClosed = new Promise<void>((r) => a.once("close", () => r()));
      broker.setNetwork("sbx_t", toWireNetwork(compileNetwork({ mode: "limited", allow: [`127.0.0.1:${p2}`] })));
      await aClosed;
      expect(await echoes(b, "b1")).toBe("b1");
      const bClosed = new Promise<void>((r) => b.once("close", () => r()));
      broker.revoke("sbx_t");
      await bClosed;
    } finally {
      await broker.close();
      echo.close();
      echo2.close();
    }
  });
});

describe("7. a repository's auth binding is the router's, never the box's", () => {
  it("dropped from the box's secrets (even on a native-injection provider), kept for the router's fetch", async () => {
    const env = contentVersion({
      name: "priv",
      secrets: { GH_TOKEN: { ref: "op://v/gh/token", preset: "github" }, OPENAI_API_KEY: { ref: "op://v/oa/key", preset: "openai" } },
      repos: [{ url: "https://github.com/acme/priv", auth: { secret: "GH_TOKEN" } }],
    });
    const { spec, applied } = mergeEnvironment(env, { environment: "priv" });
    expect(Object.keys(spec.secrets ?? {})).toEqual(["OPENAI_API_KEY"]);
    expect(Object.keys(applied.secrets ?? {}).sort()).toEqual(["GH_TOKEN", "OPENAI_API_KEY"]);

    const native = shell({ id: "native", tier, info: { secretInjection: { source: "test" } } });
    const tgz = spawnSync("sh", ["-c", "d=$(mktemp -d) && mkdir \"$d/x\" && echo hi > \"$d/x/f\" && tar -czf - -C \"$d\" x && rm -rf \"$d\""]).stdout as Buffer;
    const fetch = (async () => new Response(new Uint8Array(tgz), { status: 200 })) as unknown as typeof globalThis.fetch;
    const { r } = router([native], [], { bringUp: { pollMs: 50, fetch } });
    const plan = await r.plan({ environment: { name: "p", secrets: { GH_TOKEN: { value: "ghp_secretvalue123", preset: "github" } }, repos: [{ url: "https://github.com/acme/priv", auth: { secret: "GH_TOKEN" } }] } });
    expect(plan.ordered.map((e) => e.provider)).toEqual(["native"]);
    const sbx = await r.create({ environment: { name: "p", secrets: { GH_TOKEN: { value: "ghp_secretvalue123", preset: "github" } }, repos: [{ url: "https://github.com/acme/priv", auth: { secret: "GH_TOKEN" } }] } });
    expect(native.specs.get(sbx.providerSandboxId)!.nativeSecrets).toBeUndefined();
    expect(native.specs.get(sbx.providerSandboxId)!.env["GH_TOKEN"]).toBeUndefined();
  });
});

/** A local-shell provider whose prepared artifacts are copies of the box's directory. */
async function preparable(id: string) {
  const store = await mkdtemp(join(tmpdir(), `sbr-art-${id}-`));
  const artifacts = new Map<string, string>();
  const s = shell({ id, tier });
  const create = s.create.bind(s);
  const exec = s.exec.bind(s);
  let n = 0;
  const p = Object.assign(s, {
    artifacts,
    store,
    info: { ...s.info, prepareVersion: "1" },
    async create(spec: Parameters<ProviderAdapter["create"]>[0], ctx: Parameters<ProviderAdapter["create"]>[1]) {
      const made = await create(spec, ctx);
      if (spec.prepared) {
        const from = artifacts.get(spec.prepared.ref);
        if (!from) throw Object.assign(new Error(`no artifact ${spec.prepared.ref}`), { status: 404 });
        await cp(from, s.dirs.get(made.providerSandboxId)!, { recursive: true });
      }
      return made;
    },
    async exec(sid: string, command: string, opts: Parameters<ProviderAdapter["exec"]>[2], ctx: Parameters<ProviderAdapter["exec"]>[3]) {
      return exec(sid, command.includes("SBR_NEEDLE_0_A") ? command.replaceAll(`/etc "$HOME" /root /tmp/sbr-env`, `"$HOME"`) : command, opts, ctx);
    },
    async snapshotForReuse(sid: string, name: string) {
      const ref = `${name}:${++n}`;
      const dir = join(store, ref);
      await cp(s.dirs.get(sid)!, dir, { recursive: true });
      artifacts.set(ref, dir);
      return { ref };
    },
    async deletePrepared(ref: string) {
      const dir = artifacts.get(ref);
      artifacts.delete(ref);
      if (dir) await rm(dir, { recursive: true, force: true });
    },
    async listPrepared(prefix: string) {
      return [...artifacts.keys()].filter((r) => r.startsWith(prefix)).map((ref) => ({ ref, name: ref.slice(0, ref.lastIndexOf(":")) }));
    },
  });
  return p;
}

const fakeOp = (values: Record<string, string>) =>
  new Secrets({
    resolver: {
      name: "test",
      async resolveAll(refs: string[]) {
        return new Map(refs.map((r) => [r, { value: values[r] ?? "missing" }]));
      },
    },
  });

describe("8. the prepared-build check finds a secret written by name", () => {
  const token = "npm_s3cret_value_123";
  const env = { NPM_TOKEN: "op://Vault/npm/token" };

  it.each([
    ["written into a config file", 'echo "//registry.npmjs.org/:_authToken=$NPM_TOKEN" > .npmrc'],
    ["written base64-encoded", 'printf %s "$NPM_TOKEN" | base64 > token.b64'],
  ])("%s: the build fails for good, naming the variable, never its value", async (_what, script) => {
    const a = await preparable("a");
    const { r } = router([a], [{ name: "npm", env, setup: { script } }], { secrets: fakeOp({ "op://Vault/npm/token": token }) });
    const [b] = (await r.environments.prepare("npm", { wait: true })).builds;
    expect(b).toMatchObject({ status: "failed", usable: false, uncacheable: expect.stringContaining("secret"), lastError: expect.stringContaining("NPM_TOKEN") });
    expect(JSON.stringify(b)).not.toContain(token);
    expect(a.artifacts.size).toBe(0);
    await rm(a.store, { recursive: true, force: true });
  });

  it("a setup that only uses the value passes", async () => {
    const a = await preparable("a");
    const { r } = router([a], [{ name: "npm", env, setup: { script: `test "$NPM_TOKEN" = ${token} && echo ok > done.txt` } }], { secrets: fakeOp({ "op://Vault/npm/token": token }) });
    expect((await r.environments.prepare("npm", { wait: true })).builds[0]!.status).toBe("ready");
    await rm(a.store, { recursive: true, force: true });
  });
});

describe("9. a box lives through its bring-up", () => {
  it("made with the bring-up's time limit on top, then given the asked-for lifetime; a sweep meanwhile doesn't end it", async () => {
    const a = shell({ id: "a", tier, rate: 0.00001 });
    const { r } = router([a], [{ name: "slow", timeoutSec: 1, setup: { script: "sleep 2; echo ok > done" } }]);
    const p = r.create({ environment: "slow" });
    await new Promise((res) => setTimeout(res, 1500));
    await r.sweep({ builds: false });
    const sbx = await p;
    // 1 s asked for, plus 300 s + the default 900 s setup limit.
    expect(a.specs.get(sbx.providerSandboxId)!.timeoutSec).toBe(1201);
    const view = await r.get(sbx.id);
    expect(Date.parse(view!.expiresAt!) - Date.now()).toBeLessThanOrEqual(1000);
    expect(((await r.ledger.read()).health["a"] ?? []).every((s) => s.ok)).toBe(true);
  }, 20_000);

  it("a lifetime that runs out during bring-up anyway is the environment's failure, not the provider's", async () => {
    // The provider caps the lifetime at 1 s, so the box can't get the bring-up's time on top.
    const a = shell({ id: "a", tier, rate: 0.00001, maxTimeoutSec: 1 });
    const b = shell({ id: "b", tier, rate: 0.00002 });
    const { r } = router([a, b], [{ name: "slow", timeoutSec: 1, setup: { script: "sleep 2; echo ok > done" } }]);
    const p = r.create({ environment: "slow" }).catch((e: unknown) => e);
    await new Promise((res) => setTimeout(res, 1500));
    await r.sweep({ builds: false });
    const err = (await p) as Error;
    expect(err.message).toMatch(/lifetime ran out during bring-up/);
    expect(b.created).toHaveLength(0);
    expect(((await r.ledger.read()).health["a"] ?? []).every((s) => s.ok)).toBe(true);
  }, 20_000);
});

describe("10. maxTimeoutSec holds for config's default, setTimeout and resume", () => {
  it("caps the default lifetime and refuses longer ones later", async () => {
    const a = shell({ id: "a", tier, rate: 0.00001, capabilities: ["pause"] });
    const { r } = router([a], [{ name: "capped", maxTimeoutSec: 600 }], { config: { defaults: { timeoutSec: 3600 } } });
    const sbx = await r.create({ environment: "capped" });
    expect(a.specs.get(sbx.providerSandboxId)!.timeoutSec).toBe(600);
    await expect(sbx.setTimeout(7200)).rejects.toThrow(/maxTimeoutSec is 600/);
    await sbx.setTimeout(300);
  });
});

describe("12. a live update the provider can't confirm isn't counted on", () => {
  const eg = (liveUpdate: true | "unconfirmed"): ProviderEgress => ({ control: "allowlist", match: ["host"], setAt: "create", liveUpdate, enforced: "outside", dnsWithAllowlist: "allowed" });
  const env = { name: "e", network: { mode: "limited" as const, allow: ["pypi.org"] }, setup: { script: "true", network: { mode: "limited" as const, allow: ["pypi.org", "github.com"] } } };

  it("a wider setup network isn't narrowed through it; a live switch refuses it", async () => {
    const sure = shell({ id: "sure", tier, info: { egress: eg(true) } });
    const unsure = shell({ id: "unsure", tier, info: { egress: eg("unconfirmed") } });
    sure.setNetwork = async () => undefined;
    unsure.setNetwork = async () => undefined;
    const { r } = router([sure, unsure], [env, { name: "plain", network: { mode: "limited", allow: ["pypi.org", "github.com"] } }]);
    const plan = await r.environments.plan("e");
    expect(plan.providers.find((p) => p.provider === "sure")!.plan.problem).toBeUndefined();
    expect(plan.providers.find((p) => p.provider === "unsure")!.plan.problem).toMatch(/can't confirm a changed egress policy after setup/);
    const box = await r.create({ environment: "plain", providers: ["unsure"] });
    await expect(r.switchNetwork(box.id, { network: { mode: "limited", allow: ["pypi.org"] } })).rejects.toThrow(/can't confirm/);
  });
});

describe("13. a lazy create queues a build only of what the environment alone would hold", () => {
  it("a request that overrides the template queues nothing; one that doesn't queues the environment's build", async () => {
    const a = await preparable("a");
    const { r } = router([a], [{ name: "py", template: { a: "base" }, setup: { script: "echo ok > done.txt" } }], { prepare: "lazy" });
    await r.create({ environment: "py", template: { a: "other" } });
    expect(Object.keys((await r.ledger.read()).environmentBuilds)).toEqual([]);
    await r.create({ environment: "py" });
    const builds = Object.values((await r.ledger.read()).environmentBuilds);
    expect(builds).toHaveLength(1);
    // And it can be built: its key is the environment's own.
    const [view] = await r.environments.runBuilds();
    expect(view!.status).toBe("ready");
    await rm(a.store, { recursive: true, force: true });
  });
});

describe("14. a ready build whose artifact vanished is dropped, and the create sets up instead", () => {
  it("one failed try on the provider, the build record goes, the box starts from setup there, and later creates don't try it", async () => {
    const a = await preparable("a");
    const { r } = router([a], [{ name: "py", setup: { script: "echo run >> runs.txt" } }]);
    await r.environments.prepare("py", { providers: ["a"], wait: true });
    for (const dir of a.artifacts.values()) await rm(dir, { recursive: true, force: true });
    a.artifacts.clear(); // the provider dropped it (expiry, a person)
    const sbx = await r.create({ environment: "py" });
    expect(sbx.provider).toBe("a");
    expect(sbx.route.map((x) => x.outcome)).toEqual(["failed", "created"]);
    expect(sbx.route[0]!.detail).toMatch(/prepared build .* is gone; trying again from setup/);
    let data = await r.ledger.read();
    expect(data.sandboxes[sbx.id]!.environment!.start).toBe("default");
    expect(Object.keys(data.environmentBuilds)).toEqual([]);
    // Not the provider's failure: no health sample, no mark.
    expect((data.health["a"] ?? []).filter((h) => !h.ok)).toEqual([]);
    expect(data.marks.filter((m) => m.provider === "a")).toEqual([]);
    const again = await r.create({ environment: "py" });
    expect(again.route.map((x) => x.outcome)).toEqual(["created"]);
    // A refusal of the ref (invalid) retires it, and the sweep's delete of a ref already gone converges.
    await r.environments.prepare("py", { providers: ["a"], wait: true });
    const orig = a.create.bind(a);
    a.create = async (spec, ctx) => {
      if (spec.prepared) throw Object.assign(new Error("bad snapshot"), { status: 400 });
      return orig(spec, ctx);
    };
    a.deletePrepared = async () => {
      throw Object.assign(new Error("snapshot not found"), { status: 404 });
    };
    const third = await r.create({ environment: "py" });
    expect(third.route.map((x) => x.outcome)).toEqual(["failed", "created"]);
    data = await r.ledger.read();
    expect(Object.values(data.environmentBuilds).map((b) => b.state)).toEqual(["retired"]);
    await r.sweep({ remote: true });
    expect((await r.ledger.read()).environmentBuilds).toEqual({});
    await rm(a.store, { recursive: true, force: true });
  });
});

describe("15. routers with different ledgers on one provider account keep to their own artifacts", () => {
  it("each names its artifacts with its ledger's id, and neither's sweep or rebuild deletes the other's", async () => {
    const a = await preparable("a");
    const env: EnvironmentSpec = { name: "py", setup: { script: "echo run >> runs.txt" } };
    const one = router([a], [env]).r;
    const two = router([a], [env]).r;
    const [b1] = (await one.environments.prepare("py", { wait: true })).builds;
    const [b2] = (await two.environments.prepare("py", { wait: true })).builds;
    expect(b1!.artifact).not.toBe(b2!.artifact);
    expect(b1!.artifact).toBe(`sbr-py-${b1!.hash}-${(await one.ledger.read()).id}`);
    // A crashed build of the first left an orphan of its own; the second's ready artifact is no orphan of the first's.
    a.artifacts.set(`${b1!.artifact}:99`, await mkdtemp(join(a.store, "orphan-")));
    await one.sweep({ remote: true });
    expect(a.artifacts.has(`${b1!.artifact}:99`)).toBe(false);
    expect(a.artifacts.has(b2!.ref!)).toBe(true);
    await two.sweep({ remote: true });
    expect(a.artifacts.has(b1!.ref!)).toBe(true);
    // A rebuild of the first starts clean only of its own name.
    await one.environments.prepare("py", { wait: true });
    expect(a.artifacts.has(b2!.ref!)).toBe(true);
    const sbx = await two.create({ environment: "py" });
    expect((await two.ledger.read()).sandboxes[sbx.id]!.environment!.start).toBe("prepared");
    await rm(a.store, { recursive: true, force: true });
  });
});

describe("17. the bring-up's time limit counts its repositories", () => {
  it("five minutes, plus ten per repository, plus setup's and ready's limits", async () => {
    const { bringUpTimeoutSec } = await import("../src/core/environments/bringup.js");
    const base = { name: "e", version: "v", hash: "h", ref: "e@v" };
    const repos = [{ url: "https://github.com/acme/a" }, { url: "https://github.com/acme/b" }];
    expect(bringUpTimeoutSec({ ...base, setup: { script: "true", timeoutSec: 60 } })).toBe(300 + 60);
    expect(bringUpTimeoutSec({ ...base, repos, setup: { script: "true", timeoutSec: 60 } })).toBe(300 + 2 * 600 + 60);
  });
});
