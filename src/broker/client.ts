// How the router talks to a broker: grant a sandbox its secrets, move the grant's deadline with
// the sandbox's, revoke it at kill. The broker may run in this process (LocalBrokerClient) or
// elsewhere behind its admin API (HttpBrokerClient), self-hosted or hosted.

import { SandboxRouterError } from "../core/errors.js";

/** One secret in a grant: where it may go and how, and either a reference or the value. */
export interface GrantSecret {
  name: string;
  ref?: string;
  value?: string;
  hosts: string[];
  header: string;
  format: string;
  placeholder: string;
}

export interface GrantRequest {
  /** The sandbox's router id. One grant per sandbox; granting again replaces it. */
  id: string;
  /** When the grant stops working, in ms: the sandbox's deadline plus a little. */
  expiresAt: number;
  secrets: GrantSecret[];
}

export interface BrokerClient {
  /** The URL sandboxes reach the gateway at. */
  readonly url: string;
  /** Whether the broker resolves references itself (else the router sends values). */
  readonly resolves: boolean;
  grant(req: GrantRequest): Promise<{ token: string }>;
  extend(id: string, expiresAt: number): Promise<void>;
  revoke(id: string): Promise<void>;
}

export interface HttpBrokerOptions {
  /** Gateway URL, as sandboxes reach it. */
  url: string;
  /** Admin API URL, as the router reaches it. Default `url`. */
  adminUrl?: string;
  /** The broker's admin token (SBR_BROKER_TOKEN). */
  token: string;
  /** Default true: the broker resolves `op://` itself. */
  resolves?: boolean;
  fetch?: typeof fetch;
}

/** A broker reached over its admin API. */
export class HttpBrokerClient implements BrokerClient {
  readonly url: string;
  readonly resolves: boolean;
  private readonly admin: string;
  private readonly f: typeof fetch;

  constructor(private readonly opts: HttpBrokerOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    this.admin = (opts.adminUrl ?? opts.url).replace(/\/+$/, "");
    this.resolves = opts.resolves ?? true;
    this.f = opts.fetch ?? fetch;
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.f(`${this.admin}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.opts.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new SandboxRouterError("transient", `broker at ${this.admin}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : undefined;
    let msg = text;
    try {
      msg = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      /* plain text */
    }
    const kind = res.status === 429 ? "rate_limit" : res.status === 401 ? "auth" : res.status >= 500 ? "transient" : "invalid";
    throw new SandboxRouterError(kind, `broker: ${msg || res.status}`);
  }

  async grant(req: GrantRequest): Promise<{ token: string }> {
    const out = (await this.call("POST", "/v1/grants", req)) as { token: string };
    return { token: out.token };
  }

  async extend(id: string, expiresAt: number): Promise<void> {
    await this.call("PATCH", `/v1/grants/${encodeURIComponent(id)}`, { expiresAt });
  }

  async revoke(id: string): Promise<void> {
    await this.call("DELETE", `/v1/grants/${encodeURIComponent(id)}`);
  }
}
