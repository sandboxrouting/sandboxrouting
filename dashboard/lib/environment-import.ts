// Importing a definition someone keeps in a repository (.sandboxrouting/environment.json, the
// file `sbr environment create --from repo:` reads): pasted on the environment page, checked
// here for what a person can fix before sending, then saved by back as a draft, which nobody can
// use until a person promotes it. back checks the definition itself.
import type { Spec } from "./environment-form";

/** What back takes in one save (PUT /v1/environments/:name). */
export const IMPORT_LIMIT_BYTES = 512 * 1024;

export type Imported = { ok: true; spec: Spec; renamedFrom?: string } | { ok: false; message: string };

/** The pasted file as a definition of `name`: its own `name` doesn't bind (the page's does), and it holds references, never values. */
export function parseImport(text: string, name: string): Imported {
  const raw = text.trim();
  if (!raw) return { ok: false, message: "Paste the contents of .sandboxrouting/environment.json." };
  if (new TextEncoder().encode(raw).length > IMPORT_LIMIT_BYTES) return { ok: false, message: "That is more than 512 KiB; a definition is much smaller." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, message: `That isn't JSON: ${(err as Error).message}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, message: "A definition is a JSON object ({ \"image\": …, \"setup\": … })." };
  const spec = { ...(parsed as Spec) };
  const secrets = spec["secrets"];
  if (secrets && typeof secrets === "object") {
    for (const [k, v] of Object.entries(secrets as Record<string, unknown>)) {
      if (v && typeof v === "object" && "value" in v) return { ok: false, message: `secrets.${k} holds a value. A definition names where a secret is (a reference such as op://…), never the secret itself.` };
    }
  }
  const own = spec["name"];
  spec["name"] = name;
  return typeof own === "string" && own !== name ? { ok: true, spec, renamedFrom: own } : { ok: true, spec };
}
