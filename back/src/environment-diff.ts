// What changed between two versions of an environment, field by field (docs/environments-plan.md,
// section 11). Pure, so the dashboard's editor runs the same code back writes to
// environment_events: it imports this file through the @sandboxrouting/back package
// (`@sandboxrouting/back/environment-diff`). It imports nothing, so the browser bundle gets this
// file alone.
//
// What a version allows that the one before didn't is the router's own `widenings`
// (src/core/environments/widen.ts), which back (through router.ts), the dashboard and every router
// surface share.

type Json = unknown;
type Obj = Record<string, Json>;

const isObj = (v: Json): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON with object keys sorted, so equal content compares equal. */
export function stableJson(v: Json): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableJson(x))).join(",")}]`;
  const entries = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(",")}}`;
}

export interface SpecChange {
  /** Dotted path into the spec, e.g. `network.allow` or `env.HF_TOKEN`. Arrays change as a whole. */
  path: string;
  /** Absent: the field is new. */
  before?: Json;
  /** Absent: the field was removed. */
  after?: Json;
}

const pathOf = (base: string, key: string) => (base ? `${base}.${key}` : key);

/** Every field that differs, objects walked key by key, arrays and values compared whole. */
export function specChanges(before: Json, after: Json, base = ""): SpecChange[] {
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => {
      const a = before[k];
      const b = after[k];
      if (a === undefined && b === undefined) return [];
      if (a === undefined) return [{ path: pathOf(base, k), after: b }];
      if (b === undefined) return [{ path: pathOf(base, k), before: a }];
      return specChanges(a, b, pathOf(base, k));
    });
  }
  if (stableJson(before) === stableJson(after)) return [];
  return [{ path: base || "(spec)", ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) }];
}
