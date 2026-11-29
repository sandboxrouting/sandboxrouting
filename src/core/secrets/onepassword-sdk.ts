// 1Password through its JavaScript SDK (`@1password/sdk`, an optional peer dependency: a Rust core
// compiled to WASM, about 14 MB). For servers, CI and the hosted router, where there is no CLI.
// It authenticates with a service-account token (`ops_…`) or, on a desktop, the 1Password app.
//
// The SDK's core makes its HTTP calls with the global fetch, so a process-wide dispatcher (the
// hosted router's egress guard) applies to them too.

import { SecretError, type Resolved, type SecretErrorKind, type SecretListing, type SecretResolver } from "./types.js";

/** The parts of the SDK used here, so its types aren't needed to compile (it's optional). */
interface SdkClient {
  secrets: {
    resolveAll(refs: string[]): Promise<{ individualResponses: Record<string, { content?: { secret: string }; error?: { type: string; message?: string } }> }>;
  };
  environments: { getVariables(id: string): Promise<{ variables: { name: string; value: string }[] }> };
  vaults: { list(): Promise<{ id: string; title: string }[]> };
  items: {
    list(vaultId: string): Promise<{ id: string; title: string; category?: string; vaultId: string }[]>;
    get(
      vaultId: string,
      itemId: string,
    ): Promise<{ id: string; title: string; fields: { id: string; title: string; sectionId?: string; fieldType?: string }[]; sections: { id: string; title: string }[] }>;
  };
}

interface SdkModule {
  createClient(config: { auth: unknown; integrationName: string; integrationVersion: string }): Promise<SdkClient>;
  DesktopAuth: new (accountName: string) => unknown;
}

export interface OpSdkOptions {
  /** A service-account token, or the desktop app's account (name or UUID). */
  auth: { token: string } | { desktopAccount: string };
  integrationVersion: string;
  /** How the SDK is loaded; tests pass a fake. */
  load?: () => Promise<SdkModule>;
}

export async function loadOnePasswordSdk(): Promise<SdkModule> {
  try {
    const pkg = "@1password/sdk";
    return (await import(pkg)) as SdkModule;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND" || /Cannot find (module|package)/.test(String(err))) {
      throw new SecretError("unavailable", "reading 1Password with a service-account token needs its SDK: npm install @1password/sdk (or use the 1Password CLI, op)", {
        cause: err,
      });
    }
    throw err;
  }
}

/** Whether the SDK can be loaded, without loading it twice. */
export async function onePasswordSdkAvailable(): Promise<boolean> {
  try {
    await loadOnePasswordSdk();
    return true;
  } catch {
    return false;
  }
}

/** The SDK throws classes we can't import (it's optional), so they are told apart by name. */
export function classifySdkError(err: unknown): SecretError {
  if (err instanceof SecretError) return err;
  const name = err instanceof Error ? err.constructor.name || err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  let kind: SecretErrorKind = "unavailable";
  if (name === "RateLimitExceededError" || /rate.?limit|too many requests/i.test(message)) kind = "rate_limit";
  else if (name === "AuthExpiredError" || name === "DesktopSessionExpiredError" || /unauthori[sz]ed|invalid (service account )?token|authenticat|forbidden|revoked|expired/i.test(message))
    kind = "denied";
  else if (/not found|no (vault|item)/i.test(message)) kind = "not_found";
  return new SecretError(kind, `1Password: ${message.slice(0, 300)}`, { cause: err });
}

const REF_ERRORS: Record<string, SecretErrorKind> = {
  parsing: "invalid",
  fieldNotFound: "not_found",
  vaultNotFound: "not_found",
  itemNotFound: "not_found",
  noMatchingSections: "not_found",
  tooManyVaults: "invalid",
  tooManyItems: "invalid",
  tooManyMatchingFields: "invalid",
};

export class OpSdkResolver implements SecretResolver {
  readonly name = "1Password SDK";
  private client?: Promise<SdkClient>;

  constructor(private readonly opts: OpSdkOptions) {}

  private async sdk(): Promise<SdkClient> {
    this.client ??= (async () => {
      const mod = await (this.opts.load ?? loadOnePasswordSdk)();
      const auth = "token" in this.opts.auth ? this.opts.auth.token : new mod.DesktopAuth(this.opts.auth.desktopAccount);
      return mod.createClient({ auth, integrationName: "sandboxrouting", integrationVersion: this.opts.integrationVersion });
    })();
    try {
      return await this.client;
    } catch (err) {
      this.client = undefined; // a failed sign-in is tried again next time
      throw classifySdkError(err);
    }
  }

  /** Runs an SDK call; an expired session makes the next call sign in again. */
  private async call<T>(fn: (c: SdkClient) => Promise<T>): Promise<T> {
    const client = await this.sdk();
    try {
      return await fn(client);
    } catch (raw) {
      const err = classifySdkError(raw);
      if (err.kind === "denied") this.client = undefined;
      throw err;
    }
  }

  async resolveAll(refs: string[]): Promise<Map<string, Resolved>> {
    const unique = [...new Set(refs)];
    const out = new Map<string, Resolved>();
    if (!unique.length) return out;
    let res: Awaited<ReturnType<SdkClient["secrets"]["resolveAll"]>>;
    try {
      res = await this.call((c) => c.secrets.resolveAll(unique));
    } catch (err) {
      const e = classifySdkError(err);
      for (const ref of unique) out.set(ref, { error: e });
      return out;
    }
    for (const ref of unique) {
      const r = res.individualResponses[ref];
      if (r?.content && typeof r.content.secret === "string") out.set(ref, { value: r.content.secret });
      else {
        const type = r?.error?.type ?? "other";
        const detail = r?.error?.message ? `: ${String(r.error.message).slice(0, 200)}` : "";
        out.set(ref, { error: new SecretError(REF_ERRORS[type] ?? "unavailable", `${ref}: ${type}${detail}`) });
      }
    }
    return out;
  }

  async environment(id: string): Promise<Record<string, string>> {
    const res = await this.call((c) => c.environments.getVariables(id));
    return Object.fromEntries(res.variables.map((v) => [v.name, v.value]));
  }

  async list(where: { vault?: string; item?: string }): Promise<SecretListing> {
    const vaults = await this.call((c) => c.vaults.list());
    if (!where.vault) return { vaults: vaults.map((v) => ({ id: v.id, title: v.title })) };
    const lc = where.vault.toLowerCase();
    const vault = vaults.find((v) => v.id === where.vault || v.title.toLowerCase() === lc);
    if (!vault) throw new SecretError("not_found", `no vault ${where.vault} that this token can see`);
    const items = await this.call((c) => c.items.list(vault.id));
    if (!where.item) {
      return { items: items.map((i) => ({ id: i.id, title: i.title, vault: vault.title, ...(i.category ? { category: String(i.category) } : {}), ref: `op://${vault.title}/${i.title}` })) };
    }
    const lci = where.item.toLowerCase();
    const found = items.find((i) => i.id === where.item || i.title.toLowerCase() === lci);
    if (!found) throw new SecretError("not_found", `no item ${where.item} in ${vault.title}`);
    const item = await this.call((c) => c.items.get(vault.id, found.id));
    // The item carries values; only names and references leave this function.
    const sections = new Map(item.sections.map((s) => [s.id, s.title]));
    return {
      fields: item.fields.map((f) => {
        const section = f.sectionId ? sections.get(f.sectionId) : undefined;
        return {
          title: f.title || f.id,
          ...(f.fieldType ? { type: String(f.fieldType) } : {}),
          ...(section ? { section } : {}),
          ref: `op://${vault.title}/${item.title}/${section ? `${section}/` : ""}${f.title || f.id}`,
        };
      }),
    };
  }
}
