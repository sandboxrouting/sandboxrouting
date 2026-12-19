// Providers whose create takes no variables (`info.envAtCreate === false`: agentbay, boxcompute,
// dedalus, exedev, freestyle, morph, quave, saas-sandbox, together, vers): the router adds the
// create's variables to every command instead. Resolved values stay in this process's memory; the
// record keeps the variables as the request gave them (plain values and op:// references), so
// another process re-reads the references, and an ended record drops them.

import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import { builtinProviders, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, Secrets, SecretError, type Resolved, type SecretResolver } from "../src/index.js";
import { localShellProvider, type LocalShell } from "./localshell.js";

const SECRET = "s3cret-value-0123456789";
const REF = "op://Sandbox/Api/credential";

function tableResolver(table: Record<string, string>) {
  const asked: string[][] = [];
  const r: SecretResolver & { asked: string[][] } = {
    name: "table",
    asked,
    async resolveAll(refs) {
      asked.push(refs);
      return new Map<string, Resolved>(refs.map((ref) => [ref, ref in table ? { value: table[ref]! } : { error: new SecretError("not_found", `${ref}: itemNotFound`) }]));
    },
  };
  return r;
}

const shells: LocalShell[] = [];
const ids: string[] = [];
afterEach(async () => {
  for (const s of shells.splice(0)) await s.cleanup();
  for (const id of ids.splice(0)) await rm(`/tmp/sbr-env/${id}`, { recursive: true, force: true });
});

function dropper(id = "dropper", declared = true): LocalShell {
  // createEnv false: like those providers, the box never sees spec.env unless a command carries it.
  const s = localShellProvider({ id, info: declared ? { envAtCreate: false } : {} });
  shells.push(s);
  return s;
}

function routerOn(p: LocalShell, ledger = new MemoryLedger(), resolver = tableResolver({ [REF]: SECRET })) {
  const secrets = new Secrets({ resolver, allow: ["op://Sandbox/*"] });
  const r = new SandboxRouter({
    providers: [p],
    ledger,
    env: {},
    secrets,
    environments: new MemoryEnvironmentStore([{ name: "setup-env", env: { GREETING: "hello" }, setup: { script: 'echo "$GREETING $TOKEN_LEN" > "$HOME/greeting"' } }]),
    bringUp: { pollMs: 50 },
    config: { providers: { [p.info.id]: { freeTier: { kind: "unlimited" } } } },
  });
  return { r, resolver, ledger };
}

describe("env replay for providers that take no variables at create", () => {
  it("is declared on exactly the ten adapters the research found", () => {
    const ids = builtinProviders()
      .filter((a) => a.info.envAtCreate === false)
      .map((a) => a.info.id)
      .sort();
    expect(ids).toEqual(["agentbay", "boxcompute", "dedalus", "exedev", "freestyle", "morph", "quave", "saas-sandbox", "together", "vers"]);
  });

  it("adds the create's variables to every command; the command's own win; output stays masked", async () => {
    const p = dropper();
    const { r } = routerOn(p);
    const sbx = await r.create({ env: { PLAIN: "a", TOKEN: REF } });
    ids.push(sbx.id);
    expect(p.specs.get(sbx.providerSandboxId)!.env).toMatchObject({ PLAIN: "a", TOKEN: SECRET });
    const seen = await sbx.commands.run(`[ "$TOKEN" = '${SECRET}' ] && echo "match $PLAIN"`);
    expect(seen.stdout.trim()).toBe("match a");
    expect((await sbx.commands.run('echo "$PLAIN"', { env: { PLAIN: "b" } })).stdout.trim()).toBe("b");
    expect((await sbx.commands.run('echo "$TOKEN"')).stdout).not.toContain(SECRET);
    // The router's own commands (the file fallbacks) carry them too, harmlessly.
    await sbx.files.write("x.txt", "1");
    expect(await sbx.files.read("x.txt")).toBe("1");
  });

  it("keeps the variables unresolved in the record, never a value read from a reference; an ended record drops them", async () => {
    const p = dropper();
    const { r, ledger } = routerOn(p);
    const sbx = await r.create({ env: { PLAIN: "a", TOKEN: REF } });
    ids.push(sbx.id);
    const rec = (await ledger.read()).sandboxes[sbx.id]!;
    expect(rec.execEnv).toEqual({ env: { PLAIN: "a", TOKEN: REF } });
    expect(JSON.stringify(await ledger.read())).not.toContain(SECRET);
    await sbx.kill();
    expect((await ledger.read()).sandboxes[sbx.id]!.execEnv).toBeUndefined();
  });

  it("a router in another process re-reads the references from the record", async () => {
    const p = dropper();
    const ledger = new MemoryLedger();
    const { r } = routerOn(p, ledger);
    const sbx = await r.create({ env: { PLAIN: "a", TOKEN: REF } });
    ids.push(sbx.id);
    const second = routerOn(p, ledger);
    const again = await second.r.connect(sbx.id);
    expect((await again.commands.run(`[ "$TOKEN" = '${SECRET}' ] && echo "match $PLAIN"`)).stdout.trim()).toBe("match a");
    expect(second.resolver.asked.flat()).toContain(REF);
    // Read once per process, then kept in its memory.
    await again.commands.run("true");
    expect(second.resolver.asked.length).toBe(1);
  });

  it("a provider that takes variables at create gets nothing replayed and records nothing", async () => {
    const p = dropper("taker", false);
    const { r, ledger } = routerOn(p);
    const sbx = await r.create({ env: { PLAIN: "a" } });
    ids.push(sbx.id);
    expect((await ledger.read()).sandboxes[sbx.id]!.execEnv).toBeUndefined();
    // This fake drops them, so nothing shows: proof that the router didn't add them.
    expect((await sbx.commands.run('echo "[$PLAIN]"')).stdout.trim()).toBe("[]");
  });

  it("an environment's variables reach its setup script, and the plan says variables go per command", async () => {
    const p = dropper();
    const { r } = routerOn(p);
    const plan = await r.environments.plan("setup-env");
    expect(plan.providers.find((x) => x.provider === "dropper")!.plan.env).toEqual({ via: "per-exec" });
    const sbx = await r.create({ environment: "setup-env", env: { TOKEN_LEN: "7" } });
    ids.push(sbx.id);
    expect((await sbx.files.read("greeting")).trim()).toBe("hello 7");
  });
});
