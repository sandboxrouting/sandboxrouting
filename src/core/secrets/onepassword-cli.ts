// 1Password through its CLI, `op`. It reuses whatever the person already set up: the desktop
// app's biometric unlock, `op signin`, or OP_SERVICE_ACCOUNT_TOKEN. Nothing to install from npm.
//
// Many references are read with one `op inject` (one process, one unlock prompt). When that fails
// because one of them is bad, each is read on its own with `op read`, so the others still work and
// the bad one gets its own error.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { SecretError, type Resolved, type SecretErrorKind, type SecretListing, type SecretResolver } from "./types.js";

export interface OpCliOptions {
  /** The binary. Default `op`. */
  path?: string;
  /** `--account` for people signed in to several accounts. */
  account?: string;
  /** Environment for `op` (OP_SERVICE_ACCOUNT_TOKEN, PATH, HOME…). Default: this process's. */
  env?: Record<string, string | undefined>;
  /** Per call. Default 60 s: the first call may wait for a biometric prompt. */
  timeoutMs?: number;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export function classifyOpError(text: string): SecretErrorKind {
  if (/rate.?limit|too many requests|\b429\b/i.test(text)) return "rate_limit";
  if (/invalid secret reference|isn't a valid|invalid character|could not parse|malformed/i.test(text)) return "invalid";
  if (/not (currently )?signed in|sign ?in|session (has )?expired|unauthori[sz]ed|authoriz|forbidden|access denied|token (is )?(invalid|revoked|expired)|\b40[13]\b|locked/i.test(text))
    return "denied";
  if (/isn't (an item|a vault|a field)|not found|could not find|no item|no vault|no field|doesn't (exist|have)|does not (exist|have)/i.test(text)) return "not_found";
  return "unavailable";
}

const firstLine = (s: string) =>
  s
    .split("\n")
    .map((l) => l.replace(/^\[ERROR\]\s*[\d/: ]*\s*/, "").trim())
    .find(Boolean) ?? "";

export class OpCliResolver implements SecretResolver {
  readonly name = "1Password CLI";
  private readonly bin: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: OpCliOptions = {}) {
    this.bin = opts.path ?? "op";
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  private run(args: string[], input?: string): Promise<Run> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...process.env, ...(this.opts.env ?? {}) })) if (typeof v === "string") env[k] = v;
    const all = this.opts.account ? [...args, "--account", this.opts.account] : args;
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, all, { env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new SecretError("unavailable", `${this.bin} ${args[0]} took longer than ${Math.round(this.timeoutMs / 1000)} s`));
      }, this.timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
      child.on("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(
          err.code === "ENOENT"
            ? new SecretError(
                "unavailable",
                `the 1Password CLI (${this.bin}) isn't installed or isn't on PATH: install it (https://developer.1password.com/docs/cli/get-started), or npm install @1password/sdk and set OP_SERVICE_ACCOUNT_TOKEN`,
                { cause: err },
              )
            : new SecretError("unavailable", `running ${this.bin}: ${err.message}`, { cause: err }),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
      child.stdin.on("error", () => undefined); // it may exit before reading
      child.stdin.end(input ?? "");
    });
  }

  private failure(r: Run, what: string): SecretError {
    const line = firstLine(r.stderr) || `exit ${r.code}`;
    return new SecretError(classifyOpError(r.stderr), `${what}: ${line}`);
  }

  async resolveAll(refs: string[]): Promise<Map<string, Resolved>> {
    const out = new Map<string, Resolved>();
    const unique = [...new Set(refs)];
    if (!unique.length) return out;
    if (unique.length > 1) {
      const batch = await this.inject(unique);
      if (batch) return batch;
    }
    // One at a time, a few at once: each gets its own answer.
    let next = 0;
    const worker = async () => {
      while (next < unique.length) {
        const ref = unique[next++]!;
        try {
          const r = await this.run(["read", "--no-newline", ref]);
          out.set(ref, r.code === 0 ? { value: r.stdout } : { error: this.failure(r, ref) });
        } catch (err) {
          out.set(ref, { error: err instanceof SecretError ? err : new SecretError("unavailable", String(err)) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, unique.length) }, worker));
    return out;
  }

  /** All of them in one `op inject`; undefined when it failed (then each is read on its own). */
  private async inject(refs: string[]): Promise<Map<string, Resolved> | undefined> {
    const nonce = randomBytes(12).toString("hex");
    const mark = (i: number) => `<<sbr-${nonce}-${i}>>`;
    const template = refs.map((ref, i) => `${mark(i)}{{ ${ref} }}`).join("") + mark(refs.length);
    let r: Run;
    try {
      r = await this.run(["inject"], template);
    } catch (err) {
      // No CLI at all: every reference fails the same way, without trying each.
      if (err instanceof SecretError && err.kind === "unavailable") return new Map(refs.map((ref) => [ref, { error: err }]));
      return undefined;
    }
    if (r.code !== 0) {
      const kind = classifyOpError(r.stderr);
      // These fail every reference alike: no point asking for each.
      if (kind === "denied" || kind === "rate_limit") {
        const err = this.failure(r, "1Password");
        return new Map(refs.map((ref) => [ref, { error: err }]));
      }
      return undefined;
    }
    const out = new Map<string, Resolved>();
    for (let i = 0; i < refs.length; i++) {
      const start = r.stdout.indexOf(mark(i));
      const end = r.stdout.indexOf(mark(i + 1));
      if (start < 0 || end < start) return undefined;
      out.set(refs[i]!, { value: r.stdout.slice(start + mark(i).length, end) });
    }
    return out;
  }

  private async json<T>(args: string[], what: string): Promise<T> {
    const r = await this.run([...args, "--format", "json"]);
    if (r.code !== 0) throw this.failure(r, what);
    try {
      return JSON.parse(r.stdout) as T;
    } catch {
      throw new SecretError("unavailable", `${what}: ${this.bin} didn't answer JSON`);
    }
  }

  async list(where: { vault?: string; item?: string }): Promise<SecretListing> {
    if (!where.vault) {
      const vaults = await this.json<{ id: string; name: string }[]>(["vault", "list"], "listing vaults");
      return { vaults: vaults.map((v) => ({ id: v.id, title: v.name })) };
    }
    if (!where.item) {
      const items = await this.json<{ id: string; title: string; category?: string; vault?: { id: string; name: string } }[]>(
        ["item", "list", "--vault", where.vault],
        `listing ${where.vault}`,
      );
      return {
        items: items.map((i) => {
          const vault = i.vault?.name ?? where.vault!;
          return { id: i.id, title: i.title, vault, ...(i.category ? { category: i.category } : {}), ref: `op://${vault}/${i.title}` };
        }),
      };
    }
    const item = await this.json<{
      title: string;
      vault?: { name: string };
      fields?: { id: string; label?: string; type?: string; reference?: string; section?: { id: string; label?: string } }[];
    }>(["item", "get", where.item, "--vault", where.vault], `reading ${where.vault}/${where.item}`);
    // `op item get` sends values too; only names and references are kept.
    const vault = item.vault?.name ?? where.vault;
    return {
      fields: (item.fields ?? [])
        .filter((f) => f.label || f.id)
        .map((f) => {
          const title = f.label || f.id;
          const section = f.section?.label;
          return {
            title,
            ...(f.type ? { type: f.type } : {}),
            ...(section ? { section } : {}),
            ref: f.reference ?? `op://${vault}/${item.title}/${section ? `${section}/` : ""}${title}`,
          };
        }),
    };
  }
}
