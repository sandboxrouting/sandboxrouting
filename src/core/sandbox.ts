// The handle callers hold. Same shape whatever provider is behind it, modelled on the
// SDK shape most providers share: `sandbox.commands.run`, `sandbox.files.*`, `getUrl`,
// `setTimeout`, `kill`. Where an adapter lacks a native call, it falls back to exec.

import type { ExecOptions, ExecResult, FileInfo, ProviderAdapter, ProviderContext } from "./types.js";
import type { SandboxRouter, SandboxView } from "./router.js";
import { classify, SandboxRouterError, type RouteAttempt } from "./errors.js";
import type { SandboxHandle } from "./api.js";
import { hasSecretRefs } from "./secrets/index.js";
import type { EnvironmentRecord } from "./environments/types.js";

export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const UNSUPPORTED = Symbol("unsupported");
const WRITE_CHUNK = 48 * 1024; // base64 bytes per exec call; keeps argv well under limits

export class Sandbox implements SandboxHandle {
  readonly commands: { run: (command: string, opts?: ExecOptions) => Promise<ExecResult> };
  readonly files: {
    read: (path: string) => Promise<string>;
    readBytes: (path: string) => Promise<Uint8Array>;
    write: (path: string, content: string | Uint8Array) => Promise<void>;
    list: (path?: string) => Promise<FileInfo[]>;
  };

  /**
   * What `connect` found wrong with the box, that doesn't stop it working: for now, variables that
   * carry its broker grant which couldn't be rebuilt in this process (docs/brokered-secrets.md, "Reconnecting").
   */
  readonly warnings: string[] = [];

  constructor(
    private readonly router: SandboxRouter,
    /** Router id (`sbr_…`): what you pass to `connect`, the CLI, REST and MCP. */
    readonly id: string,
    readonly provider: string,
    readonly providerSandboxId: string,
    /** How the router picked this provider: every provider tried or skipped, and why. */
    readonly route: RouteAttempt[],
    /** True when a create returned the sandbox its idempotency key had already made. */
    readonly reused = false,
    /** The environment it was made from (name, version, start, network) and how its bring-up went. */
    readonly environment?: EnvironmentRecord,
  ) {
    this.commands = { run: (c, o) => this.run(c, o) };
    this.files = {
      read: async (p) => new TextDecoder().decode(await this.readBytes(p)),
      readBytes: (p) => this.readBytes(p),
      write: (p, c) => this.write(p, typeof c === "string" ? new TextEncoder().encode(c) : c),
      list: (p = ".") => this.list(p),
    };
  }

  private get adapter(): ProviderAdapter {
    return this.router.adapter(this.provider);
  }

  /** The provider's context, with references in its variables resolved. */
  private ctx(): Promise<ProviderContext> {
    return this.router.contextFor(this.adapter);
  }

  /**
   * Runs a provider call. A "not found" from a call on the box means the sandbox is gone, which
   * the ledger records. From a file call it may only mean the file is missing, so ask the box.
   */
  private async call<T>(fn: () => Promise<T>, on: "box" | "file" = "box"): Promise<T> {
    try {
      return await fn();
    } catch (raw) {
      const err = classify(raw, this.provider);
      if (err.kind === "not_found" && on === "file") {
        // The probe is a box call: it records the box as gone only if the box says not found.
        await this.raw("true").catch(() => undefined);
      } else if (err.kind === "not_found") {
        await this.router.markGone(this.id).catch(() => undefined);
      } else if (err.kind === "quota" || err.kind === "rate_limit" || err.kind === "auth") {
        await this.router.markFromError(this.provider, err);
      }
      throw err;
    }
  }

  /** Runs a native file call; an adapter throwing `unsupported` asks for the exec fallback. */
  private async native<T>(fn: () => Promise<T>): Promise<T | typeof UNSUPPORTED> {
    try {
      return await this.call(fn, "file");
    } catch (err) {
      if (err instanceof SandboxRouterError && err.kind === "unsupported") return UNSUPPORTED;
      throw err;
    }
  }

  async info(): Promise<SandboxView | undefined> {
    return this.router.get(this.id);
  }

  /**
   * Runs a command. References in `opts.env` are resolved first (and checked against
   * `secrets.onepassword.allow`); values resolved anywhere in this router are masked in its output.
   */
  async run(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const s = this.router.secrets;
    const env = hasSecretRefs(opts.env) ? await s.callerEnv(opts.env) : opts.env;
    const masked: ExecOptions = { ...opts, env, onStdout: s.maskStream(opts.onStdout), onStderr: s.maskStream(opts.onStderr) };
    return s.maskResult(await this.raw(command, masked));
  }

  /**
   * Runs a command as given, output unmasked: the router's own file fallbacks. On a provider that
   * takes no variables at create, the create's variables go with every command (the command's own win).
   */
  private async raw(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const replay = await this.router.execEnvFor(this.id, this.provider);
    const withEnv = replay && Object.keys(replay).length ? { ...opts, env: { ...replay, ...opts.env } } : opts;
    return this.call(async () => this.adapter.exec(this.providerSandboxId, command, withEnv, await this.ctx()));
  }

  private async readBytes(path: string): Promise<Uint8Array> {
    const a = this.adapter;
    if (a.readFile) {
      const native = await this.native(async () => a.readFile!(this.providerSandboxId, path, await this.ctx()));
      if (native !== UNSUPPORTED) return native;
    }
    // Check first: in a pipeline the exit status is tr's, which would hide a missing file.
    const q = shellQuote(path);
    const r = await this.raw(`[ -f ${q} ] && [ -r ${q} ] || { echo "no such file: ${path.replace(/[`"$\\]/g, "")}" >&2; exit 1; }; base64 < ${q} | tr -d '\\n'`);
    if (r.exitCode !== 0) throw new SandboxRouterError("not_found", `read ${path}: ${r.stderr.trim()}`, this.provider);
    return Buffer.from(r.stdout.trim(), "base64");
  }

  private async write(path: string, data: Uint8Array): Promise<void> {
    const a = this.adapter;
    if (a.writeFile) {
      const native = await this.native(async () => a.writeFile!(this.providerSandboxId, path, data, await this.ctx()));
      if (native !== UNSUPPORTED) return;
    }
    const b64 = Buffer.from(data).toString("base64");
    const q = shellQuote(path);
    const tmp = shellQuote(`${path}.sbr-upload`);
    let r = await this.raw(`mkdir -p "$(dirname ${q})" && : > ${tmp}`);
    for (let i = 0; i < b64.length && r.exitCode === 0; i += WRITE_CHUNK) {
      r = await this.raw(`printf '%s' ${shellQuote(b64.slice(i, i + WRITE_CHUNK))} >> ${tmp}`);
    }
    if (r.exitCode === 0) r = await this.raw(`base64 -d < ${tmp} > ${q} && rm -f ${tmp}`);
    if (r.exitCode !== 0) {
      // Every outcome clears the scratch file, not just success.
      await this.raw(`rm -f ${tmp}`).catch(() => undefined);
      throw new SandboxRouterError("transient", `write ${path}: ${r.stderr.trim()}`, this.provider);
    }
  }

  private async list(path: string): Promise<FileInfo[]> {
    const a = this.adapter;
    if (a.listFiles) {
      const native = await this.native(async () => a.listFiles!(this.providerSandboxId, path, await this.ctx()));
      if (native !== UNSUPPORTED) return native;
    }
    const r = await this.raw(`cd ${shellQuote(path)} && ls -1Ap`);
    if (r.exitCode !== 0) throw new SandboxRouterError("not_found", `list ${path}: ${r.stderr.trim()}`, this.provider);
    const base = path.endsWith("/") ? path : `${path}/`;
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const isDir = line.endsWith("/");
        const name = isDir ? line.slice(0, -1) : line;
        return { name, path: `${base}${name}`, isDir };
      });
  }

  /** Public URL for a port inside the sandbox. */
  async getUrl(port: number): Promise<string> {
    const a = this.adapter;
    if (!a.getUrl) throw new SandboxRouterError("unsupported", `${this.provider} does not expose ports`, this.provider);
    return this.call(async () => a.getUrl!(this.providerSandboxId, port, await this.ctx()));
  }

  /** Moves the deadline to `timeoutSec` from now. */
  async setTimeout(timeoutSec: number): Promise<void> {
    const a = this.adapter;
    if (!a.setTimeout) throw new SandboxRouterError("unsupported", `${this.provider} cannot change a live sandbox's timeout`, this.provider);
    // The longer life is reserved against free credit or the budget before the provider grants
    // it, in the write that checks it fits; a refusal by the provider gives it back.
    const before = await this.router.reserveDeadline(this.id, timeoutSec);
    try {
      await this.call(async () => a.setTimeout!(this.providerSandboxId, timeoutSec, await this.ctx()));
    } catch (err) {
      await this.router.restoreDeadline(this.id, before).catch(() => undefined);
      throw err;
    }
  }

  async pause(): Promise<void> {
    const a = this.adapter;
    if (!a.pause) throw new SandboxRouterError("unsupported", `${this.provider} cannot pause`, this.provider);
    await this.call(async () => a.pause!(this.providerSandboxId, await this.ctx()));
    await this.router.apply(this.id, { type: "paused" });
  }

  /** Resumes a paused box for `timeoutSec` (default config's `defaults.timeoutSec`, held to its environment's `maxTimeoutSec`). */
  async resume(timeoutSec?: number): Promise<void> {
    const a = this.adapter;
    if (!a.resume) throw new SandboxRouterError("unsupported", `${this.provider} cannot resume`, this.provider);
    // Same as setTimeout: what it may spend is reserved in the write that checks it fits.
    await this.router.reserveResume(this.id, timeoutSec);
    try {
      await this.call(async () => a.resume!(this.providerSandboxId, await this.ctx()));
    } catch (err) {
      await this.router.pauseAgain(this.id).catch(() => undefined);
      throw err;
    }
  }

  /** Stops the sandbox. Safe to call twice; a sandbox already gone counts as stopped. */
  async kill(): Promise<void> {
    // The stop is recorded before the provider acts: a call racing this kill (a job's step) gets
    // its 404 on a stopped record, which markGone doesn't count as a box the provider lost.
    await this.router.recordKill(this.id);
    // The provider is asked even when the ledger already said the box was over: that record
    // may be wrong (a false "gone"), and deleting a deleted box is harmless.
    try {
      await this.adapter.kill(this.providerSandboxId, await this.ctx());
    } catch (raw) {
      const err = classify(raw, this.provider);
      // The record stays stopped; the remote sweep deletes the box if it is still alive.
      if (err.kind !== "not_found") throw err;
    }
  }
}
