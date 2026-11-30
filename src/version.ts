import { readFileSync } from "node:fs";

/** sandboxrouting's version, read from its own package.json: the one place it is written. */
/** Set by bundlers (the GitHub Action's build), where no package.json sits beside the code. */
declare const __SBR_VERSION__: string | undefined;

export function packageVersion(): string {
  if (typeof __SBR_VERSION__ === "string") return __SBR_VERSION__;
  // src/version.ts and dist/version.js both sit one level below package.json.
  cached ??= (
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string }
  ).version;
  return cached;
}
let cached: string | undefined;
