// Opt-in browser smoke test of the Environments pages (not part of `npm test`): `npm run test:e2e`
// in dashboard/, after `npm run build`. It seeds a PGlite database (seed.mts), starts back on it
// with a secret store (so Compatibility and Builds work), starts the built dashboard against it,
// and drives Chromium through the editor: create with an invalid allow entry, save, reopen, the
// widening summary, a 409 from a second tab, History (compare, Import a draft, promote), Builds,
// Compatibility, the Environment filter on Sandboxes and Jobs, and a router key's environments.
// It fails on a console error, a page error, a failed request or an unexpected HTTP error.
//
// Needs Playwright with Chromium where Node can find it (a local or global install); without it
// the test says so and exits 0. E2E_SHOTS=<dir> saves a screenshot of each step there.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dashboard = join(here, "..", "..");
const back = join(dashboard, "..", "back");
const bin = (name) => join(dashboard, "..", "node_modules", ".bin", name);

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  try {
    return require("playwright");
  } catch {
    try {
      const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
      return require(join(root, "playwright"));
    } catch {
      return undefined;
    }
  }
}

const freePort = () =>
  new Promise((ok, fail) => {
    const s = createServer();
    s.on("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

async function waitFor(url, what) {
  for (let i = 0; i < 150; i++) {
    if (await fetch(url).then((r) => r.status < 500, () => false)) return;
    await new Promise((ok) => setTimeout(ok, 200));
  }
  throw new Error(`${what} didn't come up at ${url}`);
}

const children = [];
function start(cmd, args, opts) {
  const p = spawn(cmd, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  p.stdout.on("data", (d) => (log += d));
  p.stderr.on("data", (d) => (log += d));
  children.push(p);
  return { log: () => log };
}

const playwright = loadPlaywright();
if (!playwright) {
  console.log("skipped: Playwright isn't installed where Node can find it (npm i -g playwright && npx playwright install chromium)");
  process.exit(0);
}
if (!existsSync(join(dashboard, ".next", "BUILD_ID"))) {
  console.error("build the dashboard first: npm run build");
  process.exit(1);
}

const shotsDir = process.env["E2E_SHOTS"];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "sbr-dashboard-e2e-"));
const problems = [];
let browser;
let backProc;
let dashProc;
try {
  const admin = execFileSync(bin("tsx"), [join(here, "seed.mts"), join(work, "db")], { cwd: back, encoding: "utf8" }).trim();
  const backPort = await freePort();
  const dashPort = await freePort();
  backProc = start(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: back,
    env: { ...process.env, DATABASE_URL: `pglite:${join(work, "db")}`, PORT: String(backPort), HOST: "127.0.0.1", SBR_SECRETS_KEY: randomBytes(32).toString("base64") },
  });
  await waitFor(`http://127.0.0.1:${backPort}/v1/auth/config`, "back");
  dashProc = start(bin("next"), ["start", "-p", String(dashPort), "-H", "127.0.0.1"], {
    cwd: dashboard,
    env: { ...process.env, BACK_URL: `http://127.0.0.1:${backPort}`, ROUTER_PUBLIC_URL: "http://127.0.0.1:1" },
  });
  const base = `http://127.0.0.1:${dashPort}`;
  await waitFor(`${base}/login`, "the dashboard");

  browser = await playwright.chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  // Expected HTTP errors: a new name reads as 404 first, and the conflict step's save answers 409.
  // The browser's "Failed to load resource" console line repeats each one, so it isn't counted.
  const expected = (t) =>
    /Failed to load resource/.test(t) ||
    /HTTP 404 GET \S+\/api\/back\/environments\/(py-ci|gone-env) \{"error":\{"code":"not_found","message":"no environment/.test(t) ||
    /HTTP 409 PUT \S+\/api\/back\/environments\/py-ci \{"error":\{"code":"stale"/.test(t);
  const watch = (page, tag) => {
    page.on("console", (m) => m.type() === "error" && problems.push(`[${tag}] console: ${m.text()}`));
    page.on("pageerror", (e) => problems.push(`[${tag}] page error: ${e.message}`));
    page.on("requestfailed", (r) => problems.push(`[${tag}] request failed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
    page.on("response", async (r) => {
      if (r.status() >= 400) problems.push(`[${tag}] HTTP ${r.status()} ${r.request().method()} ${r.url()} ${(await r.text().catch(() => "")).slice(0, 200)}`);
    });
  };
  const shot = async (page, name) => {
    if (shotsDir) await page.screenshot({ path: join(shotsDir, `${name}.png`), fullPage: true });
  };
  const tab = (page, name) => page.getByRole("radio", { name, exact: true }).or(page.getByRole("button", { name, exact: true })).first();
  const step = (m) => console.log(`- ${m}`);

  const page = await ctx.newPage();
  watch(page, "tab 1");
  step("sign in with the admin key");
  await page.goto(`${base}/login`);
  await page.locator("input").first().fill(admin);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));

  step("Environments: empty, then a new one");
  await page.goto(`${base}/environments`);
  await page.getByText("No environments yet").waitFor();
  await shot(page, "01-environments-empty");
  await page.locator("#env-name").fill("py-ci");
  await page.getByRole("button", { name: "Set it up" }).click();
  await page.locator("#image").waitFor();
  await page.locator("#description").fill("Python CI box");
  await page.locator("#image").fill("python:3.12-slim");
  await page.locator("#cpu").fill("2");
  await tab(page, "Limited").click();
  await page.getByLabel("PyPI").check();
  await page.locator("#allow").fill("api.example.com\n*.example.org\nnot a host!!\n203.0.113.0/24");
  await page.locator("#script").fill("pip install -r requirements.txt");
  await page.getByRole("button", { name: "Repository", exact: true }).click();
  await page.getByLabel("Repository URL").fill("https://github.com/acme/app");
  await page.getByLabel("Ref", { exact: true }).fill("main");
  await page.getByRole("button", { name: "Review and save" }).click();
  await page.getByText("1 field needs fixing").waitFor();
  assert.match(await page.getByText(/line 3: "not a host!!"/).innerText(), /isn't|is not/);
  await shot(page, "02-invalid-allow");
  await page.locator("#allow").fill("api.example.com\n*.example.org\n203.0.113.0/24");
  await page.getByRole("button", { name: "Review and save" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("network may reach api.example.com").waitFor();
  await shot(page, "03-save-version-1");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved as version @1").waitFor();

  step("reopen: the form holds what was saved");
  await page.goto(`${base}/environments`);
  await page.getByRole("link", { name: "py-ci" }).click();
  await page.locator("#image").waitFor();
  assert.equal(await page.locator("#image").inputValue(), "python:3.12-slim");
  assert.equal(await page.locator("#cpu").inputValue(), "2");
  assert.equal(await page.locator("#allow").inputValue(), "api.example.com\n*.example.org\n203.0.113.0/24");
  assert.equal(await page.getByLabel("Repository URL").inputValue(), "https://github.com/acme/app");
  assert.equal(await page.getByLabel("PyPI").isChecked(), true);

  step("edit: the save dialog says what it widens");
  await page.locator("#allow").fill("api.example.com\n*.example.org\n203.0.113.0/24\nevil.example.net");
  await page.locator("#maxTimeoutSec").fill("7200");
  await page.getByRole("button", { name: "Review and save" }).click();
  await dialog.getByText("network may reach evil.example.net").waitFor();
  await shot(page, "04-save-widening");

  step("a second tab saves first: 409, then review mine against theirs");
  const page2 = await ctx.newPage();
  watch(page2, "tab 2");
  await page2.goto(`${base}/environments/py-ci`);
  await page2.locator("#description").fill("Python CI box (tab 2)");
  await page2.getByRole("button", { name: "Review and save" }).click();
  await page2.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
  await page2.getByText("Saved as version @2").waitFor();
  await page2.close();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Not saved: someone saved version @2 since you loaded @1").waitFor();
  await shot(page, "05-conflict");
  await page.getByRole("button", { name: "Review mine against @2" }).click();
  await dialog.getByText("Save over version @2").waitFor();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved as version @3").waitFor();

  step("History: compare, Import a draft, promote it");
  await tab(page, "History").click();
  await page.getByRole("button", { name: "Compare" }).first().click();
  await page.getByText(/@\d against current @3/).waitFor();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await page.getByLabel("environment.json").fill(JSON.stringify({ name: "py-ci", image: "python:3.13-slim", network: { mode: "none" }, setup: { script: "pip install -e ." } }));
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await page.getByRole("button", { name: "Save as draft" }).click();
  await page.getByText(/Saved as draft @4/).waitFor();
  await page.getByRole("button", { name: "Review", exact: true }).first().click();
  await page.getByText("Draft @4 against current @3").waitFor();
  await shot(page, "06-draft");
  await page.getByRole("button", { name: "Promote @4" }).click();
  await page.getByText(/^Version @4/).waitFor();

  step("Builds: Prepare now answers");
  await tab(page, "Builds").click();
  await page.getByText("Prepared builds").waitFor();
  await page.getByRole("button", { name: "Prepare now" }).click();
  await page.getByText(/Nothing was queued|queued|ready/).first().waitFor();
  await shot(page, "07-builds");

  step("Compatibility: every row, with its verdict");
  await tab(page, "Compatibility").click();
  await page.getByRole("button", { name: "Check" }).click();
  await page.getByText(/providers could make it|No provider could make it/).waitFor();
  assert.ok((await page.locator("tbody tr").count()) > 0, "Compatibility shows its rows");
  assert.ok(await page.getByRole("columnheader", { name: "Verdict" }).isVisible());
  await shot(page, "08-compatibility");
  // A form that doesn't parse: Check says where to look instead of doing nothing.
  await tab(page, "Definition").click();
  await page.locator("#cpu").fill("lots");
  await tab(page, "Compatibility").click();
  await page.getByRole("button", { name: "Check" }).click();
  await page.getByText("The definition has fields to fix first").waitFor();
  await tab(page, "Definition").click();
  await page.locator("#cpu[aria-invalid=true]").waitFor();

  step("Sandboxes and Jobs: the Environment column and filter");
  await page.goto(`${base}/sandboxes`);
  await page.getByText("sbr_e2e_b").waitFor();
  await page.getByLabel("Environment").selectOption("py-ci");
  await page.getByText("sbr_e2e_b").waitFor({ state: "detached" });
  await page.getByText("sbr_e2e_a").waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.getByRole("link", { name: "py-ci@1" }).waitFor();
  await page.goto(`${base}/jobs`);
  await page.getByText("job_e2e_b").waitFor();
  await page.getByLabel("Environment").selectOption("py-ci");
  await page.getByText("job_e2e_b").waitFor({ state: "detached" });
  await page.getByText("job_e2e_a").waitFor();

  step("A link to an environment that isn't there says so, and offers to make it");
  await page.goto(`${base}/environments/gone-env`);
  await page.getByText(/There's no environment named gone-env/).waitFor();
  assert.equal(await page.locator("#cpu").count(), 0, "no editor for a name nobody asked to create");
  await page.getByRole("button", { name: "Create gone-env" }).click();
  await page.getByText("Nothing is saved under this name yet.", { exact: false }).waitFor();

  step("API keys: a router key's environments");
  await page.goto(`${base}/keys`);
  await page.getByPlaceholder(/ci-runner/).fill("agent");
  await tab(page, "Router").click();
  await page.locator("#key-environments").fill("py-*, bad name!");
  await page.getByText(/"name!" isn't an environment name or glob/).waitFor();
  await page.locator("#key-environments").fill("py-*, other-env");
  await page.getByRole("button", { name: "Make key" }).click();
  await page.getByText(/router key made/i).waitFor();
  await page.locator("tbody tr").filter({ hasText: "agent" }).getByText("py-*, other-env").waitFor();
  await shot(page, "09-keys");

  const real = problems.filter((p) => !expected(p));
  assert.deepEqual(real, [], `the browser saw:\n${real.join("\n")}`);
  console.log("ok: the Environments pages work end to end");
} catch (err) {
  console.error(err);
  if (backProc) console.error(`--- back\n${backProc.log().slice(-2000)}`);
  if (dashProc) console.error(`--- dashboard\n${dashProc.log().slice(-2000)}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const c of children) {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  rmSync(work, { recursive: true, force: true });
}
