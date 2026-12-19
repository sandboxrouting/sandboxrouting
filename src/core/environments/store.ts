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
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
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
async function readRelative(baseDir: string, path: string, where: string): Promise<Buffer> {
  const full = resolve(baseDir, path);
  try {
    return await readFile(full);
  } catch (err) {
    throw invalid(`${where}: reading ${full}: ${(err as Error).message}`);
  }
}

/**
 * Turns a definition as written (config, a file, an SDK object) into the stored form: validated,
 * `setup.script: {file}` and `files: {path}` read relative to `baseDir`, the name filled in.
 * `inline`: an SDK object, which may give a secret's value.
 */
export async function loadEnvironment(raw: unknown, o: { name?: string; baseDir: string; where: string; inline?: boolean }): Promise<EnvironmentSpec> {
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
    out["setup"] = { ...setup, script: (await readRelative(o.baseDir, file, `${o.where}.setup.script`)).toString("utf8") };
  }
  if (src.files) {
    const files: Record<string, FileSpec> = {};
    for (const [to, f] of Object.entries(src.files)) {
      if ("content" in f) {
        files[to] = f;
        continue;
      }
      const bytes = await readRelative(o.baseDir, f.path, `${o.where}.files[${JSON.stringify(to)}]`);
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

function summary(v: EnvironmentVersion): EnvironmentSummary {
  return { name: v.name, version: v.version, hash: v.hash, ...(v.spec.description === undefined ? {} : { description: v.spec.description }) };
}

/** Environments held in memory, every version kept: for tests and the SDK. */
export class MemoryEnvironmentStore implements EnvironmentStore {
  private readonly current = new Map<string, EnvironmentVersion>();
  private readonly versions = new Map<string, EnvironmentVersion>();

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
export class FileEnvironmentStore implements EnvironmentStore {
  /** Versions this process used, for when there is no versions directory (or it can't be written). */
  private readonly seen = new Map<string, EnvironmentVersion>();

  constructor(private readonly o: FileEnvironmentStoreOptions = {}) {}

  /** Every definition, loaded and checked. Throws an invalid-request error naming the first problem. */
  async load(): Promise<Map<string, EnvironmentVersion>> {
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
    return out;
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
