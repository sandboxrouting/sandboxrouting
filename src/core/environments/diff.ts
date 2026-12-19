// Comparing two versions of an environment: every field that changed (`sbr environment diff`), and
// the changes that let a box do more than before (`widenings`), which a person sees before an edit,
// a save or a promotion lands (docs/environments.md, "Who may change what"). Pure.

import { coveredBy, parseNetworkEntry } from "./entries.js";
import { canonicalJson } from "./store.js";
import type { EnvironmentSpec } from "./types.js";
import { wideningsWith } from "./widen.js";

export interface FieldChange {
  /** Dotted path, e.g. `network.allow`, `env.HF_TOKEN`, `setup.script`. */
  path: string;
  before?: unknown;
  after?: unknown;
}

/** Objects whose keys are compared one by one (a variable, a binding, a template per provider). */
const BY_KEY = new Set(["env", "secrets", "template", "files", "metadata", "setup", "network"]);

/** Every field that differs between `a` and `b`, in a stable order. `name` is not compared. */
export function diffEnvironments(a: EnvironmentSpec, b: EnvironmentSpec): FieldChange[] {
  const out: FieldChange[] = [];
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== "name").sort();
  for (const k of keys) {
    const x = (a as unknown as Record<string, unknown>)[k];
    const y = (b as unknown as Record<string, unknown>)[k];
    if (canonicalJson(x) === canonicalJson(y)) continue;
    const plain = (v: unknown) => v && typeof v === "object" && !Array.isArray(v);
    if (BY_KEY.has(k) && (plain(x) || x === undefined) && (plain(y) || y === undefined)) {
      const xo = (x ?? {}) as Record<string, unknown>;
      const yo = (y ?? {}) as Record<string, unknown>;
      for (const sub of [...new Set([...Object.keys(xo), ...Object.keys(yo)])].sort()) {
        if (canonicalJson(xo[sub]) === canonicalJson(yo[sub])) continue;
        out.push(change(`${k}.${sub}`, xo[sub], yo[sub]));
      }
      continue;
    }
    out.push(change(k, x, y));
  }
  return out;
}

function change(path: string, before: unknown, after: unknown): FieldChange {
  return { path, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
}

/**
 * What a newer version allows that the older one didn't, one sentence each: the one implementation
 * (widen.ts), with the router's own reading of network destinations.
 */
// Specs as plain JSON (an EnvironmentSpec, or a stored or half-edited one): fields it doesn't know never widen.
export const widenings: (before: unknown, after: unknown) => string[] = wideningsWith({ parse: parseNetworkEntry, coveredBy });
