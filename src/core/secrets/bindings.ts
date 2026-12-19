// Brokered secrets: a binding says which secret may go to which hosts, and how. This file turns
// what a caller wrote (a preset, or hosts spelled out) into one normalized shape, checks it, and
// decides, per provider, how each binding would be delivered and how well it would be protected.
// Pure: no I/O. See docs/brokered-secrets.md.

import { locksEgress } from "../environments/egress.js";
import { randomBytes } from "node:crypto";
import { SandboxRouterError } from "../errors.js";
import { SECRET_PROTECTION_STRENGTH, type ProviderAdapter, type SecretBindingSpec, type SecretProtection } from "../types.js";
import { isSecretRef } from "./types.js";

export interface SecretPreset {
  /** Hosts the value may be sent to. The first is where the gateway forwards. */
  hosts: string[];
  header: string;
  format: string;
  /** The variable that points the service's SDKs at another base URL, if they read one. */
  baseUrlEnv?: string;
  /** Path the SDK expects after the base URL, e.g. `/v1` for OpenAI's. */
  baseUrlPath?: string;
  /** The variable the service's SDKs read the key from: `autoBroker` matches on it. */
  keyEnv: string[];
}

/** Known services. Config `secrets.broker.presets` adds more or overrides these. */
export const SECRET_PRESETS: Record<string, SecretPreset> = {
  openai: { hosts: ["api.openai.com"], header: "Authorization", format: "Bearer {value}", baseUrlEnv: "OPENAI_BASE_URL", baseUrlPath: "/v1", keyEnv: ["OPENAI_API_KEY"] },
  anthropic: { hosts: ["api.anthropic.com"], header: "x-api-key", format: "{value}", baseUrlEnv: "ANTHROPIC_BASE_URL", keyEnv: ["ANTHROPIC_API_KEY"] },
  groq: { hosts: ["api.groq.com"], header: "Authorization", format: "Bearer {value}", baseUrlEnv: "GROQ_BASE_URL", keyEnv: ["GROQ_API_KEY"] },
  huggingface: { hosts: ["huggingface.co"], header: "Authorization", format: "Bearer {value}", baseUrlEnv: "HF_ENDPOINT", keyEnv: ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"] },
  // No base-URL variable: only a provider that injects natively can carry these for now.
  gemini: { hosts: ["generativelanguage.googleapis.com"], header: "x-goog-api-key", format: "{value}", keyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  github: { hosts: ["api.github.com"], header: "Authorization", format: "Bearer {value}", keyEnv: ["GITHUB_TOKEN", "GH_TOKEN"] },
};

/** A binding after presets and defaults: what the router, the broker and adapters work with. */
export interface Binding {
  /** The sandbox's variable. */
  name: string;
  ref?: string;
  value?: string;
  hosts: string[];
  header: string;
  format: string;
  placeholder: string;
  baseUrlEnv?: string;
  baseUrlPath: string;
  preset?: string;
}

/** How one binding reaches the outside: the provider's own injection, or the router's gateway. */
export type Delivery = "native" | "gateway";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HOST = /^(\*\.)?(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HEADER = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const PATH = /^(\/[A-Za-z0-9._~!$&'()*+,;=:@%-]*)*$/;

const invalid = (msg: string) => new SandboxRouterError("invalid", msg);

/** A placeholder that is unique per sandbox and long enough to be masked and matched safely. */
export function newPlaceholder(): string {
  return `sbr_ph_${randomBytes(18).toString("base64url")}`;
}

/** The header value for a secret: `format` with `{value}` replaced. */
export function headerValue(b: Pick<Binding, "format">, value: string): string {
  return b.format.split("{value}").join(value);
}

/**
 * Normalizes a request's `secrets`: presets filled in, defaults applied, everything checked.
 * Throws an invalid-request error naming the variable on the first problem.
 */
export function normalizeSecrets(
  secrets: Record<string, SecretBindingSpec> | undefined,
  presets: Record<string, SecretPreset> = SECRET_PRESETS,
  opts: { placeholders?: () => string } = {},
): Binding[] {
  if (secrets === undefined) return [];
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) throw invalid("secrets must be an object of variable name → binding");
  const out: Binding[] = [];
  for (const [name, raw] of Object.entries(secrets)) {
    if (!ENV_NAME.test(name)) throw invalid(`secrets: ${JSON.stringify(name)} isn't a variable name`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(`secrets.${name} must be an object`);
    const given = raw as SecretBindingSpec;
    // No preset and no hosts: the preset whose SDKs read this variable (OPENAI_API_KEY → openai).
    const inferred = given.preset === undefined && given.hosts === undefined ? Object.entries(presets).find(([, p]) => p.keyEnv.includes(name))?.[0] : undefined;
    const spec: SecretBindingSpec = inferred ? { ...given, preset: inferred } : given;
    const preset = spec.preset === undefined ? undefined : presets[spec.preset];
    if (spec.preset !== undefined && !preset) throw invalid(`secrets.${name}: unknown preset ${JSON.stringify(spec.preset)} (known: ${Object.keys(presets).join(", ")})`);
    const hasRef = typeof spec.ref === "string" && spec.ref !== "";
    const hasValue = typeof spec.value === "string" && spec.value !== "";
    if (hasRef === hasValue) throw invalid(`secrets.${name}: give exactly one of ref (op://…) or value`);
    if (hasRef && !isSecretRef(spec.ref)) throw invalid(`secrets.${name}.ref must be a secret reference (op://vault/item/field)`);
    const hosts = (spec.hosts ?? preset?.hosts ?? []).map((h) => String(h).toLowerCase());
    if (!hosts.length) throw invalid(`secrets.${name}: give hosts (where the value may be sent) or a preset (${Object.keys(presets).join(", ")})`);
    for (const h of hosts) if (!HOST.test(h)) throw invalid(`secrets.${name}: ${JSON.stringify(h)} isn't a host name (exact, or *.example.com)`);
    const header = spec.header ?? preset?.header ?? "Authorization";
    if (!HEADER.test(header)) throw invalid(`secrets.${name}.header isn't a header name`);
    const format = spec.format ?? preset?.format ?? "{value}";
    if (typeof format !== "string" || !format.includes("{value}") || /[\r\n]/.test(format)) throw invalid(`secrets.${name}.format must contain {value} and no line breaks`);
    const placeholder = spec.placeholder ?? opts.placeholders?.() ?? newPlaceholder();
    if (typeof placeholder !== "string" || placeholder.length < 12 || !/^[\x21-\x7e]+$/.test(placeholder)) {
      throw invalid(`secrets.${name}.placeholder must be at least 12 printable characters with no spaces`);
    }
    const baseUrlEnv = spec.baseUrlEnv ?? preset?.baseUrlEnv;
    if (baseUrlEnv !== undefined && !ENV_NAME.test(baseUrlEnv)) throw invalid(`secrets.${name}.baseUrlEnv isn't a variable name`);
    const baseUrlPath = spec.baseUrlPath ?? preset?.baseUrlPath ?? "";
    if (!PATH.test(baseUrlPath)) throw invalid(`secrets.${name}.baseUrlPath must be a path such as /v1`);
    out.push({
      name,
      ...(hasRef ? { ref: spec.ref } : { value: spec.value }),
      hosts,
      header,
      format,
      placeholder,
      ...(baseUrlEnv ? { baseUrlEnv } : {}),
      baseUrlPath,
      ...(spec.preset ? { preset: spec.preset } : {}),
    });
  }
  const seen = new Map<string, string>();
  for (const b of out) {
    if (!b.baseUrlEnv) continue;
    if (secrets[b.baseUrlEnv]) throw invalid(`secrets.${b.name}: its base-URL variable ${b.baseUrlEnv} is also a secret`);
    const other = seen.get(b.baseUrlEnv);
    if (other) throw invalid(`secrets.${b.name} and secrets.${other} both set ${b.baseUrlEnv}`);
    seen.set(b.baseUrlEnv, b.name);
  }
  return out;
}

/**
 * With `autoBroker`: `env` references whose variable a preset reads its key from (OPENAI_API_KEY,
 * ANTHROPIC_API_KEY…) move to `secrets` with that preset. Everything else stays in `env`.
 */
export function autoBrokerEnv(
  env: Record<string, string> | undefined,
  secrets: Record<string, SecretBindingSpec> | undefined,
  presets: Record<string, SecretPreset> = SECRET_PRESETS,
): { env: Record<string, string> | undefined; secrets: Record<string, SecretBindingSpec> | undefined } {
  if (!env) return { env, secrets };
  const byKey = new Map<string, string>();
  for (const [id, p] of Object.entries(presets)) for (const k of p.keyEnv) if (!byKey.has(k)) byKey.set(k, id);
  const nextEnv: Record<string, string> = {};
  const moved: Record<string, SecretBindingSpec> = {};
  for (const [k, v] of Object.entries(env)) {
    const preset = byKey.get(k);
    if (preset && isSecretRef(v) && !secrets?.[k]) moved[k] = { ref: v, preset };
    else nextEnv[k] = v;
  }
  if (!Object.keys(moved).length) return { env, secrets };
  return { env: nextEnv, secrets: { ...secrets, ...moved } };
}

/** What a provider can do with a request's bindings. */
export interface SecretPlan {
  /** Delivery per variable. */
  delivery: Record<string, Delivery>;
  /** Protection per variable, and the weakest of them. */
  levels: Record<string, SecretProtection>;
  level: SecretProtection;
}

export interface SecretCapabilities {
  /** A broker is configured: gateway delivery is possible. */
  broker: boolean;
  /** `secrets.broker.nativeInjection` (default true): providers may inject natively. */
  nativeAllowed: boolean;
  /** Why there is no broker, when config asked for one. */
  noBroker?: string;
  /**
   * The request wants `sealed` or stronger: an adapter that locks egress (`locksEgress`) then confines the box to
   * the broker. Without it the box keeps its network and the gateway counts as `brokered`.
   */
  seal?: boolean;
  /**
   * Whether the box would be held to the broker, worked out from its network path
   * (`secretConfinement` in environments/network.ts): through the router's proxy a locked box is
   * sealed whether or not it was asked for, and a policy that lets the box reach a host none of its
   * secrets is bound to makes it `brokered`. Absent: an adapter that locks egress, asked for sealed.
   */
  confinement?: { sealed: boolean; why?: string };
  /**
   * Set while the provider's last `secrets` check failed (a box saw something other than its
   * placeholder): its gateway delivery counts as `injected`, whatever the confinement, until a later
   * check passes. Native delivery isn't checked this way and keeps its level.
   */
  checkFailure?: string;
  /** Config override for this provider's level (`providers.<id>.secretProtection`). */
  override?: SecretProtection;
}

/**
 * How this provider would carry each binding, or why it can't. Native when the provider injects
 * itself; else the router's gateway, `sealed` where the box is held to the broker (`caps.confinement`)
 * and `brokered` elsewhere. A binding whose service has no base-URL variable needs native injection.
 */
export function planSecrets(adapter: ProviderAdapter, bindings: Binding[], caps: SecretCapabilities): SecretPlan | { reason: string } {
  const info = adapter.info;
  const delivery: Record<string, Delivery> = {};
  const levels: Record<string, SecretProtection> = {};
  for (const b of bindings) {
    if (info.secretInjection && caps.nativeAllowed) {
      delivery[b.name] = "native";
      levels[b.name] = "native";
    } else if (caps.broker && b.baseUrlEnv && !b.hosts[0]!.startsWith("*.")) {
      delivery[b.name] = "gateway";
      const sealed = caps.confinement ? caps.confinement.sealed : locksEgress(info) && caps.seal === true;
      levels[b.name] = caps.checkFailure !== undefined ? "injected" : sealed ? "sealed" : "brokered";
    } else if (!caps.broker && b.baseUrlEnv) {
      return { reason: `can't broker ${b.name}: it doesn't inject secrets itself, and ${caps.noBroker ?? "no broker is configured (secrets.broker.url)"}` };
    } else {
      return { reason: `can't broker ${b.name}: it doesn't inject secrets itself, and ${b.preset ?? "this service"} has no base-URL variable for the router's gateway` };
    }
  }
  let level = weakest(Object.values(levels));
  if (caps.override) {
    level = caps.override;
    for (const k of Object.keys(levels)) levels[k] = caps.override;
  }
  return { delivery, levels, level };
}

export function weakest(levels: SecretProtection[]): SecretProtection {
  let out: SecretProtection = "native";
  for (const l of levels) if (SECRET_PROTECTION_STRENGTH[l] < SECRET_PROTECTION_STRENGTH[out]) out = l;
  return out;
}

export const SECRET_PROTECTIONS = Object.keys(SECRET_PROTECTION_STRENGTH) as SecretProtection[];
