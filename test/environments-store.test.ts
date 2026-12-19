// Where environments live: the schema (strict, references only), config definitions and the
// environments/ directory (one name in both is an error), content versions, and the versions
// directory that keeps an old version resolvable after the file changed.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalJson,
  createRouter,
  environmentHash,
  environmentStoreFor,
  FileEnvironmentStore,
  loadEnvironment,
  MemoryEnvironmentStore,
  MemoryLedger,
  parseConfig,
  parseEnvironmentRef,
} from "../src/index.js";

const dirs: string[] = [];
async function temp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "sbr-env-store-"));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

const msg = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected a rejection");
};

describe("schema", () => {
  it("refuses unknown keys, bad names, secret values and a timeout over its maximum", async () => {
    const load = (raw: unknown) => loadEnvironment(raw, { name: "py", baseDir: "/", where: "py" });
    expect(await msg(load({ imgae: "x" }))).toMatch(/Unrecognized key/);
    expect(await msg(loadEnvironment({}, { name: "Py", baseDir: "/", where: "x" }))).toMatch(/an environment name is 1 to 64/);
    expect(await msg(new FileEnvironmentStore({ definitions: { Py: {} } }).list())).toMatch(/not an environment name/);
    expect(await msg(load({ secrets: { K: { value: "sk-1", hosts: ["api.example.com"] } } }))).toMatch(/give a reference .*not a value/);
    expect(await msg(load({ timeoutSec: 100, maxTimeoutSec: 50 }))).toMatch(/over maxTimeoutSec/);
    expect(await msg(load({ network: { mode: "limited", allow: ["https://x.com"] } }))).toMatch(/no schemes or paths/);
    expect(await msg(load({ network: { mode: "open", allow: ["x.example.com"] } }))).toMatch(/only mean something with mode "limited"/);
    expect(await msg(load({ repos: [{ url: "https://github.com/a/b", auth: { secret: "GH" } }] }))).toMatch(/not a binding in this environment's secrets/);
    expect(await msg(load({ repos: [{ url: "https://user:pw@github.com/a/b" }] }))).toMatch(/no credentials/);
    expect(await msg(load({ metadata: { "sandboxrouting.x": "1" } }))).toMatch(/router's own namespace/);
    expect(await msg(load({ name: "other" }))).toMatch(/its name is "other", but it is defined as "py"/);
    // An SDK caller's inline environment may give a value.
    await expect(loadEnvironment({ name: "py", secrets: { K: { value: "sk-1", hosts: ["api.example.com"] } } }, { baseDir: "/", where: "e", inline: true })).resolves.toMatchObject({ name: "py" });
  });

  it("config parses environments with defaults, and refuses a bad definition at load", () => {
    const c = parseConfig({});
    expect(c.environments).toMatchObject({ definitions: {}, maxBuildAttempts: 3, maxPreparedPerProvider: 20, restWrites: false, mcp: { mayUse: ["*"], mayPropose: false } });
    expect(c.environments.default).toBeUndefined();
    expect(() => parseConfig({ environments: { definitions: { py: { cpu: -1 } } } })).toThrow();
    expect(() => parseConfig({ environments: { definitions: { Bad_Name: {} } } })).toThrow(/not an environment name/);
    expect(() => parseConfig({ environments: { bogus: 1 } })).toThrow();
  });
});

describe("refs and hashes", () => {
  it("parses name, name@hash12 and name@counter", () => {
    expect(parseEnvironmentRef("py")).toEqual({ name: "py" });
    expect(parseEnvironmentRef("py@3f2c9a1e7b4d")).toEqual({ name: "py", version: "3f2c9a1e7b4d" });
    expect(parseEnvironmentRef("py@7")).toEqual({ name: "py", version: "7" });
    expect(parseEnvironmentRef("py@latest")).toBeUndefined();
    expect(parseEnvironmentRef("Py")).toBeUndefined();
  });
  it("hashes canonical JSON: key order doesn't matter, content does", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
    const a = environmentHash({ name: "py", cpu: 2, env: { A: "1", B: "2" } });
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(environmentHash({ env: { B: "2", A: "1" }, cpu: 2, name: "py" })).toBe(a);
    expect(environmentHash({ name: "py", cpu: 3, env: { A: "1", B: "2" } })).not.toBe(a);
  });
});

describe("FileEnvironmentStore", () => {
  it("loads config definitions and the directory form, with scripts and files read in", async () => {
    const root = await temp();
    const dir = join(root, "environments");
    await mkdir(dir);
    await writeFile(join(dir, "python-ci.json"), JSON.stringify({ description: "py", setup: { script: { file: "python-ci.setup.sh" } }, files: { "cfg/a.txt": { path: "a.txt", mode: 0o600 } } }));
    await writeFile(join(dir, "python-ci.setup.sh"), "pip install -r requirements.txt\n");
    await writeFile(join(dir, "a.txt"), "hello");
    await writeFile(join(dir, "python-ci.draft.json"), "{ not even json");
    await writeFile(join(dir, "notes.md"), "ignored");
    const store = new FileEnvironmentStore({ definitions: { small: { cpu: 1 } }, configDir: root, dir, versionsDir: join(root, "versions") });
    const list = await store.list();
    expect(list.map((e) => e.name)).toEqual(["python-ci", "small"]);
    expect(list[0]).toMatchObject({ description: "py" });
    const v = (await store.get("python-ci"))!;
    expect(v.version).toBe(v.hash);
    expect(v.spec.setup?.script).toBe("pip install -r requirements.txt\n");
    expect(v.spec.files?.["cfg/a.txt"]).toEqual({ content: "hello", mode: 0o600 });
    // Binary content travels as base64.
    await writeFile(join(dir, "a.txt"), Buffer.from([0xff, 0x00, 0xfe]));
    const bin = (await store.get("python-ci"))!;
    expect(bin.spec.files?.["cfg/a.txt"]).toEqual({ content: Buffer.from([0xff, 0x00, 0xfe]).toString("base64"), encoding: "base64", mode: 0o600 });
    expect(bin.hash).not.toBe(v.hash);
  });

  it("the same name in config and the directory is an error at load", async () => {
    const root = await temp();
    const dir = join(root, "environments");
    await mkdir(dir);
    await writeFile(join(dir, "py.json"), "{}");
    const store = new FileEnvironmentStore({ definitions: { py: {} }, dir });
    expect(await msg(store.list())).toMatch(/environment "py" is defined in both config \(environments\.definitions\) and .*py\.json; keep one/);
  });

  it("a file whose name isn't an environment name, or that doesn't parse, is an error", async () => {
    const root = await temp();
    await writeFile(join(root, "Bad.json"), "{}");
    expect(await msg(new FileEnvironmentStore({ dir: root }).list())).toMatch(/not an environment name/);
    await rm(join(root, "Bad.json"));
    await writeFile(join(root, "py.json"), "{ nope");
    expect(await msg(new FileEnvironmentStore({ dir: root }).list())).toMatch(/py\.json/);
  });

  it("copies each version used, so an old one stays resolvable after the file changes", async () => {
    const root = await temp();
    const dir = join(root, "environments");
    const versions = join(root, "home", "environments", "versions");
    await mkdir(dir);
    await writeFile(join(dir, "py.json"), JSON.stringify({ cpu: 1 }));
    const store = new FileEnvironmentStore({ dir, versionsDir: versions });
    const v1 = (await store.get("py"))!;
    expect(await readdir(versions)).toEqual([`${v1.hash}.json`]);
    await writeFile(join(dir, "py.json"), JSON.stringify({ cpu: 2 }));
    const v2 = (await store.get("py"))!;
    expect(v2.hash).not.toBe(v1.hash);
    // A fresh store (another process) still finds v1 by hash, from the versions directory.
    const fresh = new FileEnvironmentStore({ dir, versionsDir: versions });
    expect((await fresh.get(`py@${v1.hash}`))?.spec.cpu).toBe(1);
    expect((await fresh.get(`py@${v2.hash}`))?.spec.cpu).toBe(2);
    expect(await fresh.get("py@000000000000")).toBeUndefined();
    // Another name's hash isn't this name's version; counted versions are the hosted store's.
    expect(await fresh.get(`other@${v1.hash}`)).toBeUndefined();
    expect(await fresh.get("py@7")).toBeUndefined();
    expect(JSON.parse(await readFile(join(versions, `${v1.hash}.json`), "utf8"))).toEqual({ name: "py", cpu: 1 });
  });

  it("environmentStoreFor puts the directory next to the config file", async () => {
    const root = await temp();
    await mkdir(join(root, "environments"));
    await writeFile(join(root, "environments", "py.json"), "{}");
    const store = environmentStoreFor(parseConfig({}), join(root, "sandboxrouting.json"), join(root, "home"));
    expect((await store.list()).map((e) => e.name)).toEqual(["py"]);
    const rel = environmentStoreFor(parseConfig({ environments: { dir: "envs" } }), join(root, "sandboxrouting.json"), join(root, "home"));
    expect(await rel.list()).toEqual([]);
  });

  it("createRouter reads the directory next to its config file", async () => {
    const root = await temp();
    await writeFile(join(root, "sandboxrouting.json"), JSON.stringify({ environments: { definitions: { inline: {} } } }));
    await mkdir(join(root, "environments"));
    await writeFile(join(root, "environments", "py.json"), "{}");
    const router = await createRouter({ env: { SBR_CONFIG: join(root, "sandboxrouting.json"), SBR_HOME: join(root, "home") }, providers: [], ledger: new MemoryLedger() });
    expect((await router.environments.list()).map((e) => e.name)).toEqual(["inline", "py"]);
  });
});

describe("MemoryEnvironmentStore", () => {
  it("keeps every version; a deleted name's versions stay resolvable by hash", async () => {
    const store = new MemoryEnvironmentStore();
    const v1 = store.put({ name: "py", cpu: 1 });
    const v2 = store.put({ name: "py", cpu: 2 });
    expect((await store.get("py"))?.hash).toBe(v2.hash);
    expect((await store.get(`py@${v1.hash}`))?.spec.cpu).toBe(1);
    store.delete("py");
    expect(await store.get("py")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    expect((await store.get(`py@${v2.hash}`))?.spec.cpu).toBe(2);
    expect(() => store.put({ name: "py", secrets: { K: { value: "x", hosts: ["a.example.com"] } } })).toThrow(/not a value/);
  });
});
