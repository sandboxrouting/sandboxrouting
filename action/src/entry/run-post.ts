import { postStep } from "../run.js";

// The post step never fails the job: what it can't kill, the sandbox's timeout and the router's sweep will.
postStep({ env: process.env }).catch((err: unknown) => process.stdout.write(`::warning::${String((err as Error)?.message ?? err).replace(/\n/g, "%0A")}\n`));
