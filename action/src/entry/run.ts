import { runStep } from "../run.js";

runStep({ env: process.env }).then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    process.stdout.write(`::error::${String((err as Error)?.message ?? err).replace(/\n/g, "%0A")}\n`);
    process.exitCode = 1;
  },
);
