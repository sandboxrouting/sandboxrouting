// Secret references (op://…): resolved at the last moment, kept out of the ledger, masked in output.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createMcpServer,
  defineProvider,
  MemoryLedger,
  NoProviderAvailableError,
  parseConfig,
  OpCliResolver,
  OpSdkResolver,
  SandboxRouter,
  SandboxRouterError,
  SecretError,
  Secrets,
  isSecretRef,
  type ProviderAdapter,
  type Resolved,
  type SecretListing,
  type SecretResolver,
} from "../src/index.js";
import { asAgentCall, classifyOpError } from "../src/core/secrets/index.js";
import { checkHostedConfig, toRouterConfig } from "../src/hosted/config.js";
import { clock } from "./fake.js";
import { localShellProvider } from "./localshell.js";

const E2B_KEY = "e2b_live_0123456789abcdef";
const OPENAI = "sk-proj-abcdefghijklmnop";
const GH = "ghp_zyxwvutsrqponmlkj";

/** A resolver over a fixed table, counting what it was asked. */
function tableResolver(table: Record<string, string>, extra: Partial<SecretResolver> = {}) {
  const asked: string[][] = [];
  const r: SecretResolver & { asked: string[][] } = {
    name: "table",
    asked,
    async resolveAll(refs) {
      asked.push(refs);
      return new Map<string, Resolved>(
        refs.map((ref) => [ref, ref in table ? { value: table[ref]! } : { error: new SecretError("not_found", `${ref}: itemNotFound`) }]),
      );
    },
    ...extra,
  };
  return r;
}

interface Seen {
  createEnv: Record<string, string>[];
  ctxEnv: Record<string, string | undefined>[];
  execEnv: (Record<string, string> | undefined)[];
}

/** A provider that remembers the env it was given and echoes the command's env back. */
function recorder(id: string, env: string[] = []): ProviderAdapter & { seen: Seen } {
  let n = 0;
  const seen: Seen = { createEnv: [], ctxEnv: [], execEnv: [] };
  const boxEnv = new Map<string, Record<string, string>>();
  const a = defineProvider({
    info: {
      id,
      name: id,
      homepage: "https://example.test",
      env,
      capabilities: [],
      freeTier: { tier: { kind: "monthly-credit", usd: 10 } },
      pricing: { vcpuSecondUsd: 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create(spec, ctx) {
      seen.createEnv.push(spec.env);
      seen.ctxEnv.push(ctx.env);
      const psid = `${id}-${++n}`;
      boxEnv.set(psid, spec.env);
      return { providerSandboxId: psid };
    },
    async exec(psid, command, opts, ctx) {
      seen.execEnv.push(opts.env);
      seen.ctxEnv.push(ctx.env);
      const all = { ...boxEnv.get(psid), ...opts.env };
      // `echo $X`: prints the variable's value, as a shell would.
      const out = command.replace(/\$([A-Z_]+)/g, (_, k: string) => all[k] ?? "");
      opts.onStdout?.(out);
      return { stdout: out, stderr: "", exitCode: 0 };
    },
    async kill() {},
  });
  return Object.assign(a, { seen });
}

function routerWith(providers: ProviderAdapter[], resolver: SecretResolver, opts: { env?: Record<string, string>; config?: unknown; secrets?: Partial<ConstructorParameters<typeof Secrets>[0]> } = {}) {
  const c = clock();
  const ledger = new MemoryLedger();
  const cfg = (opts.config ?? {}) as { secrets?: { onepassword?: { allow?: string[]; requireAllow?: boolean } } };
  const op = cfg.secrets?.onepassword;
  const secrets = new Secrets({
    resolver,
    now: c.now,
    ...(op?.allow ? { allow: op.allow } : {}),
    ...(op?.requireAllow ? { requireAllow: true } : {}),
    ...opts.secrets,
  });
  const router = new SandboxRouter({ providers, config: opts.config ?? {}, ledger, env: opts.env ?? {}, now: c.now, secrets });
  return { router, ledger, clock: c, secrets };
}

describe("isSecretRef", () => {
  it("knows a reference from a value", () => {
    expect(isSecretRef("op://Sandbox/OpenAI/credential")).toBe(true);
    expect(isSecretRef("op://My Vault/My Item/section/field?attribute=otp")).toBe(true);
    expect(isSecretRef("op://Sandbox/OpenAI")).toBe(false); // no field
    expect(isSecretRef("op://Sandbox/OpenAI/")).toBe(false);
    expect(isSecretRef("sk-123")).toBe(false);
    expect(isSecretRef("xop://a/b/c")).toBe(false);
    expect(isSecretRef("op://a/b/c\nmore")).toBe(false);
  });
});

describe("provider keys from 1Password", () => {
  it("resolves a provider's variables only for its calls; planning sees the reference", async () => {
    const p = recorder("p1", ["P1_KEY"]);
    const r = tableResolver({ "op://Sandbox/E2B/credential": E2B_KEY });
    const { router, ledger } = routerWith([p], r, { env: { P1_KEY: "op://Sandbox/E2B/credential" } });

    expect((await router.status()).find((s) => s.id === "p1")!.configured).toBe(true);
    expect(router.ctxFor(p).env["P1_KEY"]).toBe("op://Sandbox/E2B/credential");
    expect(r.asked).toHaveLength(0); // planning resolves nothing

    const sbx = await router.create({ timeoutSec: 60 });
    expect(p.seen.ctxEnv[0]!["P1_KEY"]).toBe(E2B_KEY);
    await sbx.commands.run("true");
    expect(p.seen.ctxEnv[1]!["P1_KEY"]).toBe(E2B_KEY);
    expect(r.asked).toEqual([["op://Sandbox/E2B/credential"]]); // cached for the second call
    expect(JSON.stringify(await ledger.read())).not.toContain(E2B_KEY);
  });

  it("a key that can't be read marks its provider (auth) and routing fails over", async () => {
    const bad = recorder("bad", ["BAD_KEY"]);
    const good = recorder("good", ["GOOD_KEY"]);
    const r = tableResolver({ "op://Sandbox/Good/credential": "good-key-123456" });
    const { router, ledger } = routerWith([bad, good], r, {
      env: { BAD_KEY: "op://Sandbox/Missing/credential", GOOD_KEY: "op://Sandbox/Good/credential" },
      config: { providers: { bad: { priority: 1 }, good: { priority: 2 } } },
    });
    const sbx = await router.create({ timeoutSec: 60 });
    expect(sbx.provider).toBe("good");
    const failed = sbx.route.find((a) => a.provider === "bad")!;
    expect(failed).toMatchObject({ outcome: "failed", kind: "auth" });
    expect(failed.detail).toContain("BAD_KEY from 1Password (op://Sandbox/Missing/credential)");
    expect((await ledger.read()).marks.find((m) => m.provider === "bad")?.kind).toBe("auth");
    // An unrelated variable that fails doesn't stop a provider that doesn't need it.
    expect(good.seen.ctxEnv[0]!["BAD_KEY"]).toBeUndefined();
  });

  it("1Password's rate limit marks the provider rate-limited, not broken", async () => {
    const p = recorder("p", ["P_KEY"]);
    const r: SecretResolver = {
      name: "limited",
      async resolveAll(refs) {
        return new Map(refs.map((ref) => [ref, { error: new SecretError("rate_limit", "Too many requests") }]));
      },
    };
    const { router } = routerWith([p], r, { env: { P_KEY: "op://V/I/f" } });
    const err = await router.create({ timeoutSec: 60 }).catch((e: unknown) => e);
    expect((err as NoProviderAvailableError).attempts[0]).toMatchObject({ provider: "p", outcome: "failed", kind: "rate_limit" });
  });
});

describe("secrets into sandboxes", () => {
  it("resolves the sandbox's env for the provider only, never into the ledger", async () => {
    const p = recorder("p");
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI });
    const { router, ledger } = routerWith([p], r);
    const sbx = await router.create({ timeoutSec: 60, env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential", PLAIN: "x" } });
    expect(p.seen.createEnv[0]).toEqual({ OPENAI_API_KEY: OPENAI, PLAIN: "x" });
    expect(JSON.stringify(await ledger.read())).not.toContain(OPENAI);
    // The value is masked in what the command prints, streamed or returned.
    const chunks: string[] = [];
    const out = await sbx.commands.run("echo key=$OPENAI_API_KEY", { onStdout: (c) => chunks.push(c) });
    expect(out.stdout).toBe("echo key=***");
    expect(chunks.join("")).toBe("echo key=***");
  });

  it("resolves a command's env and masks it", async () => {
    const p = recorder("p");
    const r = tableResolver({ "op://Sandbox/GitHub/token": GH });
    const { router } = routerWith([p], r);
    const sbx = await router.create({ timeoutSec: 60 });
    const out = await sbx.commands.run("echo $GITHUB_TOKEN", { env: { GITHUB_TOKEN: "op://Sandbox/GitHub/token" } });
    expect(p.seen.execEnv.at(-1)).toEqual({ GITHUB_TOKEN: GH });
    expect(out.stdout).toBe("echo ***");
  });

  it("a reference that can't be read is the request's fault: no failover, no mark, the value never shown", async () => {
    const p1 = recorder("p1");
    const p2 = recorder("p2");
    const r = tableResolver({});
    const { router, ledger } = routerWith([p1, p2], r);
    const err = await router.create({ timeoutSec: 60, env: { K: "op://Sandbox/Nope/credential" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxRouterError);
    expect((err as SandboxRouterError).kind).toBe("invalid");
    expect((err as Error).message).toContain("K from 1Password (op://Sandbox/Nope/credential)");
    expect(p1.seen.createEnv).toHaveLength(0);
    expect(p2.seen.createEnv).toHaveLength(0);
    expect((await ledger.read()).marks).toEqual([]);
  });

  it("`allow` limits what a caller may pull in, before anything is read", async () => {
    const p = recorder("p");
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI, "op://Private/Bank/password": "hunter22hunter22" });
    const { router } = routerWith([p], r, { config: { secrets: { onepassword: { allow: ["op://Sandbox/*"] } } } });
    await router.create({ timeoutSec: 60, env: { A: "op://sandbox/OpenAI/credential" } }).catch(() => undefined);
    const err = await router.create({ timeoutSec: 60, env: { B: "op://Private/Bank/password" } }).catch((e: unknown) => e);
    expect((err as Error).message).toContain("isn't allowed here");
    expect(r.asked.flat()).not.toContain("op://Private/Bank/password");
  });

  it("envFrom starts from a 1Password Environment; env overrides it; allow covers env:<id>", async () => {
    const p = recorder("p");
    const r = tableResolver({}, { environment: async (id) => (id === "env1" ? { DATABASE_URL: "postgres://user:s3cretpass@db", MODE: "dev" } : {}) });
    const { router } = routerWith([p], r, { config: { secrets: { onepassword: { allow: ["env:env1"] } } } });
    const sbx = await router.create({ timeoutSec: 60, envFrom: [{ onepassword: { environment: "env1" } }], env: { MODE: "test" } });
    expect(p.seen.createEnv[0]).toEqual({ DATABASE_URL: "postgres://user:s3cretpass@db", MODE: "test" });
    expect((await sbx.commands.run("echo $DATABASE_URL")).stdout).toBe("echo ***");
    const err = await router.create({ timeoutSec: 60, envFrom: [{ onepassword: { environment: "env2" } }] }).catch((e: unknown) => e);
    expect((err as Error).message).toContain("add env:env2 to secrets.onepassword.allow");
  });

  it("warns an MCP caller once when allow is unset, and still resolves", async () => {
    const warnings: string[] = [];
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI, "op://Private/Bank/password": "hunter22hunter22" });
    const s = new Secrets({ resolver: r, warn: (m) => warnings.push(m) });
    // The SDK and the CLI are the operator: no warning, and the reference is resolved.
    expect(await s.callerEnv({ A: "op://Private/Bank/password" })).toEqual({ A: "hunter22hunter22" });
    expect(warnings).toEqual([]);

    const again = async () => s.callerEnv({ A: "op://Sandbox/OpenAI/credential" });
    expect(await asAgentCall(again)).toEqual({ A: OPENAI });
    expect(await asAgentCall(again)).toEqual({ A: OPENAI });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("secrets.onepassword.allow is unset");
    expect(warnings[0]).toContain("requireAllow");

    // Work started inside the call keeps the mark after the call returns (a job that runs on).
    let later!: Promise<Record<string, string>>;
    await asAgentCall(async () => {
      later = (async () => {
        await Promise.resolve();
        return s.callerEnv({ B: "op://Sandbox/OpenAI/credential" });
      })();
    });
    expect(await later).toEqual({ B: OPENAI });
    expect(warnings).toHaveLength(1);
  });

  it("requireAllow refuses a caller reference before 1Password is asked, including from MCP", async () => {
    const warnings: string[] = [];
    let environments = 0;
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI }, {
      environment: async () => {
        environments++;
        return { MODE: "dev" };
      },
    });
    const s = new Secrets({ resolver: r, requireAllow: true, warn: (m) => warnings.push(m) });
    const err = await asAgentCall(() => s.callerEnv({ K: "op://Private/Bank/password" })).catch((e: unknown) => e);
    expect((err as Error).message).toContain("isn't allowed until secrets.onepassword.allow");
    expect(r.asked).toEqual([]);
    expect(warnings).toEqual([]);
    await expect(s.callerEnv(undefined, [{ onepassword: { environment: "abc" } }])).rejects.toThrow(/isn't allowed until secrets\.onepassword\.allow/);
    expect(environments).toBe(0);
    // A list that is set still decides, and literals never ask.
    const listed = new Secrets({ resolver: r, requireAllow: true, allow: ["op://Sandbox/*"] });
    expect(await listed.callerEnv({ A: "op://Sandbox/OpenAI/credential", MODE: "test" })).toEqual({ A: OPENAI, MODE: "test" });
    await expect(listed.callerEnv({ B: "op://Private/Bank/password" })).rejects.toThrow(/isn't allowed here/);
  });

  it("requireAllow from config does not apply to a provider's own variables", async () => {
    const warnings: string[] = [];
    const p = recorder("p", ["P_KEY"]);
    const r = tableResolver({ "op://Sandbox/E2B/credential": E2B_KEY, "op://Private/Bank/password": "hunter22hunter22" });
    const { router } = routerWith([p], r, { env: { P_KEY: "op://Sandbox/E2B/credential" }, secrets: { requireAllow: true, warn: (m) => warnings.push(m) } });
    await asAgentCall(() => router.create({ timeoutSec: 60 }));
    expect(p.seen.ctxEnv[0]?.["P_KEY"]).toBe(E2B_KEY);
    expect(warnings).toEqual([]);
    const err = await asAgentCall(() => router.create({ timeoutSec: 60, env: { K: "op://Private/Bank/password" } })).catch((e: unknown) => e);
    expect((err as Error).message).toContain("isn't allowed until");
    expect(r.asked.flat()).not.toContain("op://Private/Bank/password");
    expect(p.seen.createEnv).toHaveLength(1);
  });

  it("the router reads requireAllow from config and refuses before spawning op", async () => {
    const p = recorder("p");
    const router = new SandboxRouter({
      providers: [p],
      ledger: new MemoryLedger(),
      env: {},
      config: { secrets: { onepassword: { requireAllow: true } } },
    });
    const err = await router.create({ timeoutSec: 60, env: { K: "op://Sandbox/OpenAI/credential" } }).catch((e: unknown) => e);
    expect((err as SandboxRouterError).kind).toBe("invalid");
    expect((err as Error).message).toContain('["op://Sandbox/*"]');
    expect(p.seen.createEnv).toHaveLength(0);
    expect(parseConfig({}).secrets.onepassword.requireAllow).toBe(false);
    expect(parseConfig({ secrets: { onepassword: { requireAllow: true, allow: ["op://Sandbox/*"] } } }).secrets.onepassword).toMatchObject({
      requireAllow: true,
      allow: ["op://Sandbox/*"],
    });
  });

  it("MCP resolves a reference when allow is unset, and warns the operator once", async () => {
    const p = recorder("p");
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI });
    const warnings: string[] = [];
    const { router } = routerWith([p], r, { secrets: { warn: (m) => warnings.push(m) } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(router).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const text = (res: unknown) => (res as { content: { text: string }[] }).content[0]!.text;
    const created = JSON.parse(text(await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 60, env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } } })));
    const run = JSON.parse(
      text(await client.callTool({ name: "run_command", arguments: { id: created.id, command: "echo $OPENAI_API_KEY", env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } } })),
    );
    expect(run.stdout).toBe("echo ***");
    expect(p.seen.createEnv[0]).toEqual({ OPENAI_API_KEY: OPENAI });
    expect(warnings).toHaveLength(1);
    await client.close();
  });

  it("a resolver that can't read Environments says how to get one that can", async () => {
    const { router } = routerWith([recorder("p")], tableResolver({}));
    const err = await router.create({ timeoutSec: 60, envFrom: [{ onepassword: { environment: "e" } }] }).catch((e: unknown) => e);
    expect((err as Error).message).toContain("npm install @1password/sdk");
  });

  it("a job keeps references in its spec and resolves them on each box", async () => {
    const p = localShellProvider({ id: "local" });
    try {
      const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI });
      const { router, ledger } = routerWith([p], r);
      const job = await router.jobs.run({ steps: [{ run: 'echo "key=$OPENAI_API_KEY"' }], env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } });
      expect(job.error ?? job.state).toBe("succeeded");
      const stored = JSON.stringify(await ledger.read());
      expect(stored).toContain("op://Sandbox/OpenAI/credential");
      expect(stored).not.toContain(OPENAI);
      // The step saw the value; what it printed is masked in the job's record.
      expect(job.results[0]!.stdoutTail.trim()).toBe("key=***");
    } finally {
      await p.cleanup();
    }
  });
});

describe("the cache", () => {
  it("keeps values for the TTL, failures briefly, and asks once for concurrent callers", async () => {
    const r = tableResolver({ "op://V/I/f": "value-0123456789" });
    const c = clock();
    const s = new Secrets({ resolver: r, now: c.now, cacheTtlMs: 60_000, errorTtlMs: 5_000 });
    await Promise.all([s.resolve(["op://V/I/f"]), s.resolve(["op://V/I/f"]), s.resolve(["op://V/I/f", "op://V/I/missing"])]);
    expect(r.asked).toEqual([["op://V/I/f"], ["op://V/I/missing"]]);
    await s.resolve(["op://V/I/f", "op://V/I/missing"]);
    expect(r.asked).toHaveLength(2);
    c.advance(6_000);
    await s.resolve(["op://V/I/f", "op://V/I/missing"]);
    expect(r.asked.at(-1)).toEqual(["op://V/I/missing"]);
    c.advance(60_000);
    await s.resolve(["op://V/I/f"]);
    expect(r.asked.at(-1)).toEqual(["op://V/I/f"]);
  });

  it("a resolver that can't be made fails every reference, and is tried again later", async () => {
    let tries = 0;
    const s = new Secrets({
      resolver: async () => {
        tries++;
        throw new SecretError("unavailable", "no CLI");
      },
      errorTtlMs: 0,
    });
    const got = await s.resolve(["op://a/b/c"]);
    expect(got.get("op://a/b/c")).toMatchObject({ error: { kind: "unavailable" } });
    await s.resolve(["op://a/b/c"]);
    expect(tries).toBe(2);
  });

  it("masks longest values first and leaves short ones alone", async () => {
    const s = new Secrets({ resolver: tableResolver({ "op://a/b/long": "abcdefgh12345", "op://a/b/inner": "abcdefgh", "op://a/b/short": "us" }) });
    await s.resolve(["op://a/b/long", "op://a/b/inner", "op://a/b/short"]);
    expect(s.mask("x abcdefgh12345 y abcdefgh z us")).toBe("x *** y *** z us");
    expect(new Secrets({ mask: false }).mask("abcdefgh")).toBe("abcdefgh");
  });
});

describe("listing references", () => {
  const listing = (where: { vault?: string; item?: string }): SecretListing =>
    !where.vault
      ? { vaults: [{ id: "v1", title: "Sandbox" }, { id: "v2", title: "Private" }] }
      : !where.item
        ? { items: [{ id: "i1", title: "OpenAI", vault: where.vault, ref: `op://${where.vault}/OpenAI` }] }
        : { fields: [{ title: "credential", type: "Concealed", ref: `op://${where.vault}/OpenAI/credential` }, { title: "notes", ref: `op://${where.vault}/OpenAI/notes` }] };

  it("needs allow, and shows only what allow lets callers use", async () => {
    const r = tableResolver({}, { list: async (w) => listing(w) });
    await expect(new Secrets({ resolver: r }).list()).rejects.toThrow(/secrets\.onepassword\.allow/);
    const s = new Secrets({ resolver: r, allow: ["op://Sandbox/OpenAI/credential"] });
    expect((await s.list()).vaults).toEqual([{ id: "v1", title: "Sandbox" }]);
    expect((await s.list({ vault: "Sandbox" })).items).toHaveLength(1);
    expect((await s.list({ vault: "Sandbox", item: "OpenAI" })).fields!.map((f) => f.title)).toEqual(["credential"]);
    // The hosted router lists what its token can see.
    expect((await new Secrets({ resolver: r, listWithoutAllow: true }).list()).vaults).toHaveLength(2);
  });

  it("is an MCP tool; run_command takes references", async () => {
    const p = recorder("p");
    const r = tableResolver({ "op://Sandbox/OpenAI/credential": OPENAI }, { list: async (w) => listing(w) });
    const { router } = routerWith([p], r, { config: { secrets: { onepassword: { allow: ["op://Sandbox/*"] } } } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(router).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    const text = (res: unknown) => (res as { content: { text: string }[] }).content[0]!.text;

    const fields = JSON.parse(text(await client.callTool({ name: "list_secret_refs", arguments: { vault: "Sandbox", item: "OpenAI" } })));
    expect(fields.fields[0].ref).toBe("op://Sandbox/OpenAI/credential");
    const created = JSON.parse(text(await client.callTool({ name: "create_sandbox", arguments: { timeoutSec: 60 } })));
    const run = JSON.parse(
      text(await client.callTool({ name: "run_command", arguments: { id: created.id, command: "echo $OPENAI_API_KEY", env: { OPENAI_API_KEY: "op://Sandbox/OpenAI/credential" } } })),
    );
    expect(run.stdout).toBe("echo ***");
    expect(p.seen.execEnv.at(-1)).toEqual({ OPENAI_API_KEY: OPENAI });
  });

  it("isn't offered when no resolver is set up (the hosted router without a 1Password connection)", async () => {
    const router = new SandboxRouter({ providers: [recorder("p")], ledger: new MemoryLedger(), env: {}, secrets: new Secrets() });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(router).connect(a);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(b);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("list_secret_refs");
  });
});

describe("1Password CLI resolver", () => {
  let dir: string;
  let op: string;
  let log: string;
  const db = {
    "op://Sandbox/OpenAI/credential": OPENAI,
    "op://Sandbox/GitHub/token": GH,
    "op://Sandbox/Multi/notes": "line one\nline two",
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "sbr-op-"));
    log = join(dir, "calls.log");
    op = join(dir, "op");
    await writeFile(join(dir, "db.json"), JSON.stringify(db));
    // A stand-in for `op`: inject, read, vault list, item list, item get.
    await writeFile(
      op,
      `#!/usr/bin/env node
const fs = require("fs");
const db = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "db.json"))}, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
if (process.env.FAKE_OP_DENY) { process.stderr.write("[ERROR] 2026/11/29 10:00:00 You are not currently signed in. Please run \`op signin --help\`\\n"); process.exit(1); }
const missing = (ref) => { const p = ref.slice(5).split("/"); process.stderr.write(\`[ERROR] 2026/11/29 10:00:00 could not read secret '\${ref}': "\${p[1]}" isn't an item in the "\${p[0]}" vault\\n\`); process.exit(1); };
if (args[0] === "inject") {
  let t = fs.readFileSync(0, "utf8");
  t = t.replace(/\\{\\{ (op:\\/\\/[^}]+) \\}\\}/g, (_, ref) => { if (!(ref in db)) missing(ref); return db[ref]; });
  process.stdout.write(t);
} else if (args[0] === "read") {
  const ref = args[2];
  if (!(ref in db)) missing(ref);
  process.stdout.write(db[ref]);
} else if (args[0] === "vault") {
  process.stdout.write(JSON.stringify([{ id: "v1", name: "Sandbox" }]));
} else if (args[0] === "item" && args[1] === "list") {
  process.stdout.write(JSON.stringify([{ id: "i1", title: "OpenAI", category: "API_CREDENTIAL", vault: { id: "v1", name: "Sandbox" } }]));
} else if (args[0] === "item" && args[1] === "get") {
  process.stdout.write(JSON.stringify({ id: "i1", title: "OpenAI", vault: { id: "v1", name: "Sandbox" }, fields: [
    { id: "credential", label: "credential", type: "CONCEALED", value: ${JSON.stringify(OPENAI)}, reference: "op://Sandbox/OpenAI/credential" },
    { id: "x1", label: "region", type: "STRING", value: "us", section: { id: "s1", label: "extra" } } ] }));
} else { process.stderr.write("unknown command\\n"); process.exit(2); }
`,
    );
    await chmod(op, 0o755);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const calls = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);

  it("reads many references with one op inject", async () => {
    await rm(log, { force: true });
    const r = new OpCliResolver({ path: op });
    const got = await r.resolveAll(["op://Sandbox/OpenAI/credential", "op://Sandbox/GitHub/token", "op://Sandbox/Multi/notes"]);
    expect(got.get("op://Sandbox/OpenAI/credential")).toEqual({ value: OPENAI });
    expect(got.get("op://Sandbox/Multi/notes")).toEqual({ value: "line one\nline two" });
    expect(await calls()).toEqual(["inject"]);
  });

  it("falls back to one op read each when one reference is bad, and classifies it", async () => {
    await rm(log, { force: true });
    const r = new OpCliResolver({ path: op, account: "my.1password.com" });
    const got = await r.resolveAll(["op://Sandbox/OpenAI/credential", "op://Sandbox/Nope/credential"]);
    expect(got.get("op://Sandbox/OpenAI/credential")).toEqual({ value: OPENAI });
    const bad = got.get("op://Sandbox/Nope/credential") as { error: SecretError };
    expect(bad.error.kind).toBe("not_found");
    expect(bad.error.message).toContain(`"Nope" isn't an item`);
    const c = await calls();
    expect(c[0]).toBe("inject --account my.1password.com");
    expect(c.filter((l) => l.startsWith("read --no-newline"))).toHaveLength(2);
  });

  it("not signed in fails every reference at once, without trying each", async () => {
    await rm(log, { force: true });
    const r = new OpCliResolver({ path: op, env: { FAKE_OP_DENY: "1" } });
    const got = await r.resolveAll(["op://Sandbox/OpenAI/credential", "op://Sandbox/GitHub/token"]);
    for (const v of got.values()) expect((v as { error: SecretError }).error.kind).toBe("denied");
    expect(await calls()).toEqual(["inject"]);
  });

  it("says how to install it when there's no op", async () => {
    const r = new OpCliResolver({ path: join(dir, "no-such-op") });
    const got = await r.resolveAll(["op://Sandbox/OpenAI/credential"]);
    const e = (got.get("op://Sandbox/OpenAI/credential") as { error: SecretError }).error;
    expect(e.kind).toBe("unavailable");
    expect(e.message).toMatch(/isn't installed.*npm install @1password\/sdk/);
  });

  it("lists names and references, dropping values", async () => {
    const r = new OpCliResolver({ path: op });
    expect(await r.list({})).toEqual({ vaults: [{ id: "v1", title: "Sandbox" }] });
    expect((await r.list({ vault: "Sandbox" })).items![0]!.ref).toBe("op://Sandbox/OpenAI");
    const fields = await r.list({ vault: "Sandbox", item: "OpenAI" });
    expect(JSON.stringify(fields)).not.toContain(OPENAI);
    expect(fields.fields).toEqual([
      { title: "credential", type: "CONCEALED", ref: "op://Sandbox/OpenAI/credential" },
      { title: "region", type: "STRING", section: "extra", ref: "op://Sandbox/OpenAI/extra/region" },
    ]);
  });

  it("classifies op's error messages", () => {
    expect(classifyOpError("[ERROR] Too many requests (429)")).toBe("rate_limit");
    expect(classifyOpError("[ERROR] invalid secret reference 'op://x': too few segments")).toBe("invalid");
    expect(classifyOpError("[ERROR] You are not currently signed in")).toBe("denied");
    expect(classifyOpError(`[ERROR] "X" isn't a vault in this account`)).toBe("not_found");
    expect(classifyOpError("[ERROR] connection reset")).toBe("unavailable");
  });
});

describe("1Password SDK resolver", () => {
  class RateLimitExceededError extends Error {}
  class AuthExpiredError extends Error {}

  function fakeSdk(opts: { failWith?: Error } = {}) {
    const made: { auth: unknown; integrationName: string; integrationVersion: string }[] = [];
    const client = {
      secrets: {
        async resolveAll(refs: string[]) {
          if (opts.failWith) throw opts.failWith;
          return {
            individualResponses: Object.fromEntries(
              refs.map((r) => [r, r === "op://V/I/f" ? { content: { secret: "sdk-secret-value", itemId: "i", vaultId: "v" } } : { error: { type: "itemNotFound", message: "no such item" } }]),
            ),
          };
        },
      },
      environments: { getVariables: async () => ({ variables: [{ name: "A", value: "1", masked: false }] }) },
      vaults: { list: async () => [{ id: "v1", title: "V" }] },
      items: {
        list: async () => [{ id: "i1", title: "I", category: "ApiCredentials", vaultId: "v1" }],
        get: async () => ({
          id: "i1",
          title: "I",
          fields: [{ id: "f", title: "f", fieldType: "Concealed", value: "sdk-secret-value" }, { id: "g", title: "g", sectionId: "s", fieldType: "Text", value: "x" }],
          sections: [{ id: "s", title: "More" }],
        }),
      },
    };
    return {
      made,
      load: async () => ({
        createClient: async (c: { auth: unknown; integrationName: string; integrationVersion: string }) => {
          made.push(c);
          return client;
        },
        DesktopAuth: class {
          constructor(readonly accountName: string) {}
        },
      }),
    };
  }

  it("resolves with a service-account token, one call for many references", async () => {
    const sdk = fakeSdk();
    const r = new OpSdkResolver({ auth: { token: "ops_test" }, integrationVersion: "9.9.9", load: sdk.load as never });
    const got = await r.resolveAll(["op://V/I/f", "op://V/I/missing"]);
    expect(got.get("op://V/I/f")).toEqual({ value: "sdk-secret-value" });
    expect((got.get("op://V/I/missing") as { error: SecretError }).error.kind).toBe("not_found");
    expect(sdk.made).toEqual([{ auth: "ops_test", integrationName: "sandboxrouting", integrationVersion: "9.9.9" }]);
    await r.resolveAll(["op://V/I/f"]);
    expect(sdk.made).toHaveLength(1); // one client, reused
  });

  it("uses the desktop app for an account, reads Environments, lists without values", async () => {
    const sdk = fakeSdk();
    const r = new OpSdkResolver({ auth: { desktopAccount: "Me" }, integrationVersion: "1", load: sdk.load as never });
    expect(await r.environment("e")).toEqual({ A: "1" });
    expect((sdk.made[0]!.auth as { accountName: string }).accountName).toBe("Me");
    const fields = await r.list({ vault: "v", item: "i" });
    expect(JSON.stringify(fields)).not.toContain("sdk-secret-value");
    expect(fields.fields).toEqual([
      { title: "f", type: "Concealed", ref: "op://V/I/f" },
      { title: "g", type: "Text", section: "More", ref: "op://V/I/More/g" },
    ]);
  });

  it("tells a rate limit and an expired token apart by the SDK's error classes", async () => {
    for (const [err, kind] of [
      [new RateLimitExceededError("slow down"), "rate_limit"],
      [new AuthExpiredError("expired"), "denied"],
    ] as const) {
      const r = new OpSdkResolver({ auth: { token: "ops_x" }, integrationVersion: "1", load: fakeSdk({ failWith: err }).load as never });
      const got = await r.resolveAll(["op://V/I/f"]);
      expect((got.get("op://V/I/f") as { error: SecretError }).error.kind).toBe(kind);
    }
  });

  it("the real SDK loads (it's a dev dependency here)", async () => {
    const mod = (await import("@1password/sdk")) as { createClient: unknown; DesktopAuth: unknown };
    expect(typeof mod.createClient).toBe("function");
    expect(typeof mod.DesktopAuth).toBe("function");
  });
});

describe("hosted config", () => {
  it("takes secrets.onepassword.allow, requireAllow and mask, and refuses how 1Password is reached", () => {
    expect(checkHostedConfig({ secrets: { onepassword: { allow: ["op://Sandbox/*"], requireAllow: true }, mask: false } }).ok).toBe(true);
    for (const k of ["cliPath", "via", "account", "cacheTtlSec"]) {
      const r = checkHostedConfig({ secrets: { onepassword: { [k]: k === "cacheTtlSec" ? 1 : "x" } } });
      expect(r.ok, k).toBe(false);
    }
    expect(checkHostedConfig({ secrets: { onepassword: { requireAllow: "yes" } } }).ok).toBe(false);
    const cfg = toRouterConfig({ secrets: { onepassword: { allow: ["op://S/*"], requireAllow: true, cliPath: "/bin/sh" }, mask: false } });
    expect(cfg.secrets.onepassword.allow).toEqual(["op://S/*"]);
    expect(cfg.secrets.onepassword.requireAllow).toBe(true);
    expect(cfg.secrets.onepassword.cliPath).toBeUndefined();
    expect(cfg.secrets.mask).toBe(false);
    expect(toRouterConfig({}).secrets.onepassword.requireAllow).toBe(false);
  });
});
