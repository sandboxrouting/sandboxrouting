// The environment editor's form over a definition (docs/environments.md). The form edits the
// fields a person sets by hand; saving writes them into the definition as it was loaded, so fields
// it doesn't show (envFrom, metadata, locked, setup.network…) are kept as they are. Pure, so it is
// tested without a browser. back checks every definition again with the router's schema; this
// checks first so each mistake shows next to its field.
//
// The diff is back's own (back/src/environment-diff.ts), the code that writes it to the
// environment's history; the "what this version allows that the last didn't" summary is the
// router's own (src/core/environments/widen.ts), which back writes to the history too and every
// router surface (CLI, MCP, REST promote) shows.

import { specChanges, type SpecChange } from "@sandboxrouting/back/environment-diff";
// The router's own parser for network destinations (pure, imports nothing), so the form refuses
// exactly what the router's schema would. Extensionless: the bundler resolves it to the .ts source.
import { coveredBy, parseNetworkEntry } from "../../src/core/environments/entries";
// The router's widening summary (imports nothing at run time), with the same destination reading.
import { wideningsWith } from "../../src/core/environments/widen";

export { specChanges, type SpecChange };
/** What `after` allows that `before` didn't: the router's own summary, as back's history records it. */
export const widening = wideningsWith({ parse: parseNetworkEntry, coveredBy });

export type Spec = Record<string, unknown>;

/** Network presets (named host lists the router expands when it merges). */
export const NETWORK_PRESETS = [
  { id: "package-managers", label: "Package managers (all below but GitHub)" },
  { id: "npm", label: "npm" },
  { id: "pypi", label: "PyPI" },
  { id: "crates", label: "crates.io" },
  { id: "go", label: "Go modules" },
  { id: "maven", label: "Maven / Gradle" },
  { id: "rubygems", label: "RubyGems" },
  { id: "apt", label: "apt / apk mirrors" },
  { id: "github", label: "GitHub" },
  { id: "containers", label: "Container registries" },
  { id: "llm-apis", label: "LLM APIs" },
] as const;

/** Services a brokered secret can be bound to by name (the router's secret presets). */
export const SECRET_PRESETS = ["openai", "anthropic", "groq", "huggingface", "gemini", "github"] as const;
export const ISOLATIONS = ["container", "gvisor", "microvm", "vm"] as const;
export const PROTECTIONS = ["injected", "brokered", "sealed", "native"] as const;
export const ENFORCEMENTS = ["provider", "router", "advisory"] as const;

export const ENVIRONMENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** op://vault/item/field (or deeper: item/section/field). */
const OP_REF = /^op:\/\/[^/\s]+\/[^/\s]+\/[^/\s].*$/;
const REF = /^[A-Za-z0-9._/-]+$/;

export interface Pair {
  key: string;
  value: string;
}
export interface TemplateRow {
  provider: string;
  ref: string;
}
export interface SecretRow {
  name: string;
  ref: string;
  /** "" for none: then `hosts`. */
  preset: string;
  /** Comma-separated. */
  hosts: string;
}
export interface RepoRow {
  url: string;
  ref: string;
  path: string;
  via: "" | "archive" | "git";
  /** The secret binding a private repository is fetched with, "" for none. */
  auth: string;
  /**
   * Which repository of the loaded definition this row came from (its index), so the fields the
   * form doesn't show (depth, bake) stay with it; undefined for a row added here.
   */
  from?: number;
}
export interface FileRow {
  path: string;
  content: string;
  /** Octal as typed, e.g. "0755"; "" for the default. */
  mode: string;
  /** A binary file loaded from a definition: kept as is, not editable here. */
  base64: boolean;
}

export interface EnvironmentForm {
  description: string;
  image: string;
  templates: TemplateRow[];
  cpu: string;
  memoryMiB: string;
  timeoutSec: string;
  maxTimeoutSec: string;
  execTimeoutSec: string;
  env: Pair[];
  secrets: SecretRow[];
  network: {
    mode: "open" | "limited" | "none";
    presets: string[];
    /** One destination per line. */
    allow: string;
    deny: string;
    minEnforcement: "" | (typeof ENFORCEMENTS)[number];
    /** limited only: names may be resolved with any DNS server. */
    dns: boolean;
  };
  repos: RepoRow[];
  files: FileRow[];
  setup: { script: string; asRoot: boolean; cwd: string; timeoutSec: string; ready: string; readyTimeoutSec: string };
  minIsolation: "" | (typeof ISOLATIONS)[number];
  minSecretProtection: "" | (typeof PROTECTIONS)[number];
  /** Comma-separated provider ids. */
  providers: string;
  exclude: string;
}

const obj = (v: unknown): Spec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Spec) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? String(v) : "");
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | "" => (typeof v === "string" && (all as readonly string[]).includes(v) ? (v as T) : "");

export function emptyForm(): EnvironmentForm {
  return formFromSpec({});
}

export function formFromSpec(spec: Spec): EnvironmentForm {
  const net = obj(spec["network"]);
  const setup = obj(spec["setup"]);
  const ready = obj(setup["ready"]);
  const mode = net["mode"] === "limited" || net["mode"] === "none" ? net["mode"] : "open";
  return {
    description: str(spec["description"]),
    image: str(spec["image"]),
    templates: Object.entries(obj(spec["template"])).map(([provider, ref]) => ({ provider, ref: str(ref) })),
    cpu: num(spec["cpu"]),
    memoryMiB: num(spec["memoryMiB"]),
    timeoutSec: num(spec["timeoutSec"]),
    maxTimeoutSec: num(spec["maxTimeoutSec"]),
    execTimeoutSec: num(spec["execTimeoutSec"]),
    env: Object.entries(obj(spec["env"])).map(([key, value]) => ({ key, value: str(value) })),
    secrets: Object.entries(obj(spec["secrets"])).map(([name, b]) => {
      const binding = obj(b);
      return { name, ref: str(binding["ref"]), preset: str(binding["preset"]), hosts: strs(binding["hosts"]).join(", ") };
    }),
    network: {
      mode,
      presets: strs(net["presets"]),
      allow: strs(net["allow"]).join("\n"),
      deny: strs(net["deny"]).join("\n"),
      minEnforcement: oneOf(net["minEnforcement"], ENFORCEMENTS),
      dns: net["dns"] !== false,
    },
    repos: (Array.isArray(spec["repos"]) ? spec["repos"] : []).map((r, i) => {
      const repo = obj(r);
      return { url: str(repo["url"]), ref: str(repo["ref"]), path: str(repo["path"]), via: oneOf(repo["via"], ["archive", "git"] as const), auth: str(obj(repo["auth"])["secret"]), from: i };
    }),
    files: Object.entries(obj(spec["files"])).map(([path, f]) => {
      const file = obj(f);
      // Four octal digits, so 0 is "0000" (not "00", which the mode field would refuse).
      return { path, content: str(file["content"]), mode: typeof file["mode"] === "number" ? file["mode"].toString(8).padStart(4, "0") : "", base64: file["encoding"] === "base64" };
    }),
    setup: {
      script: str(setup["script"]),
      asRoot: setup["asRoot"] !== false,
      cwd: str(setup["cwd"]),
      timeoutSec: num(setup["timeoutSec"]),
      ready: str(ready["command"]),
      readyTimeoutSec: num(ready["timeoutSec"]),
    },
    minIsolation: oneOf(spec["minIsolation"], ISOLATIONS),
    minSecretProtection: oneOf(spec["minSecretProtection"], PROTECTIONS),
    providers: strs(spec["providers"]).join(", "),
    exclude: strs(spec["exclude"]).join(", "),
  };
}

/** A problem with one field. `field` names where to show it: `cpu`, `env.2.key`, `network.allow.3`… */
export interface FieldError {
  field: string;
  message: string;
}

export type Built = { ok: true; spec: Spec } | { ok: false; errors: FieldError[] };

/** Why a destination isn't one (the router's own parser), or undefined. */
export function destinationProblem(entry: string): string | undefined {
  const out = parseNetworkEntry(entry);
  return typeof out === "string" ? out : undefined;
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
const list = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** The loaded definition with the form's fields written in, or every problem found. */
export function specFromForm(base: Spec, form: EnvironmentForm): Built {
  const out: Spec = structuredClone(base);
  const errors: FieldError[] = [];
  const err = (field: string, message: string) => errors.push({ field, message });
  const set = (key: string, value: unknown) => {
    if (value === undefined) delete out[key];
    else out[key] = value;
  };

  set("description", form.description.trim() || undefined);
  set("image", form.image.trim() || undefined);

  const templates: Record<string, string> = {};
  form.templates.forEach((t, i) => {
    const provider = t.provider.trim();
    const ref = t.ref.trim();
    if (!provider && !ref) return;
    if (!PROVIDER.test(provider)) err(`templates.${i}.provider`, "A provider id, such as e2b.");
    else if (provider in templates) err(`templates.${i}.provider`, `${provider} has a template already.`);
    if (!ref) err(`templates.${i}.ref`, "The template, snapshot or blueprint to start from.");
    templates[provider] = ref;
  });
  set("template", Object.keys(templates).length ? templates : undefined);

  const number = (field: keyof EnvironmentForm & string, text: string, o: { int: boolean }) => {
    const t = text.trim();
    if (!t) return undefined;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0 || (o.int && !Number.isInteger(n))) {
      err(field, o.int ? "A whole number above 0." : "A number above 0.");
      return undefined;
    }
    return n;
  };
  set("cpu", number("cpu", form.cpu, { int: false }));
  set("memoryMiB", number("memoryMiB", form.memoryMiB, { int: true }));
  const timeout = number("timeoutSec", form.timeoutSec, { int: true });
  const maxTimeout = number("maxTimeoutSec", form.maxTimeoutSec, { int: true });
  set("timeoutSec", timeout);
  set("maxTimeoutSec", maxTimeout);
  if (timeout !== undefined && maxTimeout !== undefined && timeout > maxTimeout) err("timeoutSec", `Over the longest a request may ask for (${maxTimeout}s).`);
  set("execTimeoutSec", number("execTimeoutSec", form.execTimeoutSec, { int: false }));

  const env: Record<string, string> = {};
  form.env.forEach((p, i) => {
    const key = p.key.trim();
    if (!key && !p.value) return;
    if (!VARIABLE.test(key)) err(`env.${i}.key`, "A variable name: letters, digits and _, not starting with a digit.");
    else if (key in env) err(`env.${i}.key`, `${key} is set twice.`);
    if (p.value.startsWith("op://") && !OP_REF.test(p.value)) err(`env.${i}.value`, "A 1Password reference is op://vault/item/field.");
    env[key] = p.value;
  });
  set("env", Object.keys(env).length ? env : undefined);

  const secrets: Record<string, Spec> = {};
  const baseSecrets = obj(base["secrets"]);
  form.secrets.forEach((s, i) => {
    const name = s.name.trim();
    if (!name && !s.ref.trim()) return;
    if (!VARIABLE.test(name)) err(`secrets.${i}.name`, "The variable the box sees: letters, digits and _.");
    else if (name in secrets) err(`secrets.${i}.name`, `${name} is bound twice.`);
    else if (name in env) err(`secrets.${i}.name`, `${name} is also a variable above; give it once.`);
    if (!OP_REF.test(s.ref.trim())) err(`secrets.${i}.ref`, "A 1Password reference, op://vault/item/field: environments hold references, never values.");
    const hosts = list(s.hosts);
    hosts.forEach((h) => {
      const problem = destinationProblem(h);
      if (problem) err(`secrets.${i}.hosts`, problem);
    });
    if (!s.preset && !hosts.length) err(`secrets.${i}.preset`, "Pick the service it is for, or the hosts it may be sent to.");
    // Keep what the form doesn't show (header, format, base URL) for a binding that was there.
    const kept = { ...obj(baseSecrets[name]) };
    delete kept["value"];
    secrets[name] = { ...kept, ref: s.ref.trim(), ...(s.preset ? { preset: s.preset } : {}), ...(hosts.length ? { hosts } : {}) };
    if (!s.preset) delete secrets[name]!["preset"];
    if (!hosts.length) delete secrets[name]!["hosts"];
  });
  set("secrets", Object.keys(secrets).length ? secrets : undefined);

  const n = form.network;
  const allow = lines(n.allow);
  const deny = lines(n.deny);
  allow.forEach((a, i) => {
    const problem = destinationProblem(a);
    if (problem) err(`network.allow.${i}`, problem);
  });
  deny.forEach((d, i) => {
    const problem = destinationProblem(d);
    if (problem) err(`network.deny.${i}`, problem);
  });
  if (n.mode !== "limited" && (allow.length || n.presets.length)) err("network.mode", 'Hosts and presets only mean something with "Limited".');
  // Keys the form doesn't own stay as loaded; the ones it owns are written from the form. A field
  // the form hides for this mode (DNS outside "Limited", refused hosts with "None") keeps its
  // loaded value while the mode is the loaded one, and is dropped when the person changes mode.
  const baseNet = obj(base["network"]);
  const sameMode = (baseNet["mode"] ?? "open") === n.mode;
  const network: Spec = { ...baseNet, mode: n.mode };
  for (const k of ["allow", "presets", "deny", "minEnforcement", "dns"]) delete network[k];
  if (n.mode === "limited") {
    if (allow.length) network["allow"] = allow;
    if (n.presets.length) network["presets"] = [...n.presets];
  }
  if (deny.length && (n.mode !== "none" || sameMode)) network["deny"] = deny;
  // The weakest enforcement applies in every mode: what enforces "None", or an open network's refusals.
  if (n.minEnforcement) network["minEnforcement"] = n.minEnforcement;
  if (n.mode === "limited" ? !n.dns || (sameMode && baseNet["dns"] === true) : sameMode && typeof baseNet["dns"] === "boolean") {
    network["dns"] = n.mode === "limited" ? n.dns : baseNet["dns"];
  }
  // No policy at all means open: write one only when it says something.
  // (An explicit open policy, as loaded, stays.)
  set("network", n.mode === "open" && Object.keys(network).length === 1 && !(sameMode && base["network"] !== undefined) ? undefined : network);

  const secretNames = new Set(Object.keys(secrets));
  const repos: Spec[] = [];
  const paths = new Set<string>();
  const baseRepos = Array.isArray(base["repos"]) ? base["repos"] : [];
  form.repos.forEach((r, i) => {
    const url = r.url.trim();
    if (!url && !r.ref && !r.path) return;
    let ok = false;
    try {
      const u = new URL(url);
      ok = u.protocol === "https:" && !u.username && !u.password;
    } catch {
      ok = false;
    }
    if (!ok) err(`repos.${i}.url`, "An https:// URL with no credentials in it (a private repository takes a secret below).");
    const ref = r.ref.trim();
    if (ref && (!REF.test(ref) || ref.startsWith("-") || ref.includes(".."))) err(`repos.${i}.ref`, "A branch, tag or commit id.");
    const path = r.path.trim();
    if (path.split("/").includes("..")) err(`repos.${i}.path`, "A path in the box may not contain ..");
    const dest = path || url.replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "") || "repo";
    if (paths.has(dest)) err(`repos.${i}.path`, `Another repository goes to ${dest}; give one a path.`);
    paths.add(dest);
    if (r.auth && !secretNames.has(r.auth)) err(`repos.${i}.auth`, `${r.auth} isn't one of the secrets above.`);
    // The loaded repository this row came from (by position when loaded, not by URL: two may share one).
    const kept = r.from === undefined ? {} : obj(baseRepos[r.from]);
    repos.push({
      ...(kept["depth"] === undefined ? {} : { depth: kept["depth"] }),
      ...(kept["bake"] === undefined ? {} : { bake: kept["bake"] }),
      url,
      ...(ref ? { ref } : {}),
      ...(path ? { path } : {}),
      ...(r.via ? { via: r.via } : {}),
      ...(r.auth ? { auth: { secret: r.auth } } : {}),
    });
  });
  set("repos", repos.length ? repos : undefined);

  const files: Record<string, Spec> = {};
  const baseFiles = obj(base["files"]);
  form.files.forEach((f, i) => {
    const path = f.path.trim();
    if (!path && !f.content) return;
    if (!path) err(`files.${i}.path`, "Where the file goes in the box (relative paths are under $HOME).");
    else if (path in files) err(`files.${i}.path`, `${path} is given twice.`);
    let mode: number | undefined;
    if (f.mode.trim()) {
      if (!/^0?[0-7]{3,4}$/.test(f.mode.trim())) err(`files.${i}.mode`, "An octal mode, such as 0644 or 0755.");
      else mode = parseInt(f.mode.trim(), 8);
    }
    // An explicit "utf8" (the default) stays as loaded, so a save without edits changes nothing.
    const encoding = f.base64 ? "base64" : obj(baseFiles[path])["encoding"] === "utf8" ? "utf8" : undefined;
    files[path] = { content: f.content, ...(encoding ? { encoding } : {}), ...(mode === undefined ? {} : { mode }) };
  });
  set("files", Object.keys(files).length ? files : undefined);

  const baseSetup = obj(base["setup"]);
  const setup: Spec = { ...baseSetup };
  const st = form.setup;
  const put = (key: string, v: unknown) => {
    if (v === undefined || v === "") delete setup[key];
    else setup[key] = v;
  };
  put("script", st.script.trim() ? st.script : undefined);
  // An explicit true (the default) stays as loaded.
  put("asRoot", st.asRoot ? (baseSetup["asRoot"] === true ? true : undefined) : false);
  put("cwd", st.cwd.trim() || undefined);
  const setupTimeout = st.timeoutSec.trim();
  if (setupTimeout && !(Number.isInteger(Number(setupTimeout)) && Number(setupTimeout) > 0 && Number(setupTimeout) <= 86_400)) err("setup.timeoutSec", "Whole seconds, 1 to 86400.");
  put("timeoutSec", setupTimeout ? Number(setupTimeout) : undefined);
  const readyTimeout = st.readyTimeoutSec.trim();
  if (readyTimeout && !(Number(readyTimeout) > 0 && Number(readyTimeout) <= 86_400)) err("setup.readyTimeoutSec", "Seconds, above 0 and at most 86400.");
  if (readyTimeout && !st.ready.trim()) err("setup.ready", "A command that exits 0 once the box is ready.");
  if (st.ready.trim()) {
    const kept = obj(baseSetup["ready"]);
    setup["ready"] = { ...kept, command: st.ready.trim(), ...(readyTimeout ? { timeoutSec: Number(readyTimeout) } : {}) };
    if (!readyTimeout) delete (setup["ready"] as Spec)["timeoutSec"];
  } else delete setup["ready"];
  set("setup", Object.keys(setup).length ? setup : undefined);

  set("minIsolation", form.minIsolation || undefined);
  set("minSecretProtection", form.minSecretProtection || undefined);
  for (const key of ["providers", "exclude"] as const) {
    const ids = list(form[key]);
    ids.forEach((id) => {
      if (!PROVIDER.test(id)) err(key, `"${id}" isn't a provider id.`);
    });
    set(key, ids.length ? [...new Set(ids)] : undefined);
  }

  return errors.length ? { ok: false, errors } : { ok: true, spec: out };
}

/** The first error for a field, for showing next to it. */
export const errorFor = (errors: FieldError[], field: string) => errors.find((e) => e.field === field)?.message;
/** Every error under a field (`network.allow` finds `network.allow.0`, `network.allow.3`…). */
export const errorsUnder = (errors: FieldError[], prefix: string) => errors.filter((e) => e.field === prefix || e.field.startsWith(`${prefix}.`));

/**
 * A router key's allow list as typed (comma- or space-separated names and globs; `*` every one), or
 * what is wrong with it. Empty means none.
 */
export function parseGlobs(text: string): { ok: true; globs: string[] } | { ok: false; message: string } {
  const globs = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  const bad = globs.find((g) => !/^[a-z0-9*?-]{1,64}$/.test(g));
  if (bad) return { ok: false, message: `"${bad}" isn't an environment name or glob (a-z, 0-9, -, * and ?).` };
  if (globs.length > 100) return { ok: false, message: "At most 100 names or globs." };
  return { ok: true, globs };
}

/** A short readable value for a diff cell. */
export function showValue(v: unknown): string {
  if (v === undefined) return "—";
  if (typeof v === "string") return v.length > 200 ? `${v.slice(0, 200)}…` : v;
  const text = JSON.stringify(v);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
