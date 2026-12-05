// Starts the hosted broker from environment variables only (a third service from back's image:
// node back/dist/broker.js). It reads the grants the hosted router writes and never changes the
// schema. Point the hosted router's SBR_BROKER_URL at this service's public URL.
//
//   DATABASE_URL        postgres://… (required), or pglite:<dir> for a local try
//   SBR_KMS_KEY         projects/…/cryptoKeys/… — opens the accounts' saved 1Password connections, or
//   SBR_SECRETS_KEY     32 bytes base64 (self-hosting; SBR_SECRETS_OLD_KEYS as in back). One is required.
//   PORT, HOST          default 8789, 0.0.0.0
//   DATABASE_POOL_MAX   connections this process opens at most (default 4)
//
// Every outgoing connection goes through the egress guard, and it refuses to start if the guard
// doesn't hold. Only Cloud KMS and its metadata-server token bypass it.

import { Agent } from "undici";
import { openDb } from "../db.js";
import { checkMigrations } from "../migrate.js";
import { secretBoxFromEnv } from "../secrets.js";
import { installEgressGuard } from "../hosted-router/egress.js";
import { createBrokerServer } from "./server.js";

declare const __SBR_ROUTER_VERSION__: string | undefined;
const version = typeof __SBR_ROUTER_VERSION__ === "string" ? __SBR_ROUTER_VERSION__ : "dev";

const env = process.env;
const fail = (msg: string): never => {
  console.error(`broker: ${msg}`);
  process.exit(1);
};

installEgressGuard();
const probe = await fetch("http://127.0.0.1/").then(
  () => "answered",
  (err: unknown) => String((err as { cause?: { code?: string } }).cause?.code ?? ""),
);
if (probe !== "ESBR_EGRESS") fail(`the egress guard didn't hold on Node ${process.version} (a loopback fetch gave "${probe}"); not starting`);

const direct = new Agent();
const directFetch = ((input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, dispatcher: direct } as unknown as RequestInit)) as typeof fetch;
const secrets = secretBoxFromEnv(env, { fetch: directFetch });
if (!secrets) fail("set SBR_KMS_KEY or SBR_SECRETS_KEY: the broker opens the 1Password connections accounts save");

env["DATABASE_POOL_MAX"] ??= "4";
const url = env["DATABASE_URL"] ?? fail("DATABASE_URL is required");
const db = await openDb(url);
const pending = await checkMigrations(db);
if (pending.length) fail(`migration${pending.length === 1 ? "" : "s"} ${pending.join(", ")} not run yet: start back (or run "node back/dist/cli.js migrate") first`);

const server = createBrokerServer({ db, secrets: secrets!, version });
// A model's answer can stream for minutes: Cloud Run's request timeout is the limit, not Node's.
server.requestTimeout = 0;
const port = Number(env["PORT"] ?? 8789);
server.listen(port, env["HOST"] ?? "0.0.0.0", () => console.log(`broker: ${version} listening on :${port}`));

const stop = () => {
  server.close(() => void db.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
