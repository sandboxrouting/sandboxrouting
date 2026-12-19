// The network facet: whether and how one provider can honour a merged spec's network policy
// (docs/environments-plan.md 6.4), and the policies the router hands the adapter at create, after
// create and after setup (6.6). Three ways to enforce `limited`, best first:
//
//   provider  the provider's own egress control, exactly the requested set (egress.ts) — or, for
//             Docker, the egress proxy the adapter runs for the box (`router`, enforced outside it)
//   router    the box's egress locked to the router's forward proxy (the broker's, src/broker/proxy.ts),
//             which enforces the list per grant: any provider that can lock egress to one host
//   advisory  proxy variables only; only when the policy says `minEnforcement: "advisory"`
//
// `none` needs the provider's deny-all (or an operator's declaration). `open` needs nothing, except
// a deny list, which needs the provider's. A provider whose latest network check failed for an
// enforcement (`EnvironmentPlanContext.networkChecks`, derived from the ledger on read) isn't used
// for it: a failed `provider` check rules out its own egress control, and with it a lock to the
// router's proxy (the same control); a failed `router` check rules out the proxy paths. Pure.

import type { ProviderAdapter } from "../types.js";
import { compileNetwork, sameNetwork } from "./compile.js";
import { egressProblem, locksEgress } from "./egress.js";
import { failureText } from "./checks.js";
import { narrows } from "./merge.js";
import { NETWORK_ENFORCEMENT_STRENGTH, type CompiledNetwork, type EnvironmentPlanContext, type NetworkEnforcement, type NetworkPlan, type NetworkPolicy, type ProxyEndpoint } from "./types.js";

/** Why the router path isn't available: no broker with a forward proxy is configured. */
export const ROUTER_PROXY_UNAVAILABLE = "the router's proxy needs a broker with a forward proxy (secrets.broker.url and secrets.broker.proxyUrl)";
/** The weakest enforcement a `limited` policy accepts when it doesn't say. */
export const DEFAULT_MIN_ENFORCEMENT: NetworkEnforcement = "router";

/** Whether the policy asks for anything at all (`open` with no deny list doesn't). */
export function restricts(policy: NetworkPolicy | undefined): policy is NetworkPolicy {
  return policy !== undefined && (policy.mode !== "open" || Boolean(policy.deny?.length));
}

/**
 * What a box with these policies (the runtime network, undefined meaning open, and the setup
 * network while setup runs, when it has one)
 * reaches beyond the broker and the hosts its brokered secrets are bound to, as a phrase naming the
 * first such destination, or undefined when it reaches nothing else. Once any policy restricts, an
 * egress proxy (Docker's, or the router's) carries the box's traffic for its whole life, so every
 * policy counts then, an `open` runtime one included (the proxy is switched to it after setup).
 * Only an exact host name a secret is bound to counts as bound: a wildcard, an address or a range
 * may be anyone's. `open` with no deny list and `none` hand the adapter no proxy.
 */
export function reachBeyondBound(boundHosts: readonly string[], ...policies: (NetworkPolicy | undefined)[]): string | undefined {
  if (!policies.some((p) => restricts(p))) return undefined;
  const bound = new Set(boundHosts.map((h) => h.toLowerCase()));
  for (const p of policies) {
    const n = compileNetwork(p);
    if (n.mode === "open") return n.deny.some((d) => !d.implicit) ? "anything not on its deny list" : "anything";
    for (const e of n.allow) if (e.kind !== "host" || !bound.has(e.host)) return e.text;
  }
  return undefined;
}

/**
 * Whether a box on this provider would be held to the broker, for its brokered secrets' level
 * (docs/brokered-secrets.md, "Protection levels"): `sealed` only when nothing the box holds (its
 * grant, which is both the gateway's URL token and the proxy's password) can leave it except to the
 * broker or to a host one of those secrets is bound to. Two ways:
 *
 *   the router's proxy  the box's egress locked to the proxy by the provider (a lock the router
 *                       sets, not a declaration or proxy variables alone), with DNS off in the lock
 *                       (a resolver is a way out), and a grant whose policy, at setup and after,
 *                       allows only bound hosts (or nothing). Free: the box is locked anyway.
 *   the broker relay    an adapter that confines a box to `egressAllow` (Docker), asked for sealed,
 *                       whose own egress proxy (when a policy needs one) forwards only to bound hosts.
 *
 * And trivially: the provider's own `none` (not a declaration), which leaves the box nothing at all.
 *
 * `why` says what keeps it from sealed. A box started from a prepared build has no setup network,
 * which can change the path, so both are checked and the weaker wins.
 */
export function secretConfinement(
  policy: NetworkPolicy | undefined,
  adapter: ProviderAdapter,
  ctx: EnvironmentPlanContext,
  setup: NetworkPolicy | undefined,
  boundHosts: readonly string[],
  seal: boolean,
): { sealed: boolean; why?: string } {
  const withSetup = confinementFor(policy, adapter, ctx, setup, boundHosts, seal);
  if (!withSetup.sealed || setup === undefined) return withSetup;
  return confinementFor(policy, adapter, ctx, undefined, boundHosts, seal);
}

function confinementFor(
  policy: NetworkPolicy | undefined,
  adapter: ProviderAdapter,
  ctx: EnvironmentPlanContext,
  setup: NetworkPolicy | undefined,
  boundHosts: readonly string[],
  seal: boolean,
): { sealed: boolean; why?: string } {
  const id = adapter.info.id;
  const facet = resolveFacet(policy, adapter, ctx, setup);
  if ("problem" in facet) return { sealed: false, why: facet.problem };
  const reach = reachBeyondBound(boundHosts, policy, ...(setup === undefined ? [] : [setup]));
  const beyond = (via: string) => `its network policy lets the box reach more than the broker and its secrets' hosts: ${reach}${via}`;
  if (facet.path === "proxy") {
    if (!facet.lock) return { sealed: false, why: `its lock to the router's proxy is declared (providers.${id}.network.declared), not one the router sets and confirms` };
    if (facet.lock.dns) return { sealed: false, why: "its lock to the router's proxy leaves DNS open, a way out (dns: false in the network policy closes it; the proxy resolves names)" };
    if (reach) return { sealed: false, why: beyond(", through the router's proxy") };
    return { sealed: true };
  }
  if (facet.path === "advisory") return { sealed: false, why: "nothing locks its egress (minEnforcement advisory: proxy variables only)" };
  // The provider's own `none`, at setup and after: the box reaches nothing, so nothing it holds leaves.
  const nothing = [policy, ...(setup === undefined ? [] : [setup])].every((p) => restricts(p) && compileNetwork(p).mode === "none");
  if (facet.path === "native" && nothing && facet.plan.enforcement === "provider" && ctx.declared?.[id] === undefined) return { sealed: true };
  if (!locksEgress(adapter.info)) return { sealed: false, why: "it can't lock egress to the broker" };
  // The lock to the broker is the provider's egress control (Docker's relay): not while it failed its last check.
  const failed = ctx.networkChecks?.[id]?.[0];
  if (failed) return { sealed: false, why: failureText(failed) };
  if (!seal) return { sealed: false, why: "sealed wasn't asked for, so its egress isn't locked to the broker" };
  if (reach) return { sealed: false, why: beyond("") };
  return { sealed: true };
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
 * The policy that locks a box's egress to the router's proxy on this provider, in the provider's
 * own terms (exact or skip, like any other policy): the proxy's `host:port`, else its address on
 * every port, else (a name on 443 or 80) the name on 80 and 443, else its static addresses
 * (`secrets.broker.proxyAddresses`). DNS stays off where the environment turns it off: the proxy
 * resolves names, so a box behind it needs none, unless it must look up the proxy's own name.
 */
export function proxyLock(endpoint: ProxyEndpoint, n: CompiledNetwork, adapter: ProviderAdapter): { lock: CompiledNetwork } | { problem: string } {
  const host = endpoint.host.replace(/^\[|\]$/g, "");
  const v6 = host.includes(":");
  const literal = v6 || /^\d+\.\d+\.\d+\.\d+$/.test(host);
  const withPort = (a: string) => (a.includes(":") ? `[${a}]:${endpoint.port}` : `${a}:${endpoint.port}`);
  const whole = (a: string) => (a.includes(":") ? `${a}/128` : `${a}/32`);
  const candidates: { allow: string[]; name: boolean }[] = [];
  if (literal) candidates.push({ allow: [withPort(host)], name: false }, { allow: [whole(host)], name: false });
  else {
    candidates.push({ allow: [withPort(host)], name: true });
    if (endpoint.port === 443 || endpoint.port === 80) candidates.push({ allow: [host], name: true });
  }
  const addrs = endpoint.addresses ?? [];
  if (addrs.length) candidates.push({ allow: addrs.map(withPort), name: false }, { allow: addrs.map(whole), name: false });
  const dnsChoices = n.dns ? [true, false] : [false];
  let last: string | undefined;
  for (const c of candidates) {
    for (const dns of dnsChoices) {
      if (c.name && !dns) continue;
      const lock = compileNetwork({ mode: "limited", allow: c.allow, dns });
      const problem = egressProblem(lock, adapter.info);
      if (!problem) {
        if (adapter.info.egress?.setAt === "after-create" && !adapter.setNetwork) return { problem: `${adapter.info.id} sets egress after create, and its adapter can't` };
        return { lock };
      }
      last = problem;
    }
  }
  const at = `${v6 ? `[${host}]` : host}:${endpoint.port}`;
  // Only names to try, and DNS off: the box couldn't look the proxy up.
  if (last === undefined) return { problem: `${adapter.info.id} can't reach the router's proxy at ${at} with DNS off (secrets.broker.proxyAddresses gives its addresses)` };
  return { problem: `${adapter.info.id} can't lock its egress to the router's proxy at ${at} (${last})` };
}

/** The legacy test of whether a provider could lock to one host, when the proxy's address isn't known (an SDK caller's context). */
function couldLock(adapter: ProviderAdapter): boolean {
  const eg = adapter.info.egress;
  return eg !== undefined && eg.control === "allowlist" && eg.enforced === "outside" && (eg.setAt === "create" || eg.setAt === "after-create") && eg.match.some((m) => m === "host" || m === "ip" || m === "cidr4");
}

/** How a facet was reached: the provider's own control, the router's proxy (locked to it), or proxy variables only. */
type Path = "native" | "proxy" | "advisory" | "none";
type Facet = { plan: NetworkPlan; path: Path; lock?: CompiledNetwork } | { problem: string };

/**
 * How `adapter` would honour `policy` (the merged one, presets expanded; undefined means open), or
 * why it can't, as the sentence `sbr route` shows after "environment <name>: ". `setup` is the
 * environment's setup network (6.6), when it has one.
 */
export function networkFacet(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup?: NetworkPolicy): NetworkPlan | { problem: string } {
  const f = resolveFacet(policy, adapter, ctx, setup);
  return "problem" in f ? f : f.plan;
}

function resolveFacet(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup?: NetworkPolicy): Facet {
  const first = combined(policy, adapter, ctx, setup, false);
  if (!("problem" in first) || setup === undefined) return first;
  // The provider can't carry both networks itself: the router's proxy can (the grant is replaced after setup).
  const viaProxy = combined(policy, adapter, ctx, setup, true);
  return "problem" in viaProxy ? first : viaProxy;
}

function combined(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup: NetworkPolicy | undefined, proxyOnly: boolean): Facet {
  const id = adapter.info.id;
  const mode = policy?.mode ?? "open";
  const runtime = facetFor(policy, adapter, ctx, proxyOnly);
  if ("problem" in runtime) return runtime;
  if (setup === undefined) return runtime;
  const sc = compileNetwork(setup);
  if (sameNetwork(sc, compileNetwork(policy))) return runtime;
  // Through the router's proxy, the grant's policy is replaced after setup: any setup network works.
  if (runtime.path === "proxy") return { ...runtime, plan: { ...runtime.plan, via: `${runtime.plan.via ?? id}; the setup network until setup ends` } };
  // A setup network that differs: applied at create, replaced by the runtime one after setup.
  // Only through a live update the provider confirms: an unconfirmed one may leave the setup network in force.
  // An open runtime network (nothing to enforce) with a narrower setup network: the setup network
  // at create, then open after setup, the same way.
  const live = adapter.info.egress?.liveUpdate === true && Boolean(adapter.setNetwork);
  const switchable = live && ((runtime.path === "native" && runtime.plan.enforcement !== "none") || runtime.path === "none");
  if (switchable) {
    const forSetup = facetFor(setup, adapter, ctx, false);
    if ("problem" in forSetup) return { problem: `setup network "${setup.mode}": ${forSetup.problem.replace(/^network "[a-z]+": /, "")}` };
    if (forSetup.path !== "native" && forSetup.path !== "none") return { problem: `setup network "${setup.mode}": ${id} can't carry it itself, and the runtime network doesn't go through the router's proxy` };
    if (runtime.path === "none") return { plan: { ...forSetup.plan, mode, via: `${forSetup.plan.via ?? id} until setup ends; open after` }, path: "native" };
    return { ...runtime, plan: { ...runtime.plan, via: `${runtime.plan.via ?? id}; the setup network until setup ends` } };
  }
  // Can't switch, so setup would run with the runtime network: refused either way, never quietly
  // wider (setup reaching what the box may not) or quietly wider than setup asked (docs/environments.md, "Setup network").
  const why = adapter.info.egress?.liveUpdate === "unconfirmed" ? `${id} can't confirm a changed egress policy after setup` : `${id} can't change egress after setup`;
  const open: NetworkPolicy = { mode: "open" };
  const wider = narrows(policy ?? open, setup, ctx.presets);
  if (wider !== undefined) return { problem: `network "${mode}": the setup network is wider (${wider}), and ${why}` };
  const narrower = narrows(setup, policy ?? open, ctx.presets);
  if (narrower !== undefined) return { problem: `network "${mode}": the setup network is narrower (the runtime network reaches more: ${narrower}), and ${why}, so setup would run with the runtime network` };
  return runtime;
}

function facetFor(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, proxyOnly: boolean): Facet {
  const id = adapter.info.id;
  const mode = policy?.mode ?? "open";
  if (!restricts(policy)) return { plan: { mode, enforcement: "none" }, path: "none" };
  const n = compileNetwork(policy);
  const min = policy.minEnforcement ?? DEFAULT_MIN_ENFORCEMENT;
  const declared = ctx.declared?.[id];
  const label = `network "${mode}"`;
  const failures = ctx.networkChecks?.[id] ?? [];
  const failedFor = (e: NetworkEnforcement) => failures.find((f) => f.enforcement === e);

  if (declared === "none") {
    const f = failedFor("provider");
    if (f && n.mode === "none") return { problem: `${label}: ${failureText(f)}` };
    if (n.mode === "none") return { plan: { mode, enforcement: "provider", via: `declared (providers.${id}.network.declared)` }, path: "native" };
    return { problem: `${label}: ${id} is declared with no egress at all (providers.${id}.network.declared), which would break it` };
  }

  const native = proxyOnly ? { problem: `${id} can't carry both the setup and the runtime network itself` } : nativePlan(n, adapter);
  if (!("problem" in native)) {
    // Its own control (or Docker's proxy) failed its last check: no fallback either, the router's
    // proxy would rely on the same control (or is the same enforcement).
    const f = failedFor(native.enforcement);
    if (f) return { problem: `${label}: ${failureText(f)}` };
    if (n.mode === "limited" && NETWORK_ENFORCEMENT_STRENGTH[native.enforcement] < NETWORK_ENFORCEMENT_STRENGTH[min]) {
      return { problem: `${label}: ${id} enforces it through ${native.via} (${native.enforcement}), weaker than minEnforcement "${min}"` };
    }
    return { plan: { mode, ...native }, path: "native" };
  }

  // The router's proxy: a box locked to it (one host) has the list enforced there.
  const proxy = ctx.routerProxy ?? { available: false as const, reason: ROUTER_PROXY_UNAVAILABLE };
  let lock: CompiledNetwork | undefined;
  let lockProblem: string | undefined;
  let canLock = declared === "egress-to-proxy";
  if (!canLock && proxy.available) {
    if (proxy.endpoint) {
      const l = proxyLock(proxy.endpoint, n, adapter);
      if ("lock" in l) {
        lock = l.lock;
        canLock = true;
      } else if (adapter.info.egress && adapter.info.egress.control !== "none") lockProblem = l.problem;
    } else canLock = couldLock(adapter);
  } else if (!canLock) canLock = couldLock(adapter);
  if (proxy.available && canLock && NETWORK_ENFORCEMENT_STRENGTH.router >= NETWORK_ENFORCEMENT_STRENGTH[min]) {
    // A lock to the proxy is the provider's own egress control (unless an operator set it up).
    const f = failedFor("router") ?? (declared === "egress-to-proxy" ? undefined : failedFor("provider"));
    if (f) return { problem: `${label}: ${failureText(f)}` };
    return { plan: { mode, enforcement: "router", via: declared === "egress-to-proxy" ? "the router's proxy (declared)" : "the router's proxy" }, path: "proxy", ...(lock ? { lock } : {}) };
  }
  if (proxy.available && min === "advisory" && n.mode === "limited") return { plan: { mode, enforcement: "advisory", via: "proxy variables only" }, path: "advisory" };

  let why: string | undefined;
  if (min === "provider") why = `minEnforcement "provider" rules out the router's proxy`;
  else if (lockProblem) why = `and ${lockProblem.replace(new RegExp(`^${id} `), "it ")}`;
  else if (!canLock) why = adapter.info.egress && adapter.info.egress.control !== "none" ? `and it can't lock its egress to the router's proxy` : undefined;
  else if (!proxy.available) why = declared === "egress-to-proxy" ? `providers.${id}.network.declared is "egress-to-proxy", but ${proxy.reason}` : proxy.reason;
  return { problem: `${label}: ${native.problem}${why === undefined ? "" : why.startsWith("and ") ? `, ${why}` : `; ${why}`}` };
}

/** What the router hands the adapter, and when (6.6): at create, right after create, and after setup. */
export interface NetworkSteps {
  /** `ResolvedSpec.compiledNetwork`, for `setAt: "create"`. Through the router's proxy: the lock to it. */
  create?: CompiledNetwork;
  /** Applied with `setNetwork` and confirmed before anything runs in the box, for `setAt: "after-create"`. */
  afterCreate?: CompiledNetwork;
  /** Applied with `setNetwork` and confirmed once setup and the ready check passed: the runtime policy, when the setup network differed. */
  afterSetup?: CompiledNetwork;
  /**
   * Through the router's proxy: the policy the box's grant carries from create (the setup network
   * when it differs), and the one it is replaced with after setup. `advisory`: the box gets the
   * proxy variables but no lock.
   */
  proxy?: { initial: CompiledNetwork; afterSetup?: CompiledNetwork; advisory?: true; reachAt?: string };
}

/**
 * The steps for a provider the facet accepted: natively (provider-enforced or Docker's proxy), or
 * through the router's proxy (a lock to it, and the grant's policy). Nothing for `open` or for a
 * provider that can't express it: an adapter that can't express a policy never receives it.
 */
export function networkSteps(policy: NetworkPolicy | undefined, adapter: ProviderAdapter, ctx: EnvironmentPlanContext, setup?: NetworkPolicy): NetworkSteps {
  const facet = resolveFacet(policy, adapter, ctx, setup);
  if ("problem" in facet || facet.path === "none") return {};
  const runtime = compileNetwork(policy);
  const sc = setup === undefined ? undefined : compileNetwork(setup);
  const differs = sc !== undefined && !sameNetwork(sc, runtime);
  if (facet.path === "proxy" || facet.path === "advisory") {
    const proxy: NonNullable<NetworkSteps["proxy"]> = differs ? { initial: sc, afterSetup: runtime } : { initial: runtime };
    if (facet.path === "advisory") return { proxy: { ...proxy, advisory: true } };
    const out: NetworkSteps = { proxy };
    // Declared: the operator locked it already. Else the lock goes where the provider sets egress.
    if (!facet.lock && ctx.declared?.[adapter.info.id] !== "egress-to-proxy") throw new Error(`the router's proxy has no address to lock ${adapter.info.id} to (EnvironmentPlanContext.routerProxy.endpoint)`);
    if (facet.lock) {
      if (adapter.info.egress?.setAt === "after-create") out.afterCreate = facet.lock;
      else out.create = facet.lock;
      // Locked to its addresses with DNS off: the box can't look the proxy's name up, so its proxy
      // URL names an address instead.
      const ep = ctx.routerProxy?.available ? ctx.routerProxy.endpoint : undefined;
      const named = facet.lock.allow.some((e) => e.kind === "host" || e.kind === "wildcard");
      if (ep && !facet.lock.dns && !named && ep.addresses?.length && !/^[\d.]+$|:/.test(ep.host)) proxy.reachAt = ep.addresses[0];
    }
    return out;
  }
  const eg = adapter.info.egress;
  if (!eg || ctx.declared?.[adapter.info.id]) return {};
  let initial = runtime;
  let afterSetup: CompiledNetwork | undefined;
  if (differs && eg.liveUpdate === true && adapter.setNetwork) {
    initial = sc;
    afterSetup = runtime;
  }
  const out: NetworkSteps = {};
  if (eg.setAt === "after-create") out.afterCreate = initial;
  else out.create = initial;
  if (afterSetup) out.afterSetup = afterSetup;
  return out;
}
