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

export {
  SandboxRouter,
  createRouter,
  checkCallerSpec,
  checkCallerVersion,
  environmentStoreFor,
  SECRETS_KEY,
  SECRET_PROTECTION_KEY,
  ENVIRONMENT_KEY,
  type RouterOptions,
  type CreateOptions,
  type ProviderStatus,
  type SandboxView,
  type StrategyInfo,
  type EnvironmentsApi,
  type EnvironmentPlanReport,
  type PrepareReport,
  type ScheduledChecksOptions,
  type ScheduledChecksReport,
  PURPOSE_KEY,
} from "./core/router.js";
export type * from "./core/environments/types.js";
export { LOCKABLE_FIELDS, NETWORK_MODE_WIDTH, NETWORK_ENFORCEMENT_STRENGTH } from "./core/environments/types.js";
export {
  FileEnvironmentStore,
  MemoryEnvironmentStore,
  loadEnvironment,
  parseEnvironmentRef,
  canonicalJson,
  environmentHash,
  contentVersion,
  isWritable,
  parseWrite,
  type EnvironmentStore,
  type WritableEnvironmentStore,
  type FileEnvironmentStoreOptions,
} from "./core/environments/store.js";
export { diffEnvironments, widenings, type FieldChange } from "./core/environments/diff.js";
export { mergeEnvironment, narrows, type MergeResult } from "./core/environments/merge.js";
export { environmentPlan, repoVia, isGitHub } from "./core/environments/plan.js";
export { networkFacet, networkSteps, proxyLock, restricts, ROUTER_PROXY_UNAVAILABLE, DEFAULT_MIN_ENFORCEMENT, type NetworkSteps } from "./core/environments/network.js";
export { compileNetwork, entryText, sameNetwork, METADATA_ENDPOINTS } from "./core/environments/compile.js";
export { egressProblem, locksEgress } from "./core/environments/egress.js";
export { NETWORK_PRESETS, expandPresets, presetTable, type NetworkPreset } from "./core/environments/presets.js";
export { checkEnvironment, type CheckOptions, type CheckRow, type CheckResult, type ProviderCheck, type EnvironmentCheckReport } from "./core/environments/check.js";
export {
  checkDue,
  checkKey,
  checkRecords,
  checkViews,
  latestChecks,
  networkCheckFailures,
  recordCheck,
  type CheckFacet,
  type CheckRecord,
  type CheckView,
  type CheckScheduleEntry,
  type FailedRow,
  type LastCheck,
  type NetworkCheckFailure,
} from "./core/environments/checks.js";
export { environmentSourceSchema, environmentStoredSchema, networkPolicySchema, ENVIRONMENT_NAME } from "./core/environments/schema.js";
export { parseNetworkEntry, covers, type NetworkEntry } from "./core/environments/entries.js";
export { BringUpError, fetchRepoArchive, type BringUpTransport, type BringUpOutcome, type BringUpNetwork } from "./core/environments/bringup.js";
export { buildStatus, transitionBuild, type BuildRecord, type BuildState, type BuildStatus, type BuildView, type BuildEvent } from "./core/environments/builds.js";
export { widerNetwork } from "./core/environments/switch.js";
export { imageBuilderTarget, imageBuildProblem, imageTag, canUseImage, deleteFromRegistry, parseImageRef, IMAGE_TARGET, type ImageBuilderOptions } from "./core/environments/image.js";
export { importFromRepo, REPO_DEFINITION } from "./core/environments/import.js";
export { pushArchive } from "./client/transfer.js";
export { Sandbox } from "./core/sandbox.js";
export type { RouterApi, RouterEnvironmentsApi, SandboxHandle } from "./core/api.js";
export { connectRouter, RemoteRouter, RemoteSandbox, type ConnectOptions } from "./client/remote.js";
export { staticToken, type Auth } from "./client/auth.js";
export { loadConfig, loadConfigFile, parseConfig, configSchema, strategyNameFor, type RouterConfig, type ProviderConfig, type RoutingConfig, type JobPolicy, type EnvironmentsConfig } from "./core/config.js";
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
export { HttpBrokerClient, type BrokerCapabilities, type BrokerClient, type GrantRequest, type GrantSecret, type HttpBrokerOptions, type ProxyInfo } from "./broker/client.js";
export { CertificateAuthority, generateCa, loadOrCreateCa, type CaMaterial } from "./broker/ca.js";
export { ForwardProxy, proxyToken, type ForwardProxyOptions, type ProxyAuditEvent, type ProxyGrant } from "./broker/proxy.js";
export { decide as decideDestination, fromWireNetwork, isInternalAddress, toWireNetwork, type ProxyLookup, type WireNetwork } from "./broker/policy.js";
export { defineProvider } from "./providers/util.js";
export * from "./providers/index.js";
export { createServer } from "./server/http.js";
export { createMcpServer } from "./mcp/server.js";
export { reportingLedger, ReportingLedger, Reporter, FileOutbox, MemoryOutbox, type ReportStatus, type Outbox } from "./report/index.js";
