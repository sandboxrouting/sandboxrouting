// Phron Sandboxes: they speak E2B's API, so this adapter is the e2b one (`e2bCompatible`) pointed
// at phronsandbox.com. Three types, chosen by the template (`template: { phron: ... }`):
//   Standard Sandbox    `base` (the default) or any other template: an isolated environment for running code.
//   Standard Devbox     `computer`: a full Linux machine with its own kernel, Docker, systemd and a desktop.
//   Performance Devbox  `computer@cpu=performance`: the same Devbox on faster processors, more sizes,
//                       Germany only.
// A Devbox from your own template is sized as a Standard Sandbox unless its name ends in
// `@cpu=performance`, because the name alone does not say it is a Devbox. The router takes one
// isolation value per provider, so the adapter declares the weaker one of the three types.
// Metadata (up to 16 KiB) and variables (up to 64 KiB) go in the create, as with E2B. The
// variables are kept only in the sandbox's memory: a restart from disk loses them, and templates
// saved from the sandbox don't carry them.
// Where Phron differs from E2B: it takes the size on create and sells fixed ones (see `phronSize`),
// and refuses a timeout under 60 s. Ports are private, so no public URLs are claimed.
// Pay as you go, no free tier, billed per second. The router holds one rate per provider, the
// Standard Sandbox's: $0.001 per vCPU-hour and $0.00095 per GiB-hour of memory, with the disk
// ($0.000096 per GiB-hour, 4 GiB unless chosen) billed apart and not counted here. Devboxes cost
// more, so routing estimates and recorded costs understate them: a Standard Devbox is $0.0011 and
// $0.0022, a Performance Devbox $0.0014 and $0.0031, both with 10 GiB of disk per vCPU included
// (https://phron.net/pricing/devbox/).
// Docs: https://phron.net/docs/sandboxes/e2b/, https://phron.net/docs/sandboxes/quotas-and-limits/,
// https://phron.net/docs/sandboxes/types/, https://phron.net/pricing/sandboxes/

import { e2bCompatible } from "./e2b-compatible.js";

export const PHRON_DEFAULT_DOMAIN = "phronsandbox.com";

export type PhronType = "standard-sandbox" | "standard-devbox" | "performance-devbox";

/** The type a template asks for. The name carries it, as in Phron's E2B-compatible API. */
export function phronType(template = "base"): PhronType {
  const [name, ...options] = template.split("@");
  if (options.includes("cpu=performance")) return "performance-devbox";
  return name === "computer" ? "standard-devbox" : "standard-sandbox";
}

/**
 * The smallest size of a type that holds the request: vCPUs with 2, 3 or 4 GiB each (a
 * Performance Devbox below 24 vCPUs also 6), up to 24 vCPUs (a Standard Devbox 8). A request past
 * the largest goes as it is, so Phron refuses it and the router moves on.
 */
export function phronSize(cpu: number, memoryMiB: number, type: PhronType = "standard-sandbox"): { cpuCount: number; memoryMB: number } {
  const gib = Math.ceil(memoryMiB / 1024);
  for (const v of type === "standard-devbox" ? [1, 2, 4, 8] : [1, 2, 4, 8, 16, 24]) {
    const perVcpu = type === "performance-devbox" && v < 24 ? [2, 3, 4, 6] : [2, 3, 4];
    const memory = v >= cpu ? perVcpu.map((n) => n * v).find((m) => m >= gib) : undefined;
    if (memory !== undefined) return { cpuCount: v, memoryMB: memory * 1024 };
  }
  return { cpuCount: cpu, memoryMB: gib * 1024 };
}

export const phronProvider = e2bCompatible({
  info: {
    id: "phron",
    name: "Phron Sandboxes",
    homepage: "https://phron.net/products/sandboxes/",
    env: ["PHRON_API_KEY"],
    capabilities: ["pause", "fileList", "extendTimeout"],
    isolation: "gvisor",
    maxTimeoutSec: 365 * 24 * 3600,
    freeTier: {
      tier: { kind: "none" },
      notes: "Pay as you go, no free tier. Billed per second. The rate here is the Standard Sandbox's, disk apart; a Standard Devbox or Performance Devbox costs more (https://phron.net/pricing/devbox/).",
      source: "https://phron.net/pricing/sandboxes/",
      checked: "2026-12-30",
    },
    pricing: { vcpuSecondUsd: 0.001 / 3600, gibSecondUsd: 0.00095 / 3600, defaultCpu: 2, defaultMemoryMiB: 4096, source: "https://phron.net/pricing/sandboxes/" },
    surfaces: { rest: `https://api.${PHRON_DEFAULT_DOMAIN}`, sdk: [`e2b (npm), with E2B_DOMAIN=${PHRON_DEFAULT_DOMAIN}`, `e2b (PyPI), with E2B_DOMAIN=${PHRON_DEFAULT_DOMAIN}`] },
  },
  connection: (ctx) => {
    const domain = ctx.env["PHRON_DOMAIN"] || PHRON_DEFAULT_DOMAIN;
    // apiUrl is always set, so an E2B_API_URL meant for E2B never receives a Phron key.
    return { apiKey: ctx.env["PHRON_API_KEY"], domain, apiUrl: ctx.env["PHRON_API_URL"] || `https://api.${domain}` };
  },
  createFields: (spec) => phronSize(spec.cpu || 2, spec.memoryMiB || 4096, phronType(spec.nativeTemplate)),
  setTimeout: true,
  pause: true,
  listAlive: true,
});
