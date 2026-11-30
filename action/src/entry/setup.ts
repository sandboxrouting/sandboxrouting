import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setupStep } from "../setup.js";

setupStep({ env: process.env, cliPath: join(dirname(fileURLToPath(import.meta.url)), "sbr.mjs") }).then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    process.stdout.write(`::error::${String((err as Error)?.message ?? err).replace(/\n/g, "%0A")}\n`);
    process.exitCode = 1;
  },
);
