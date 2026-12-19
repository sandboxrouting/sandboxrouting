// What the hosted router takes from the router's own sources (../../../src). Like ../router.ts,
// the one place these paths are written.
export { SandboxRouter, OWNER_KEY, ENVIRONMENT_KEY, checkCallerVersion, type EnvironmentPlanReport, type PrepareReport } from "../../../src/core/router.js";
export type { EnvironmentSpec } from "../../../src/core/environments/types.js";
export type { EnvironmentCheckReport } from "../../../src/core/environments/checks.js";
export { emptyLedger, type Ledger, type LedgerData } from "../../../src/core/ledger.js";
export { validateRecord } from "../../../src/core/state.js";
export { BUILD_STATES, buildKey, type BuildRecord, type BuildView } from "../../../src/core/environments/builds.js";
export { validateJob } from "../../../src/core/jobs/state.js";
export { SandboxRouterError } from "../../../src/core/errors.js";
export type { ProviderAdapter, SandboxSpec } from "../../../src/core/types.js";
export { handleRequest } from "../../../src/server/http.js";
export { createMcpServer } from "../../../src/mcp/server.js";
export { observeInto, providerSnapshots } from "../../../src/report/reporter.js";
export { newOutbox, type OutboxData } from "../../../src/report/outbox.js";
export { hostedAdapters } from "../../../src/hosted/catalog.js";
export { toRouterConfig } from "../../../src/hosted/config.js";
export { Secrets, OpSdkResolver, type OpSdkOptions } from "../../../src/core/secrets/index.js";
export type { RouterConfig } from "../../../src/core/config.js";
export { checkGrant, BrokerError } from "../../../src/broker/server.js";
export type { BrokerClient, GrantRequest, GrantSecret } from "../../../src/broker/client.js";
export type { WireNetwork } from "../../../src/broker/policy.js";
export { forwardGateway, parseGatewayPath, redactGatewayPath, sendJson } from "../../../src/broker/gateway.js";
