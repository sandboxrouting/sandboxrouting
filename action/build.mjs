// Bundles the action into dist/: every npm package and the router's own sources inlined, so the
// action runs with nothing installed. dist/ is committed (GitHub runs it from the repository);
// `node build.mjs --check` builds into a temp directory and fails if that differs from the committed
// files, so a source change can't ship with a stale bundle. dist/ holds the run action, setup/dist/
// the setup action.
import { build } from "esbuild";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const check = process.argv.includes("--check");
const root = check ? await mkdtemp(join(tmpdir(), "sbr-action-build-")) : ".";

const router = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

const common = {
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Provider SDKs the router loads only when asked (Modal, boxd, BoxLite, Beam) aren't bundled.
  external: ["modal", "@boxd-sh/sdk", "@boxlite-ai/boxlite", "@beamcloud/beam-js"],
  // ESM output still has the odd require() from bundled CommonJS packages.
  banner: { js: 'import { createRequire as __sbrCreateRequire } from "node:module"; const require = __sbrCreateRequire(import.meta.url);' },
  define: { __SBR_VERSION__: JSON.stringify(router.version) },
  legalComments: "none",
  logLevel: "warning",
};

// Each action's files sit under its own directory: runs.main is a path inside it.
await build({ ...common, entryPoints: { run: "src/entry/run.ts", "run-post": "src/entry/run-post.ts" }, outdir: join(root, "dist") });
await build({
  ...common,
  // sbr: the command the setup action puts on PATH.
  entryPoints: { setup: "src/entry/setup.ts", "setup-post": "src/entry/setup-post.ts", sbr: "../src/cli.ts" },
  outdir: join(root, "setup/dist"),
});

if (check) {
  const stale = [];
  for (const dir of ["dist", "setup/dist"]) {
    const built = (await readdir(join(root, dir))).sort();
    const committed = (await readdir(dir).catch(() => [])).sort();
    for (const name of new Set([...built, ...committed])) {
      const a = await readFile(join(root, dir, name)).catch(() => undefined);
      const b = await readFile(join(dir, name)).catch(() => undefined);
      if (!a || !b || !a.equals(b)) stale.push(join(dir, name));
    }
  }
  await rm(root, { recursive: true, force: true });
  if (stale.length) {
    console.error(`action: these files differ from what the sources build to: ${stale.join(", ")}\nRun "npm run bundle -w action" and commit the result.`);
    process.exit(1);
  }
}
