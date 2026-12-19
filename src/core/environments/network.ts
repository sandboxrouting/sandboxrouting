// The network facet: whether and how one provider can honour a merged spec's network policy
// (docs/environments-plan.md 6.4), and the policies the router hands the adapter at create, after
// create and after setup (6.6). Three ways to enforce `limited`, best first:
//
//   provider  the provider's own egress control, exactly the requested set (egress.ts) — or, for
//             Docker, the egress proxy the adapter runs for the box (`router`, enforced outside it)
//   router    the box's egress locked to the router's forward proxy, which enforces the list per
//             grant. Not built yet: phase 3 flips `EnvironmentPlanContext.routerProxy`
//   advisory  proxy variables only; only when the policy says `minEnforcement: "advisory"`
//
// `none` needs the provider's deny-all (or an operator's declaration). `open` needs nothing, except
// a deny list, which needs the provider's. Pure.

import type { ProviderAdapter } from "../types.js";
import { compileNetwork, sameNetwork } from "./compile.js";
import { egressProblem } from "./egress.js";
import { narrows } from "./merge.js";
import { NETWORK_ENFORCEMENT_STRENGTH, type CompiledNetwork, type EnvironmentPlanContext, type NetworkEnforcement, type NetworkPlan, type NetworkPolicy } from "./types.js";

/** Why the router path isn't available yet: the forward proxy is phase 3 (shared with brokered secrets' phase 4). */
export const ROUTER_PROXY_UNAVAILABLE = "the router's proxy isn't built yet (phase 3)";
/** The weakest enforcement a `limited` policy accepts when it doesn't say. */
export const DEFAULT_MIN_ENFORCEMENT: NetworkEnforcement = "router";

/** Whether the policy asks for anything at all (`open` with no deny list doesn't). */
export function restricts(policy: NetworkPolicy | undefined): policy is NetworkPolicy {
  return policy !== undefined && (policy.mode !== "open" || Boolean(policy.deny?.length));
}

/** How the provider's own control (or Docker's egress proxy) would enforce it, when it can. */
function nativePlan(n: CompiledNetwork, adapter: ProviderAdapter): { enforcement: NetworkEnforcement; via: string } | { problem: string } {
  const problem = egressProblem(n, adapter.info);
  if (problem) return { problem };
  const eg = adapter.info.egress!;
  if (eg.setAt === "after-create" && !adapter.setNetwork) return { problem: `${adapter.info.id} sets egress after create, and its adapter can't` };
  if (eg.control === "force-proxy") return { enforcement: "router", via: `${adapter.info.id}'s egress proxy` };
  return { enforcement: "provider", via: eg.setAt === "after-create" ? `${adapter.info.id}'s egress policy, set right after create` : `${adapter.info.id}'s egress policy` };
}

/**
 * How `adapter` would honour `policy` (the merged one, presets expanded; undefined means open), or
 * why it can't, as the sentence `sbr route` shows after "environment <name>: ". `setup` is the
 * environment's setup network (6.6), when it has one.
 */
export function networkFacet(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup?: NetworkPolicy): NetworkPlan | { problem: string } {
  const id = adapter.info.id;
  const mode = policy?.mode ?? "open";
  const runtime = facetFor(policy, adapter, ctx);
  if ("problem" in runtime) return runtime;
  if (setup === undefined) return runtime;
  const sc = compileNetwork(setup);
  if (sameNetwork(sc, compileNetwork(policy))) return runtime;
  // A setup network that differs: applied at create, replaced by the runtime one after setup.
  const switchable = runtime.enforcement !== "advisory" && Boolean(adapter.info.egress?.liveUpdate && adapter.setNetwork) && runtime.enforcement !== "none";
  if (switchable) {
    const forSetup = facetFor(setup, adapter, ctx);
    if ("problem" in forSetup) return { problem: `setup network "${setup.mode}": ${forSetup.problem.replace(/^network "[a-z]+": /, "")}` };
    return { ...runtime, via: `${runtime.via ?? id}; the setup network until setup ends` };
  }
  // Can't switch: fine only when setup asks for no more than the box will have anyway.
  const wider = policy ? narrows(policy, setup) : undefined;
  if (wider === undefined) return runtime;
  return { problem: `network "${mode}": the setup network is wider (${wider}), and ${id} can't narrow egress after setup` };
}

function facetFor(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext): NetworkPlan | { problem: string } {
  const id = adapter.info.id;
  const mode = policy?.mode ?? "open";
  if (!restricts(policy)) return { mode, enforcement: "none" };
  const n = compileNetwork(policy);
  const min = policy.minEnforcement ?? DEFAULT_MIN_ENFORCEMENT;
  const declared = ctx.declared?.[id];
  const label = `network "${mode}"`;

  if (declared === "none") {
    if (n.mode === "none") return { mode, enforcement: "provider", via: `declared (providers.${id}.network.declared)` };
    return { problem: `${label}: ${id} is declared with no egress at all (providers.${id}.network.declared), which would break it` };
  }

  const native = nativePlan(n, adapter);
  if (!("problem" in native)) {
    if (n.mode === "limited" && NETWORK_ENFORCEMENT_STRENGTH[native.enforcement] < NETWORK_ENFORCEMENT_STRENGTH[min]) {
      return { problem: `${label}: ${id} enforces it through ${native.via} (${native.enforcement}), weaker than minEnforcement "${min}"` };
    }
    return { mode, ...native };
  }

  // The router's proxy: a box locked to it (one host) has the list enforced there.
  const proxy = ctx.routerProxy ?? { available: false as const, reason: ROUTER_PROXY_UNAVAILABLE };
  const eg = adapter.info.egress;
  const canLock =
    declared === "egress-to-proxy" ||
    (eg !== undefined && eg.control === "allowlist" && eg.enforced === "outside" && (eg.setAt === "create" || eg.setAt === "after-create") && eg.match.some((m) => m === "host" || m === "ip" || m === "cidr4"));
  if (proxy.available && canLock && NETWORK_ENFORCEMENT_STRENGTH.router >= NETWORK_ENFORCEMENT_STRENGTH[min]) {
    return { mode, enforcement: "router", via: declared === "egress-to-proxy" ? "the router's proxy (declared)" : "the router's proxy" };
  }
  if (proxy.available && min === "advisory" && n.mode === "limited") return { mode, enforcement: "advisory", via: "proxy variables only" };

  let why: string | undefined;
  if (min === "provider") why = `minEnforcement "provider" rules out the router's proxy`;
  else if (!canLock) why = eg && eg.control !== "none" ? `and it can't lock its egress to the router's proxy` : undefined;
  else if (!proxy.available) why = declared === "egress-to-proxy" ? `providers.${id}.network.declared is "egress-to-proxy", but ${proxy.reason}` : proxy.reason;
  return { problem: `${label}: ${native.problem}${why === undefined ? "" : why.startsWith("and ") ? `, ${why}` : `; ${why}`}` };
}

/** What the router hands the adapter, and when (6.6): at create, right after create, and after setup. */
export interface NetworkSteps {
  /** `ResolvedSpec.compiledNetwork`, for `setAt: "create"`. */
  create?: CompiledNetwork;
  /** Applied with `setNetwork` and confirmed before anything runs in the box, for `setAt: "after-create"`. */
  afterCreate?: CompiledNetwork;
  /** Applied with `setNetwork` and confirmed once setup and the ready check passed: the runtime policy, when the setup network differed. */
  afterSetup?: CompiledNetwork;
}

/**
 * The steps for a provider the facet accepted natively (provider-enforced or Docker's proxy).
 * Nothing for `open`, for the router-proxy path (phase 3) or for a provider that can't express it:
 * an adapter that can't express a policy never receives it.
 */
export function networkSteps(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup?: NetworkPolicy): NetworkSteps {
  const facet = networkFacet(policy, adapter, ctx, setup);
  const eg = adapter.info.egress;
  if ("problem" in facet || !eg || facet.enforcement === "none" || facet.enforcement === "advisory" || (facet.enforcement === "router" && eg.control !== "force-proxy")) return {};
  if (ctx.declared?.[adapter.info.id]) return {};
  const runtime = compileNetwork(policy);
  let initial = runtime;
  let afterSetup: CompiledNetwork | undefined;
  if (setup !== undefined) {
    const sc = compileNetwork(setup);
    if (!sameNetwork(sc, runtime) && eg.liveUpdate && adapter.setNetwork) {
      initial = sc;
      afterSetup = runtime;
    }
  }
  const out: NetworkSteps = {};
  if (eg.setAt === "after-create") out.afterCreate = initial;
  else out.create = initial;
  if (afterSetup) out.afterSetup = afterSetup;
  return out;
}
