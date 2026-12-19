// The network facet: whether and how one provider can honour a merged spec's network policy.
// Phase 1 honours only `open` (with no deny list): nothing in the router can enforce a limit yet,
// so a `limited` or `none` policy, or a deny list, makes every provider skip rather than let anyone
// believe in a lock that doesn't exist. Provider-enforced and router-enforced policies replace this
// function's body (docs/environments-plan.md, phases 2 and 3); its signature is the contract.

import type { ProviderAdapter } from "../types.js";
import type { EnvironmentPlanContext, NetworkPlan, NetworkPolicy } from "./types.js";

export const NETWORK_NOT_ENFORCED = "network policies are not enforced yet";

/**
 * How `adapter` would honour `policy` (the merged one; undefined means open), or why it can't, as
 * the sentence `sbr route` shows after "environment <name>: ".
 */
export function networkFacet(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext): NetworkPlan | { problem: string } {
  void adapter;
  void ctx;
  const mode = policy?.mode ?? "open";
  if (mode === "open" && !policy?.deny?.length) return { mode: "open", enforcement: "none" };
  if (mode === "open") return { problem: `network "open" with a deny list: ${NETWORK_NOT_ENFORCED}` };
  return { problem: `network "${mode}": ${NETWORK_NOT_ENFORCED}` };
}
