// How the router talks to a broker: grant a sandbox its secrets, move the grant's deadline with
// the sandbox's, revoke it at kill, and read a readable grant's credential back on reconnect. The broker may run in this process (LocalBrokerClient) or
// elsewhere behind its admin API (HttpBrokerClient), self-hosted or hosted.

import { SandboxRouterError } from "../core/errors.js";
import type { WireNetwork } from "./policy.js";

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
  /** Brokered secrets. May be empty when the grant is for the forward proxy (`proxy` or `network`). */
  secrets: GrantSecret[];
  /**
   * What the box may reach through the broker's forward proxy (an environment's compiled policy).
   * Setting it implies `proxy`.
   */
  network?: WireNetwork;
  /** The box uses the forward proxy: with no `network`, anything but internal addresses. */
  proxy?: boolean;
  /**
   * The router may read the box's credential back later (`credential`): for a box whose variables
   * go with every command (`envAtCreate: false`), so a process that reconnects can rebuild the ones
   * that carry the grant. Without it the broker keeps only the token's hash.
   */
  readable?: boolean;
}

/** What a broker serves, from its admin API (`GET /v1/capabilities`). */
export interface BrokerCapabilities {
  gateway: true;
  /** The forward proxy, when the broker runs one: its URL as boxes reach it, and its CA certificate. */
  proxy?: { url: string; socks5: boolean; ca: string };
}

/** The forward proxy, as a router hands it to a box. */
export interface ProxyInfo {
  /** `https://host:port` (TLS to the proxy) or `http://host:port`. */
  url: string;
  /** The CA certificate (PEM) the proxy signs intercepted hosts' and its own certificates with. */
  ca: string;
}

export interface BrokerClient {
  /** The URL sandboxes reach the gateway at. */
  readonly url: string;
  /** Whether the broker resolves references itself (else the router sends values). */
  readonly resolves: boolean;
  grant(req: GrantRequest): Promise<{ token: string }>;
  extend(id: string, expiresAt: number): Promise<void>;
  revoke(id: string): Promise<void>;
  /**
   * The forward proxy, as far as the router can tell without asking (config, or the broker in this
   * process): its URL, or why there is none. Absent: none. Routing reads it (`routerProxy()`).
   */
  readonly proxy?: { url: string } | { unavailable: string };
  /** The proxy's URL and CA certificate, from the broker (cached). Throws when it has no proxy. */
  proxyInfo?(): Promise<ProxyInfo>;
  /** Replaces a grant's network policy (the setup network narrowed to the runtime one). */
  setNetwork?(id: string, network: WireNetwork): Promise<void>;
  /**
   * The box-side credential of a live grant made `readable` (the token in its gateway URLs and its
   * proxy password), by grant id. Refused for a grant that was revoked, has expired or wasn't made
   * readable; audited. What a reconnecting router fills its stored variable templates with.
   */
  credential?(id: string): Promise<{ token: string }>;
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
  /**
   * The broker's forward proxy as boxes reach it (config `secrets.broker.proxyUrl`): set, the
   * router may lock a box's egress to it. Its CA is read from the broker's admin API.
   */
  proxyUrl?: string;
  fetch?: typeof fetch;
}

/** A broker reached over its admin API. */
export class HttpBrokerClient implements BrokerClient {
  readonly url: string;
  readonly resolves: boolean;
  readonly proxy?: { url: string };
  private readonly admin: string;
  private readonly f: typeof fetch;
  private info?: Promise<ProxyInfo>;

  constructor(private readonly opts: HttpBrokerOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    this.admin = (opts.adminUrl ?? opts.url).replace(/\/+$/, "");
    this.resolves = opts.resolves ?? true;
    this.f = opts.fetch ?? fetch;
    if (opts.proxyUrl) this.proxy = { url: opts.proxyUrl.replace(/\/+$/, "") };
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

  async capabilities(): Promise<BrokerCapabilities> {
    return (await this.call("GET", "/v1/capabilities")) as BrokerCapabilities;
  }

  proxyInfo(): Promise<ProxyInfo> {
    this.info ??= this.capabilities().then((c) => {
      if (!c.proxy) throw new SandboxRouterError("invalid", `broker at ${this.admin} doesn't run the forward proxy (secrets.broker.proxyUrl is set)`);
      return { url: this.proxy?.url ?? c.proxy.url, ca: c.proxy.ca };
    });
    // A failure isn't kept: the next create asks again.
    this.info.catch(() => (this.info = undefined));
    return this.info;
  }

  async setNetwork(id: string, network: WireNetwork): Promise<void> {
    await this.call("PATCH", `/v1/grants/${encodeURIComponent(id)}`, { network });
  }

  async credential(id: string): Promise<{ token: string }> {
    const out = (await this.call("GET", `/v1/grants/${encodeURIComponent(id)}/credential`)) as { token: string };
    return { token: out.token };
  }
}
