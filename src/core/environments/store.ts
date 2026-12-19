// Where environments live. One interface, `EnvironmentStore`, with a reference (`name`, the
// current version; `name@<hash12>`, an exact version; `name@7` on the hosted router, which counts
// versions) in and an immutable version out. Locally:
//
//   config `environments.definitions`  ─┐
//   <config dir>/environments/<name>.json ┴─▶ FileEnvironmentStore ──get()──▶ $SBR_HOME/environments/versions/<hash>.json
//
// The same name in both places is an error at load, not a precedence rule. A version is the content
// hash of the stored definition (scripts and files read in), so editing a file makes a new version,
// and every version a box or job used is copied, content-addressed, to the versions directory: a job
// pinned to an old version still migrates after the file changed.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { SandboxRouterError } from "../errors.js";
import { ENVIRONMENT_NAME, environmentInlineSchema, environmentSourceSchema, environmentStoredSchema, formatIssues, parseStoredEnvironment } from "./schema.js";
import type { EnvironmentSpec, EnvironmentSummary, EnvironmentVersion, FileSpec } from "./types.js";

export interface EnvironmentStore {
  /** Every environment's current version. */
  list(): Promise<EnvironmentSummary[]>;
  /**
   * One version by reference: `name` (the current one), `name@<hash12>` (exactly that content), or
   * `name@<n>` (a counted version, on stores that count). Undefined when there is no such version.
   */
  get(ref: string): Promise<EnvironmentVersion | undefined>;
}

/**
 * A store definitions can be written to: compare-and-set saves, deletes, and drafts (proposals no
 * box can use until a person promotes them). Writes take the stored form only (scripts and files
 * inline, secrets as references): nothing a writer sends can make the router read a file.
 */
export interface WritableEnvironmentStore extends EnvironmentStore {
  /**
   * Saves `raw` as `name`'s new current version if its current version is still `baseVersion`
   * (`null`: only if there is none). A `conflict` error otherwise, naming the current version.
   */
  save(name: string, raw: unknown, opts: { baseVersion: string | null }): Promise<EnvironmentVersion>;
  /** Removes `name` (versions a box used stay resolvable); with `baseVersion`, only while it is still that version. False when there was none. */
  remove(name: string, opts?: { baseVersion?: string }): Promise<boolean>;
  /** Saves a draft of `name`, replacing any earlier one. No box can use it. */
  saveDraft(name: string, raw: unknown): Promise<EnvironmentVersion>;
  /** The draft of `name`, if there is one. */
  getDraft(name: string): Promise<EnvironmentVersion | undefined>;
  /**
   * Makes the draft `name`'s current version, then removes the draft. With `draft`, only while the
   * draft is still that one (its hash: the version a person reviewed); a conflict error otherwise,
   * so a draft replaced after the review is never promoted unseen.
   */
  promote(name: string, opts?: { draft?: string }): Promise<EnvironmentVersion>;
}

/** The guard of `promote({ draft })`: throws a conflict when the draft isn't the one reviewed. */
export function checkReviewedDraft(name: string, draft: EnvironmentVersion | undefined, reviewed: string | undefined): void {
  if (reviewed === undefined || !draft || draft.version === reviewed) return;
  throw Object.assign(new SandboxRouterError("conflict", `the draft of ${name} is now ${draft.version}, not ${reviewed} (it was replaced after you reviewed it); review it again`), { current: draft.version });
}

/** Whether a store takes writes. */
export function isWritable(store: EnvironmentStore): store is WritableEnvironmentStore {
  const s = store as Partial<WritableEnvironmentStore>;
  return typeof s.save === "function" && typeof s.remove === "function" && typeof s.saveDraft === "function" && typeof s.getDraft === "function" && typeof s.promote === "function";
}

/** A definition a writer sent, as stored: checked, named `name`. Throws invalid. */
export function parseWrite(name: string, raw: unknown, where = `environment ${name}`): EnvironmentSpec {
  if (!ENVIRONMENT_NAME.test(name)) throw invalid(`"${name}" is not an environment name (a-z, 0-9 and '-', at most 64)`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`${where}: a definition is an object`);
  const given = (raw as { name?: unknown }).name;
  if (given !== undefined && given !== name) throw invalid(`${where}: its name is ${JSON.stringify(given)}, but it is saved as "${name}"`);
  const parsed = environmentStoredSchema.safeParse({ ...raw, name });
  if (!parsed.success) throw invalid(formatIssues(parsed.error, where));
  return parsed.data as EnvironmentSpec;
}

const conflict = (name: string, current: string | undefined, base: string | null | undefined) =>
  Object.assign(
    new SandboxRouterError(
      "conflict",
      current === undefined
        ? `environment ${name} doesn't exist (any more); save it as new (no baseVersion)`
        : base === null || base === undefined
          ? `environment ${name} already exists (version ${current}); pass baseVersion ${current} to replace it`
          : `environment ${name} changed: it is at version ${current}, not ${base}; read it again and redo the change`,
    ),
    { current: current ?? null },
  );

/** Runs writes to one store one at a time in this process. */
function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** A reference split into its name and version, or undefined when it isn't one. */
export function parseEnvironmentRef(ref: string): { name: string; version?: string } | undefined {
  const at = ref.indexOf("@");
  const name = at < 0 ? ref : ref.slice(0, at);
  const version = at < 0 ? undefined : ref.slice(at + 1);
  if (!ENVIRONMENT_NAME.test(name)) return undefined;
  if (version === undefined) return { name };
  return HASH.test(version) || COUNTER.test(version) ? { name, version } : undefined;
}

/** A content version: 12 lowercase hex characters. */
export const HASH = /^[0-9a-f]{12}$/;
/** A counted version (hosted). A 12-digit number reads as a hash. */
export const COUNTER = /^[1-9][0-9]{0,8}$/;

/** JSON with object keys sorted at every depth and no undefined values: equal content, equal text. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(",")}}`;
}

/** The content hash of a stored definition: sha256 of its canonical JSON, first 12 hex characters. */
export function environmentHash(spec: EnvironmentSpec): string {
  return createHash("sha256").update(canonicalJson(spec)).digest("hex").slice(0, 12);
}

/** A definition as a content-addressed version (local stores and inline environments). */
export function contentVersion(spec: EnvironmentSpec): EnvironmentVersion {
  const hash = environmentHash(spec);
  return { name: spec.name, version: hash, hash, spec };
}

const invalid = (msg: string) => new SandboxRouterError("invalid", msg);

/** Reads a file a definition names, relative to the definition's own file. */
async function readRelative(baseDir: string, path: string, where: string, root?: string): Promise<Buffer> {
  const full = resolve(baseDir, path);
  try {
    if (root !== undefined) {
      // Inside `root` only, links followed: a definition from a repository can't read the rest of this machine.
      const [real, realRoot] = await Promise.all([realpath(full), realpath(root)]);
      if (real !== realRoot && !real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) throw invalid(`${where}: ${path} is outside the repository`);
    }
    return await readFile(full);
  } catch (err) {
    if (err instanceof SandboxRouterError) throw err;
    throw invalid(`${where}: reading ${full}: ${(err as Error).message}`);
  }
}

/**
 * Turns a definition as written (config, a file, an SDK object) into the stored form: validated,
 * `setup.script: {file}` and `files: {path}` read relative to `baseDir`, the name filled in.
 * `inline`: an SDK object, which may give a secret's value. `root`: paths may not leave this
 * directory (a definition imported from a repository).
 */
export async function loadEnvironment(raw: unknown, o: { name?: string; baseDir: string; where: string; inline?: boolean; root?: string }): Promise<EnvironmentSpec> {
  const parsed = (o.inline ? environmentInlineSchema : environmentSourceSchema).safeParse(raw);
  if (!parsed.success) throw invalid(formatIssues(parsed.error, o.where));
  const src = parsed.data;
  const name = src.name ?? o.name;
  if (!name) throw invalid(`${o.where}: an environment needs a name`);
  if (o.name !== undefined && src.name !== undefined && src.name !== o.name) {
    throw invalid(`${o.where}: its name is "${src.name}", but it is defined as "${o.name}"`);
  }
  const out: Record<string, unknown> = { ...src, name };
  const setup = src.setup;
  if (setup && typeof setup.script === "object") {
    const file = (setup.script as { file: string }).file;
    out["setup"] = { ...setup, script: (await readRelative(o.baseDir, file, `${o.where}.setup.script`, o.root)).toString("utf8") };
  }
  if (src.files) {
    const files: Record<string, FileSpec> = {};
    for (const [to, f] of Object.entries(src.files)) {
      if ("content" in f) {
        files[to] = f;
        continue;
      }
      const bytes = await readRelative(o.baseDir, f.path, `${o.where}.files[${JSON.stringify(to)}]`, o.root);
      const text = bytes.toString("utf8");
      const asText = Buffer.from(text, "utf8").equals(bytes);
      files[to] = { content: asText ? text : bytes.toString("base64"), ...(asText ? {} : { encoding: "base64" as const }), ...(f.mode === undefined ? {} : { mode: f.mode }) };
    }
    out["files"] = files;
  }
  if (o.inline) return out as unknown as EnvironmentSpec;
  const stored = environmentStoredSchema.safeParse(out);
  if (!stored.success) throw invalid(formatIssues(stored.error, o.where));
  return stored.data as EnvironmentSpec;
}

/** Writes a file whole or not at all: a temp file beside it, then a rename. */
async function atomicWrite(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, text, { mode: 0o644 });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function summary(v: EnvironmentVersion): EnvironmentSummary {
  return { name: v.name, version: v.version, hash: v.hash, ...(v.spec.description === undefined ? {} : { description: v.spec.description }) };
}

/** Environments held in memory, every version kept: for tests and the SDK. */
export class MemoryEnvironmentStore implements WritableEnvironmentStore {
  private readonly current = new Map<string, EnvironmentVersion>();
  private readonly versions = new Map<string, EnvironmentVersion>();
  private readonly drafts = new Map<string, EnvironmentVersion>();

  constructor(specs: EnvironmentSpec[] = []) {
    for (const s of specs) this.put(s);
  }

  /** Saves a definition (stored form) as the name's current version. Returns the version. */
  put(spec: EnvironmentSpec): EnvironmentVersion {
    const stored = parseStoredEnvironment(spec, `environment ${spec.name}`);
    const v = contentVersion(stored);
    this.current.set(v.name, v);
    this.versions.set(`${v.name}@${v.hash}`, v);
    return structuredClone(v);
  }

  /** Removes a name; its versions stay resolvable by hash, as a box made from one may still need them. */
  delete(name: string): boolean {
    return this.current.delete(name);
  }

  async list(): Promise<EnvironmentSummary[]> {
    return [...this.current.values()].map(summary).sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(ref: string): Promise<EnvironmentVersion | undefined> {
    const r = parseEnvironmentRef(ref);
    if (!r) return undefined;
    const v = r.version === undefined ? this.current.get(r.name) : this.versions.get(`${r.name}@${r.version}`);
    return v && structuredClone(v);
  }

  async save(name: string, raw: unknown, opts: { baseVersion: string | null }): Promise<EnvironmentVersion> {
    const spec = parseWrite(name, raw);
    const cur = this.current.get(name)?.version;
    if ((cur ?? null) !== opts.baseVersion) throw conflict(name, cur, opts.baseVersion);
    return this.put(spec);
  }

  async remove(name: string, opts: { baseVersion?: string } = {}): Promise<boolean> {
    const cur = this.current.get(name)?.version;
    if (cur !== undefined && opts.baseVersion !== undefined && cur !== opts.baseVersion) throw conflict(name, cur, opts.baseVersion);
    const deleted = this.delete(name);
    // A proposal for what was deleted goes too: a later promote must not bring it back unseen.
    if (deleted) this.drafts.delete(name);
    return deleted;
  }

  async saveDraft(name: string, raw: unknown): Promise<EnvironmentVersion> {
    const v = contentVersion(parseWrite(name, raw, `draft of environment ${name}`));
    this.drafts.set(name, v);
    return structuredClone(v);
  }

  async getDraft(name: string): Promise<EnvironmentVersion | undefined> {
    const v = this.drafts.get(name);
    return v && structuredClone(v);
  }

  async promote(name: string, opts: { draft?: string } = {}): Promise<EnvironmentVersion> {
    const d = this.drafts.get(name);
    if (!d) throw new SandboxRouterError("not_found", `environment ${name} has no draft to promote`);
    checkReviewedDraft(name, d, opts.draft);
    const v = this.put(d.spec);
    this.drafts.delete(name);
    return v;
  }
}

export interface FileEnvironmentStoreOptions {
  /** Config `environments.definitions`: name → definition as written. */
  definitions?: Record<string, unknown>;
  /** Where relative paths in `definitions` are read from: the config file's directory. Default the working directory. */
  configDir?: string;
  /** The directory of `<name>.json` files. Unset: none. A missing directory is an empty one. */
  dir?: string;
  /** Where used versions are copied (`$SBR_HOME/environments/versions`). Unset: kept in memory only. */
  versionsDir?: string;
}

/**
 * The local router's store: config definitions plus a directory of files, read on every call (no
 * cache, so an edit is seen at once), with each version used copied to `versionsDir`.
 */
export class FileEnvironmentStore implements WritableEnvironmentStore {
  /** Versions this process used, for when there is no versions directory (or it can't be written). */
  private readonly seen = new Map<string, EnvironmentVersion>();
  /** Writes from this process, one at a time (two processes writing one name at once can still race; the last rename wins). */
  private readonly writes = serial();

  constructor(private readonly o: FileEnvironmentStoreOptions = {}) {}

  /** The directory of `<name>.json` files, when there is one. */
  get dir(): string | undefined {
    return this.o.dir;
  }

  /** Where `name` is defined: `config` (environments.definitions), the path of its file, or undefined. */
  async where(name: string): Promise<string | undefined> {
    if (Object.hasOwn(this.o.definitions ?? {}, name)) return "config";
    return (await this.load({ from: true })).from.get(name);
  }

  /** Every definition, loaded and checked. Throws an invalid-request error naming the first problem. */
  async load(): Promise<Map<string, EnvironmentVersion>>;
  async load(o: { from: true }): Promise<{ versions: Map<string, EnvironmentVersion>; from: Map<string, string> }>;
  async load(o?: { from: true }): Promise<Map<string, EnvironmentVersion> | { versions: Map<string, EnvironmentVersion>; from: Map<string, string> }> {
    const out = new Map<string, EnvironmentVersion>();
    const from = new Map<string, string>();
    const configDir = this.o.configDir ?? process.cwd();
    for (const [key, raw] of Object.entries(this.o.definitions ?? {})) {
      const where = `environments.definitions.${key}`;
      if (!ENVIRONMENT_NAME.test(key)) throw invalid(`${where}: "${key}" is not an environment name (a-z, 0-9 and '-', at most 64)`);
      const spec = await loadEnvironment(raw, { name: key, baseDir: configDir, where });
      out.set(key, contentVersion(spec));
      from.set(key, "config (environments.definitions)");
    }
    const dir = this.o.dir;
    if (dir) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR") throw invalid(`reading ${dir}: ${(err as Error).message}`);
        names = [];
      }
      for (const file of names.sort()) {
        // Drafts (proposals nobody promoted yet) are not usable definitions.
        if (!file.endsWith(".json") || file.endsWith(".draft.json")) continue;
        const name = basename(file, ".json");
        const path = join(dir, file);
        if (!ENVIRONMENT_NAME.test(name)) throw invalid(`${path}: "${name}" is not an environment name (a-z, 0-9 and '-', at most 64)`);
        if (from.has(name)) throw invalid(`environment "${name}" is defined in both ${from.get(name)} and ${path}; keep one`);
        let raw: unknown;
        try {
          raw = JSON.parse(await readFile(path, "utf8"));
        } catch (err) {
          throw invalid(`${path}: ${(err as Error).message}`);
        }
        out.set(name, contentVersion(await loadEnvironment(raw, { name, baseDir: dirname(path), where: path })));
        from.set(name, path);
      }
    }
    return o?.from ? { versions: out, from } : out;
  }

  // ---------------------------------------------------------------- writes (the directory form)

  /** The directory writes go to; refuses a name defined in the config file, which is edited there. */
  private async writable(name: string): Promise<string> {
    if (!ENVIRONMENT_NAME.test(name)) throw invalid(`"${name}" is not an environment name (a-z, 0-9 and '-', at most 64)`);
    const dir = this.o.dir;
    if (!dir) throw new SandboxRouterError("unsupported", "this router has no environments directory to write definitions to");
    if (Object.hasOwn(this.o.definitions ?? {}, name)) throw invalid(`environment ${name} is defined in the config file (environments.definitions); change it there`);
    return dir;
  }

  /** `name`'s file as written (the directory form: a script may be `{file}`), and its current version. Undefined when it has none. */
  async readSource(name: string): Promise<{ path: string; text: string; version: string } | undefined> {
    const dir = await this.writable(name);
    const path = join(dir, `${name}.json`);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    const cur = (await this.load()).get(name);
    return { path, text, version: cur!.version };
  }

  /**
   * Replaces `name`'s file with `text` (the directory form, as a person edits it: relative paths
   * are read from the directory) if its current version is still `baseVersion` (`null`: only if
   * there is none). Checked before anything is written. Returns the new current version.
   */
  writeSource(name: string, text: string, opts: { baseVersion: string | null }): Promise<EnvironmentVersion> {
    return this.writes(async () => {
      const dir = await this.writable(name);
      const path = join(dir, `${name}.json`);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (err) {
        throw invalid(`${path}: ${(err as Error).message}`);
      }
      const v = contentVersion(await loadEnvironment(raw, { name, baseDir: dir, where: path }));
      const cur = (await this.load()).get(name)?.version;
      if ((cur ?? null) !== opts.baseVersion) throw conflict(name, cur, opts.baseVersion);
      await atomicWrite(path, text.endsWith("\n") ? text : `${text}\n`);
      return v;
    });
  }

  async save(name: string, raw: unknown, opts: { baseVersion: string | null }): Promise<EnvironmentVersion> {
    const spec = parseWrite(name, raw);
    return this.writes(async () => {
      const dir = await this.writable(name);
      const cur = (await this.load()).get(name)?.version;
      if ((cur ?? null) !== opts.baseVersion) throw conflict(name, cur, opts.baseVersion);
      await this.writeDefinition(dir, spec);
      return contentVersion(spec);
    });
  }

  /**
   * Writes a stored definition in the directory form: a setup script goes to `<name>.setup.sh`
   * beside it (so a review reads it as a script), referenced as `{file}`. The script first, then
   * the definition, each renamed into place, so a reader never sees a definition without its script.
   */
  private async writeDefinition(dir: string, spec: EnvironmentSpec): Promise<void> {
    await mkdir(dir, { recursive: true });
    const { name, ...rest } = spec;
    const out: Record<string, unknown> = { ...rest };
    if (spec.setup?.script !== undefined) {
      const script = `${name}.setup.sh`;
      await atomicWrite(join(dir, script), spec.setup.script);
      out["setup"] = { ...spec.setup, script: { file: script } };
    }
    await atomicWrite(join(dir, `${name}.json`), `${JSON.stringify(out, null, 2)}\n`);
    // A version without a script leaves no stale one beside it (after the definition stopped naming it).
    if (spec.setup?.script === undefined) await rm(join(dir, `${name}.setup.sh`), { force: true });
  }

  remove(name: string, opts: { baseVersion?: string } = {}): Promise<boolean> {
    return this.writes(async () => {
      const dir = await this.writable(name);
      const cur = (await this.load()).get(name)?.version;
      if (cur === undefined) return false;
      if (opts.baseVersion !== undefined && cur !== opts.baseVersion) throw conflict(name, cur, opts.baseVersion);
      const path = join(dir, `${name}.json`);
      // The script file this store wrote for it goes too; one a person named themselves stays.
      let script: string | undefined;
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as { setup?: { script?: unknown } };
        if (raw.setup?.script && typeof raw.setup.script === "object" && (raw.setup.script as { file?: unknown }).file === `${name}.setup.sh`) script = join(dir, `${name}.setup.sh`);
      } catch {
        // unreadable: the definition goes anyway
      }
      await rm(path);
      if (script) await rm(script, { force: true });
      // A proposal for what was deleted goes too: a later promote must not bring it back unseen.
      await rm(join(dir, `${name}.draft.json`), { force: true });
      return true;
    });
  }

  saveDraft(name: string, raw: unknown): Promise<EnvironmentVersion> {
    const spec = parseWrite(name, raw, `draft of environment ${name}`);
    return this.writes(async () => {
      const dir = await this.writable(name);
      await mkdir(dir, { recursive: true });
      // Drafts keep the script inline: one file, which promote turns into the directory form.
      await atomicWrite(join(dir, `${name}.draft.json`), `${JSON.stringify(spec, null, 2)}\n`);
      return contentVersion(spec);
    });
  }

  async getDraft(name: string): Promise<EnvironmentVersion | undefined> {
    const dir = await this.writable(name);
    const path = join(dir, `${name}.draft.json`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw invalid(`${path}: ${(err as Error).message}`);
    }
    return contentVersion(parseWrite(name, raw, path));
  }

  promote(name: string, opts: { draft?: string } = {}): Promise<EnvironmentVersion> {
    return this.writes(async () => {
      const draft = await this.getDraft(name);
      if (!draft) throw new SandboxRouterError("not_found", `environment ${name} has no draft to promote (${name}.draft.json)`);
      // Under the write lock: the draft promoted is the one checked here.
      checkReviewedDraft(name, draft, opts.draft);
      const dir = await this.writable(name);
      await this.writeDefinition(dir, draft.spec);
      await rm(join(dir, `${name}.draft.json`), { force: true });
      return draft;
    });
  }

  async list(): Promise<EnvironmentSummary[]> {
    return [...(await this.load()).values()].map(summary).sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(ref: string): Promise<EnvironmentVersion | undefined> {
    const r = parseEnvironmentRef(ref);
    if (!r) return undefined;
    if (r.version !== undefined && !HASH.test(r.version)) return undefined; // counted versions are the hosted store's
    const cur = (await this.load()).get(r.name);
    if (cur && (r.version === undefined || r.version === cur.hash)) {
      await this.keep(cur);
      return cur;
    }
    if (r.version === undefined) return undefined;
    const mem = this.seen.get(r.version);
    if (mem?.name === r.name) return structuredClone(mem);
    return this.readVersion(r.name, r.version);
  }

  /** Copies a version to the versions directory (once), so it stays resolvable after the definition changes. */
  private async keep(v: EnvironmentVersion): Promise<void> {
    this.seen.set(v.hash, structuredClone(v));
    const dir = this.o.versionsDir;
    if (!dir) return;
    const path = join(dir, `${v.hash}.json`);
    try {
      await readFile(path);
      return;
    } catch {
      // not there yet
    }
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, `${JSON.stringify(v.spec, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      process.emitWarning(`sandboxrouting: keeping environment ${v.name}@${v.hash} in ${dir} failed: ${(err as Error).message}`);
    }
  }

  private async readVersion(name: string, hash: string): Promise<EnvironmentVersion | undefined> {
    const dir = this.o.versionsDir;
    if (!dir) return undefined;
    const path = join(dir, `${hash}.json`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw invalid(`${path}: ${(err as Error).message}`);
    }
    const spec = parseStoredEnvironment(raw, path);
    const v = contentVersion(spec);
    // A file whose content isn't its name (edited by hand, or another environment's) is not that version.
    if (v.name !== name || v.hash !== hash) return undefined;
    this.seen.set(hash, v);
    return v;
  }
}
