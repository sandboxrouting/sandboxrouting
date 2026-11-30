import { createRequire as __sbrCreateRequire } from "node:module"; const require = __sbrCreateRequire(import.meta.url);

// src/entry/setup.ts
import { dirname, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";

// src/setup.ts
import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// ../src/client/remote.ts
var MAX_BODY_BYTES = 24 * 1024 * 1024;

// src/actions.ts
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { EOL } from "node:os";
function input(env, name) {
  const v = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`]?.trim();
  return v ? v : void 0;
}
function appendKeyValue(env, fileVar, key, value) {
  const file = env[fileVar];
  if (!file) throw new Error(`${fileVar} isn't set: is this running in GitHub Actions?`);
  let delimiter;
  do
    delimiter = `sbr_${randomBytes(8).toString("hex")}`;
  while (value.includes(delimiter));
  appendFileSync(file, `${key}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`);
}
var saveState = (env, key, value) => appendKeyValue(env, "GITHUB_STATE", key, value);
var exportVariable = (env, key, value) => appendKeyValue(env, "GITHUB_ENV", key, value);
function addPath(env, dir) {
  const file = env["GITHUB_PATH"];
  if (!file) throw new Error("GITHUB_PATH isn't set: is this running in GitHub Actions?");
  appendFileSync(file, `${dir}${EOL}`);
}
var escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
var Commands = class {
  constructor(out = process.stdout) {
    this.out = out;
  }
  out;
  /** Hides `secret` in every later log line, each line of a multi-line one too. */
  mask(secret) {
    if (!secret) return;
    for (const line of secret.split(/\r?\n/)) if (line.trim()) this.out.write(`::add-mask::${escapeData(line)}${EOL}`);
  }
  info(s) {
    this.out.write(`${s}${EOL}`);
  }
  warning(s) {
    this.out.write(`::warning::${escapeData(s)}${EOL}`);
  }
  error(s) {
    this.out.write(`::error::${escapeData(s)}${EOL}`);
  }
  group(title) {
    this.out.write(`::group::${escapeData(title)}${EOL}`);
  }
  endGroup() {
    this.out.write(`::endgroup::${EOL}`);
  }
};

// src/inputs.ts
var DEFAULT_ROUTER_URL = "https://mcp.sandboxrouting.com";

// src/setup.ts
var STATE_INSTANCE = "instance";
var STATE_CLEANUP = "cleanup";
async function setupStep(deps) {
  const { env } = deps;
  const cmd = new Commands(deps.stdout ?? process.stdout);
  const url = input(env, "router-url") ?? DEFAULT_ROUTER_URL;
  const token = input(env, "router-key");
  const cleanup = (input(env, "cleanup") ?? "true").toLowerCase() !== "false";
  const bin = join(env["RUNNER_TEMP"] ?? "/tmp", "sandboxrouting-bin");
  await mkdir(bin, { recursive: true });
  const wrapper = join(bin, "sbr");
  await writeFile(wrapper, `#!/bin/sh
exec node ${JSON.stringify(deps.cliPath)} "$@"
`);
  await chmod(wrapper, 493);
  addPath(env, bin);
  const instance = randomUUID();
  exportVariable(env, "SBR_ROUTER_URL", url);
  exportVariable(env, "SBR_JOB_INSTANCE", instance);
  if (token) {
    cmd.mask(token);
    exportVariable(env, "SBR_TOKEN", token);
  } else if (!env["SBR_TOKEN"]) {
    cmd.warning("no router-key input and no SBR_TOKEN: sbr's calls will be refused unless the router takes anonymous ones");
  }
  saveState(env, STATE_INSTANCE, instance);
  saveState(env, STATE_CLEANUP, String(cleanup));
  cmd.info(`sbr is on PATH, talking to ${url}`);
  return 0;
}

// src/entry/setup.ts
setupStep({ env: process.env, cliPath: join2(dirname(fileURLToPath(import.meta.url)), "sbr.mjs") }).then(
  (code) => process.exitCode = code,
  (err) => {
    process.stdout.write(`::error::${String(err?.message ?? err).replace(/\n/g, "%0A")}
`);
    process.exitCode = 1;
  }
);
