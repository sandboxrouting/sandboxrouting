// SDK entry point.
//
//   import { createRouter } from "sandboxrouting";
//   const router = await createRouter();
//   const sbx = await router.create({ timeoutSec: 600 });
//   const r = await sbx.commands.run("echo hi");
//   await sbx.kill();
//
//   // The same operations on a router elsewhere (the hosted one, or `sbr serve`):
//   const remote = await connectRouter({ url: "https://mcp.sandboxrouting.com", token: process.env.SBR_TOKEN });
//
//   // Work that survives a box dying or running out: see docs/routing.md.
//   await router.jobs.run({ steps: [{ run: "make" }, { run: "make test" }] });

export { SandboxRouter, createRouter, checkCallerSpec, SECRETS_KEY, SECRET_PROTECTION_KEY, type RouterOptions, type CreateOptions, type ProviderStatus, type SandboxView, type StrategyInfo } from "./core/router.js";
export { Sandbox } from "./core/sandbox.js";
export type { RouterApi, SandboxHandle } from "./core/api.js";
export { connectRouter, RemoteRouter, RemoteSandbox, type ConnectOptions } from "./client/remote.js";
export { staticToken, type Auth } from "./client/auth.js";
export { loadConfig, parseConfig, configSchema, strategyNameFor, type RouterConfig, type ProviderConfig, type RoutingConfig, type JobPolicy } from "./core/config.js";
export { FileLedger, MemoryLedger, type Ledger, type LedgerData, type ProviderMark, type HealthSample } from "./core/ledger.js";
export { SandboxRouterError, NoProviderAvailableError, ConflictError, classify, type ErrorKind, type RouteAttempt } from "./core/errors.js";
export { freeStatus, monthWindow, type FreeStatus } from "./core/metering.js";
export {
  Secrets,
  SecretError,
  OpCliResolver,
  OpSdkResolver,
  isSecretRef,
  hasSecretRefs,
  onePasswordResolver,
  type SecretsOptions,
  type SecretResolver,
  type SecretListing,
  type SecretErrorKind,
  type Resolved,
} from "./core/secrets/index.js";
export { availability, quotaState, type Availability, type QuotaState } from "./core/marks.js";
export { plan, eligibility, type Plan, type PlanEntry, type Lane } from "./core/policy.js";
export type { Billing, Candidate, ProviderHealth, RoutingContext, RoutingStrategy, StrategyResult } from "./core/routing/types.js";
export { StrategyRegistry } from "./core/routing/registry.js";
export { builtinStrategies } from "./core/routing/strategies.js";
export { providerHealth } from "./core/health.js";
export { effectiveState, transition, type SandboxState, type EffectiveState, type SandboxRecord } from "./core/state.js";
export { effectiveJobState, checkJobSpec } from "./core/jobs/state.js";
export { JobManager } from "./core/jobs/manager.js";
export { FileCheckpointStore, MemoryCheckpointStore } from "./core/jobs/checkpoint.js";
export { moveSandbox } from "./core/jobs/move.js";
export type * from "./core/jobs/types.js";
export type * from "./core/types.js";
export { ISOLATION_STRENGTH, SANDBOX_OS, SECRET_PROTECTION_STRENGTH } from "./core/types.js";
export { SECRET_PRESETS, SECRET_PROTECTIONS, normalizeSecrets, planSecrets, type Binding, type SecretPreset, type SecretPlan, type Delivery } from "./core/secrets/bindings.js";
export { Broker, LocalBrokerClient, type BrokerOptions, type AuditEvent } from "./broker/server.js";
export { HttpBrokerClient, type BrokerClient, type GrantRequest, type GrantSecret, type HttpBrokerOptions } from "./broker/client.js";
export { defineProvider } from "./providers/util.js";
export * from "./providers/index.js";
export { createServer } from "./server/http.js";
export { createMcpServer } from "./mcp/server.js";
export { reportingLedger, ReportingLedger, Reporter, FileOutbox, MemoryOutbox, type ReportStatus, type Outbox } from "./report/index.js";
