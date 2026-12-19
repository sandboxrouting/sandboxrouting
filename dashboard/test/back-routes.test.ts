// Every call a page makes to back goes through app/api/back/, which forwards only the paths in
// lib/back-routes.ts. A call missing there is a 404 in the browser ("no such endpoint"): the
// Builds tab and the 1Password connection once were. The calls below are each api()/usePoll()
// in the pages; the scan at the end fails when a page calls a path this list doesn't know.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backRouteAllowed, type Method } from "@/lib/back-routes";

const CALLS: [Method, string][] = [
  ["GET", "me"],
  ["GET", "usage"],
  ["GET", "providers"],
  ["GET", "sandboxes"],
  ["GET", "jobs"],
  ["GET", "refusals"],
  ["GET", "keys"],
  ["GET", "credentials"],
  ["GET", "config"],
  ["GET", "environments"],
  ["GET", "environments/py-ci"],
  ["GET", "environments/py-ci/versions"],
  ["GET", "environments/py-ci/events"],
  ["GET", "environments/py-ci/builds"],
  ["PUT", "environments/py-ci"],
  ["DELETE", "environments/py-ci"],
  ["POST", "environments/py-ci/promote"],
  ["POST", "environments/py-ci/plan"],
  ["POST", "environments/py-ci/prepare"],
  ["POST", "keys"],
  ["POST", "keys/0b0e6c1e-1111-4a4a-9c9c-123456789abc/revoke"],
  ["PUT", "config"],
  ["PUT", "credentials/e2b"],
  ["DELETE", "credentials/e2b"],
  ["PUT", "onepassword"],
  ["DELETE", "onepassword"],
];

describe("the paths the browser may reach in back", () => {
  it.each(CALLS)("%s %s", (method, path) => {
    expect(backRouteAllowed(method, path)).toBe(true);
  });

  it("nothing else", () => {
    expect(backRouteAllowed("GET", "operator/stats")).toBe(false);
    expect(backRouteAllowed("POST", "environments/py-ci/builds")).toBe(false);
    expect(backRouteAllowed("DELETE", "keys")).toBe(false);
    expect(backRouteAllowed("GET", "environments/../keys")).toBe(false);
    expect(backRouteAllowed("PUT", "environments/Py")).toBe(false);
  });

  it("every path a page calls is in the list above", () => {
    const root = join(import.meta.dirname, "..");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
      });
    const known = new Set(CALLS.map(([, p]) => p.replace("py-ci", "${name}").replace(/keys\/[0-9a-f-]{36}/, "keys/${k.id}")));
    const called = new Set<string>();
    for (const f of ["app", "components", "lib"].flatMap((d) => files(join(root, d)))) {
      for (const m of readFileSync(f, "utf8").matchAll(/\b(?:api|usePoll)(?:<[^>]*>)?\(\s*[`"]([^`"?]+)/g)) called.add(m[1]!.replace(/\$\{pathOf\(entry\)\}/, "credentials/e2b"));
    }
    const unknown = [...called].filter((p) => !known.has(p) && !p.startsWith("${"));
    expect(unknown).toEqual([]);
  });
});
