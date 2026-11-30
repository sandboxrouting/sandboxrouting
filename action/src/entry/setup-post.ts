import { setupPostStep } from "../setup.js";

setupPostStep({ env: process.env }).catch((err: unknown) => process.stdout.write(`::warning::${String((err as Error)?.message ?? err).replace(/\n/g, "%0A")}\n`));
