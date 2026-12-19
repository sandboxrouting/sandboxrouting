// `sbr environment …` (alias `sbr environments`): named environments from a terminal. The same
// operations as the SDK's router.environments, REST's /v1/environments and the MCP tools. Local
// writes go to the directory form (`environments/<name>.json` next to the config file, a setup
// script beside it as `<name>.setup.sh`); with SBR_ROUTER_URL they go over REST, which the server
// takes only with config environments.restWrites. docs/environments.md.

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RouterApi } from "./core/api.js";
import { SandboxRouter } from "./core/router.js";
import { SandboxRouterError } from "./core/errors.js";
import { diffEnvironments, widenings, type FieldChange } from "./core/environments/diff.js";
import { FileEnvironmentStore, loadEnvironment } from "./core/environments/store.js";
import { importFromRepo } from "./core/environments/import.js";
import type { EnvironmentPlan, EnvironmentSpec } from "./core/environments/types.js";
import type { LastCheck } from "./core/environments/checks.js";

export const ENVIRONMENT_HELP = `Environments (docs/environments.md), alias sbr environments:
  sbr environment list               every environment and its current version
  sbr environment show <name>[@version] [--json]
                                     its definition (secrets as references, never values)
  sbr environment create <name> [--from <file>] [--image <ref>] [--allow <host>]... [--preset <name>]...
                             [--setup-file <f.sh>]
                                     write environments/<name>.json (next to the config file);
                                     --allow/--preset make its network "limited" to those
  sbr environment create <name> --from repo:<path-or-github-url>[#ref]
                                     import a repository's .sandboxrouting/environment.json as a
                                     draft only (shows what it would allow; promote to use it)
  sbr environment edit <name>        open it in $EDITOR; saved only if it is valid and nobody
                                     changed it meanwhile; prints what it now allows that it didn't
  sbr environment diff <name>@<a> <name>@<b>
                                     what changed between two versions (or two environments)
  sbr environment plan <name> [--explain] [spec flags]
                                     which providers can make it, and how; --explain: every facet
                                     of every provider and its last check (same as
                                     sbr route --environment <name> --explain)
  sbr environment delete <name>      remove its definition (boxes made from it keep their version)
  sbr environment promote <name>     make a proposed draft (<name>.draft.json, from an MCP client's
                                     propose_environment_change) its definition; shows what it widens
                                     (over SBR_ROUTER_URL: the server's draft, if it takes writes)
  sbr environment switch-network <sandbox> <name>
                                     give a running box (made from an environment) another
                                     environment's network, live, where its provider can
  --environment, -E <name>           on create, run, route and job: make the box from it`;

export interface EnvironmentFlags {
  json?: boolean;
  from?: string;
  image?: string;
  allow?: string[];
  preset?: string[];
  setupFile?: string;
  explain?: boolean;
}

export interface EnvironmentIo {
  out: (v: unknown) => void;
  err: (line: string) => void;
  /** Runs the editor on a file; returns its exit status. Default: $VISUAL, $EDITOR or vi, in a shell. */
  edit?: (path: string) => number;
  /** How a repository's archive is fetched (`create --from repo:<url>`). Default: global fetch. Tests pass a local one. */
  fetch?: typeof fetch;
}

const need = (v: string | undefined, what: string): string => {
  if (!v) throw new SandboxRouterError("invalid", `missing ${what}; see sbr environment --help`);
  return v;
};

/** The local file store, when this router has one with a directory (writes then go to the directory form). */
function fileStore(router: RouterApi): FileEnvironmentStore | undefined {
  if (!(router instanceof SandboxRouter)) return undefined;
  const store = router.environmentStore;
  return store instanceof FileEnvironmentStore && store.dir ? store : undefined;
}

function defaultEditor(path: string): number {
  const editor = process.env["VISUAL"] || process.env["EDITOR"] || "vi";
  // A shell, so EDITOR="code --wait" works.
  const r = spawnSync(`${editor} '${path.replace(/'/g, `'\\''`)}'`, { shell: true, stdio: "inherit" });
  return r.status ?? 1;
}

/** A provider's last recorded check, for the CHECKED column: its date, the network facet's result, and a downgrade. */
function checkedText(c: LastCheck | undefined): string {
  if (!c) return "never";
  return `${c.checkedAt.slice(0, 10)}${c.network ? ` network ${c.network}` : ""}${c.downgraded ? " (downgraded)" : ""}`;
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** `sbr environment <sub> …`. Returns the exit code. */
export async function environmentCommand(router: RouterApi, args: string[], flags: EnvironmentFlags, io: EnvironmentIo, spec: () => Record<string, unknown> = () => ({})): Promise<number> {
  const [sub, a1, a2] = args;
  const api = router.environments;
  switch (sub) {
    case "list":
    case "ls": {
      const list = await api.list();
      if (flags.json) return io.out(list), 0;
      if (!list.length) return io.out("no environments (create one with sbr environment create <name>)"), 0;
      io.out(table([["NAME", "VERSION", "DESCRIPTION"], ...list.map((e) => [e.name, e.version, e.description ?? ""])]));
      return 0;
    }
    case "show": {
      const ref = need(a1, "environment name");
      const v = await api.get(ref);
      if (!v) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(ref)} not found`);
      if (flags.json) return io.out(v), 0;
      io.out(`${v.name}@${v.version}${v.spec.description ? `  ${v.spec.description}` : ""}`);
      const rest: Record<string, unknown> = { ...v.spec };
      delete rest["name"];
      delete rest["description"];
      io.out(JSON.stringify(rest, null, 2));
      const local = fileStore(router);
      if (local && (await local.where(v.name)) !== "config" && (await local.getDraft(v.name))) io.err(`a draft of ${v.name} waits for review: sbr environment promote ${v.name}`);
      return 0;
    }
    case "create": {
      const name = need(a1, "environment name");
      if (flags.from?.startsWith("repo:")) return importDraft(router, name, flags, io);
      const def = await definitionFromFlags(name, flags);
      const saved = await api.save(name, def, { baseVersion: null });
      const where = fileStore(router)?.dir;
      io.out(`${saved.name}@${saved.version}`);
      io.err(`created environment ${name}${where ? ` in ${join(where, `${name}.json`)}` : ""}`);
      for (const w of widenings(undefined, saved.spec)) io.err(`  allows: ${w}`);
      return 0;
    }
    case "edit":
      return edit(router, need(a1, "environment name"), io);
    case "diff": {
      const [a, b] = [need(a1, "two versions (name@a name@b)"), need(a2, "two versions (name@a name@b)")];
      const [va, vb] = await Promise.all([api.get(a), api.get(b)]);
      if (!va) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(a)} not found`);
      if (!vb) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(b)} not found`);
      const changes = diffEnvironments(va.spec, vb.spec);
      const wider = widenings(va.spec, vb.spec);
      if (flags.json) return io.out({ from: `${va.name}@${va.version}`, to: `${vb.name}@${vb.version}`, changes, widens: wider }), 0;
      io.out(`${va.name}@${va.version} → ${vb.name}@${vb.version}`);
      if (!changes.length) io.out("no differences");
      for (const c of changes) io.out(changeLine(c));
      if (wider.length) {
        io.out(`\n${vb.name}@${vb.version} allows what ${va.name}@${va.version} didn't:`);
        for (const w of wider) io.out(`  ${w}`);
      }
      return 0;
    }
    case "plan": {
      const ref = need(a1, "environment name");
      const r = await api.plan(ref, spec());
      if (flags.json) return io.out(r), 0;
      io.out(`environment ${r.name}@${r.version} · strategy ${r.route.strategy}`);
      if (flags.explain) {
        const rows = [["PROVIDER", "START", "NETWORK", "SETUP", "REPOS", "ENV", "CHECKED", "VERDICT"]];
        const order = new Map(r.route.ordered.map((e, i) => [e.provider, i + 1]));
        const sorted = [...r.providers].sort((x, y) => (order.get(x.provider) ?? 1e9) - (order.get(y.provider) ?? 1e9) || x.provider.localeCompare(y.provider));
        for (const p of sorted) {
          const n = order.get(p.provider);
          rows.push([p.provider, ...facets(p.plan), checkedText(p.lastCheck), n !== undefined ? `#${n}` : `skip: ${p.skipped ?? p.plan.problem ?? "?"}`]);
        }
        io.out(table(rows));
      } else {
        const byId = new Map(r.providers.map((p) => [p.provider, p]));
        r.route.ordered.forEach((e, i) => {
          const p = byId.get(e.provider)!;
          io.out(`${i + 1}. ${e.provider}  [${e.lane}]  ${summary(p.plan)}`);
        });
        if (!r.route.ordered.length) io.out("no provider can make this environment");
        for (const sk of r.route.skipped) io.out(`   - ${sk.provider}: ${sk.reason}`);
      }
      return r.route.ordered.length ? 0 : 1;
    }
    case "delete":
    case "rm": {
      const name = need(a1, "environment name");
      if (!(await api.delete(name))) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(name)} not found`);
      io.err(`deleted environment ${name} (boxes and jobs made from it keep their version)`);
      return 0;
    }
    case "promote": {
      const name = need(a1, "environment name");
      const draft = await api.draft(name);
      if (!draft) throw new SandboxRouterError("not_found", `environment ${name} has no draft to promote`);
      const current = await api.get(name);
      const wider = widenings(current?.spec, draft.spec);
      // Only the draft shown here: one replaced since (another proposal) is refused, not promoted unseen.
      const saved = await api.promote(name, { draft: draft.version });
      io.out(`${saved.name}@${saved.version}`);
      io.err(`promoted the draft of ${name}${current ? ` (was ${current.version})` : " (a new environment)"}`);
      for (const w of wider) io.err(`  now allows: ${w}`);
      return 0;
    }
    case "switch-network": {
      const id = need(a1, "sandbox id (sbr environment switch-network <sandbox> <environment>)");
      const ref = need(a2, "environment (sbr environment switch-network <sandbox> <environment>)");
      const r = await router.switchNetwork(id, { environment: ref });
      if (flags.json) return io.out(r), 0;
      const n = r.network;
      const allows = n.policy?.mode === "limited" ? `: ${(n.policy.allow ?? []).join(", ")}` : "";
      io.out(`${r.id} (${r.provider}): network ${n.mode}${allows}${n.enforcement === "none" ? "" : `, enforced by ${n.enforcement}`}`);
      io.err(`switched ${r.id} to the network of ${n.from ?? ref}${n.widened ? " (it now reaches more than before)" : ""}`);
      return 0;
    }
    // `check` (docs/environments-plan.md section 12) and `prepare`/`builds` (section 7) are their
    // own commands; they are dispatched here, beside these.
    default:
      io.out(ENVIRONMENT_HELP);
      return sub && sub !== "help" ? 2 : 0;
  }
}

/**
 * `create <name> --from repo:<path-or-url>`: a repository's committed definition, saved only as a
 * draft that no box can use until a person promotes it (docs/environments-plan.md, section 11).
 */
async function importDraft(router: RouterApi, name: string, flags: EnvironmentFlags, io: EnvironmentIo): Promise<number> {
  if (flags.image || flags.allow?.length || flags.preset?.length || flags.setupFile) {
    throw new SandboxRouterError("invalid", "a repository's definition is imported as it is, for review: drop --image, --allow, --preset and --setup-file (edit it after promoting)");
  }
  if (!(router instanceof SandboxRouter)) throw new SandboxRouterError("invalid", "importing from a repository saves a local draft; unset SBR_ROUTER_URL (on the hosted router, use the dashboard's Import)");
  const { spec, where } = await importFromRepo(flags.from!.slice("repo:".length), { name, ...(io.fetch ? { fetch: io.fetch } : {}) });
  const current = await router.environments.get(name);
  const draft = await router.environments.propose(name, spec);
  const local = fileStore(router);
  io.out(`${draft.name} draft ${draft.version}`);
  io.err(`imported ${where} as a draft of ${name}${local ? ` (${join(local.dir!, `${name}.draft.json`)})` : ""}: no box uses it until you promote it`);
  const wider = widenings(current?.spec, draft.spec);
  if (wider.length) io.err(current ? `it would allow what ${name}@${current.version} doesn't:` : "it would allow:");
  for (const w of wider) io.err(`  ${w}`);
  if (draft.spec.setup?.script !== undefined) io.err(`its setup script runs as root in every box made from it:\n${draft.spec.setup.script.replace(/^/gm, "  | ")}`);
  io.err(`review it (cat the draft file), then: sbr environment promote ${name}`);
  return 0;
}

/** A definition from `create`'s flags: --from as the base (paths in it read relative to it), then the rest over it. */
async function definitionFromFlags(name: string, flags: EnvironmentFlags): Promise<EnvironmentSpec> {
  let def: EnvironmentSpec = { name };
  if (flags.from) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(flags.from, "utf8"));
    } catch (err) {
      throw new SandboxRouterError("invalid", `${flags.from}: ${(err as Error).message}`);
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as { name?: unknown }).name === undefined) raw = { ...raw, name };
    def = await loadEnvironment(raw, { name, baseDir: dirname(flags.from), where: flags.from });
  }
  if (flags.image) def.image = flags.image;
  if (flags.allow?.length || flags.preset?.length) {
    const net = def.network?.mode === "limited" ? def.network : { mode: "limited" as const };
    def.network = {
      ...net,
      ...(flags.allow?.length ? { allow: [...new Set([...(net.allow ?? []), ...flags.allow])] } : {}),
      ...(flags.preset?.length ? { presets: [...new Set([...(net.presets ?? []), ...flags.preset])] } : {}),
    };
  }
  if (flags.setupFile) {
    let script: string;
    try {
      script = await readFile(flags.setupFile, "utf8");
    } catch (err) {
      throw new SandboxRouterError("invalid", `--setup-file ${flags.setupFile}: ${(err as Error).message}`);
    }
    def.setup = { ...def.setup, script };
  }
  return def;
}

/** `sbr environment edit`: the directory form in $EDITOR on a local router, the stored form over REST otherwise. */
async function edit(router: RouterApi, name: string, io: EnvironmentIo): Promise<number> {
  const editor = io.edit ?? defaultEditor;
  const local = fileStore(router);
  const tmpDir = await mkdtemp(join(tmpdir(), "sbr-env-edit-"));
  const tmp = join(tmpDir, `${name}.json`);
  let keep = false;
  try {
    let before: EnvironmentSpec;
    let base: string;
    let text: string;
    if (local) {
      const src = await local.readSource(name);
      if (!src) throw new SandboxRouterError("not_found", `environment ${name} has no file in ${local.dir} (create it with sbr environment create ${name})`);
      const cur = await router.environments.get(`${name}@${src.version}`);
      before = cur!.spec;
      base = src.version;
      text = src.text;
    } else {
      const cur = await router.environments.get(name);
      if (!cur) throw new SandboxRouterError("not_found", `environment ${JSON.stringify(name)} not found`);
      before = cur.spec;
      base = cur.version;
      const rest: Record<string, unknown> = { ...cur.spec };
      delete rest["name"];
      text = `${JSON.stringify(rest, null, 2)}\n`;
    }
    await writeFile(tmp, text);
    const status = editor(tmp);
    if (status !== 0) throw new SandboxRouterError("invalid", `the editor exited ${status}; nothing saved`);
    const edited = await readFile(tmp, "utf8");
    if (edited === text) return io.err(`no changes to ${name}`), 0;
    keep = true;
    let after: EnvironmentSpec;
    let raw: unknown;
    try {
      raw = JSON.parse(edited);
    } catch (err) {
      throw new SandboxRouterError("invalid", `${name}: ${(err as Error).message}; your edit is in ${tmp}`);
    }
    try {
      // Checked before anything is written; relative paths read from the environments directory, as they will be.
      after = local ? await loadEnvironment(raw, { name, baseDir: local.dir!, where: `${name}.json` }) : await loadEnvironment(raw, { name, baseDir: tmpDir, where: name });
    } catch (err) {
      throw new SandboxRouterError("invalid", `${(err as Error).message}; your edit is in ${tmp}`);
    }
    let saved;
    try {
      saved = local ? await local.writeSource(name, edited, { baseVersion: base }) : await router.environments.save(name, after, { baseVersion: base });
    } catch (err) {
      if (err instanceof SandboxRouterError) throw new SandboxRouterError(err.kind, `${err.message}; your edit is in ${tmp}`);
      throw err;
    }
    keep = false;
    io.out(`${saved.name}@${saved.version}`);
    io.err(`saved ${name} (was ${base})`);
    for (const w of widenings(before, after)) io.err(`  now allows: ${w}`);
    return 0;
  } finally {
    if (!keep) await rm(tmpDir, { recursive: true, force: true });
  }
}

const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v));

function changeLine(c: FieldChange): string {
  if (c.before === undefined) return `+ ${c.path}: ${show(c.after)}`;
  if (c.after === undefined) return `- ${c.path}: ${show(c.before)}`;
  return `~ ${c.path}: ${show(c.before)} → ${show(c.after)}`;
}

function facets(p: EnvironmentPlan): string[] {
  return [
    `${p.start.via}${p.start.ref ? ` ${p.start.ref}` : ""}`,
    `${p.network.mode}/${p.network.enforcement}`,
    p.setup.via === "none" ? "-" : `${p.setup.via}${p.setup.detached ? " (detached)" : ""}`,
    p.repos.via === "none" ? "-" : p.repos.via,
    p.env.via,
  ];
}

function summary(p: EnvironmentPlan): string {
  const parts = [`start ${p.start.via}${p.start.ref ? ` ${p.start.ref}` : ""}`, `network ${p.network.mode}${p.network.enforcement === "none" ? "" : ` by ${p.network.enforcement}`}`];
  if (p.setup.via !== "none") parts.push(`setup ${p.setup.via}${p.setup.detached ? "" : " (foreground)"}`);
  if (p.repos.via !== "none") parts.push(`repos by ${p.repos.via}`);
  if (p.env.via === "per-exec") parts.push("variables per command");
  return parts.join(", ");
}
