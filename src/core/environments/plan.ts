// Compiling an environment for one provider: per facet, whether and how this provider can honour
// the merged spec, and the first facet that rules it out, as a skip reason in `sbr route`'s voice.
// Called from assess() (routing/candidates.ts), so the verdict is computed on read like every
// other routing fact. Pure.

import type { ProviderAdapter, ResolvedSpec } from "../types.js";
import { networkFacet } from "./network.js";
import type { EnvironmentPlan, EnvironmentPlanContext, RepoSpec } from "./types.js";

/** A setup script's time limit when the environment gives none. */
export const DEFAULT_SETUP_TIMEOUT_SEC = 900;
/** A readiness check's time limit when the environment gives none. */
export const DEFAULT_READY_TIMEOUT_SEC = 120;

/** Whether the router can fetch this repository's archive itself (GitHub's codeload). */
export function isGitHub(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname === "github.com" && u.pathname.replace(/\.git$/, "").split("/").filter(Boolean).length === 2;
  } catch {
    return false;
  }
}

/** How a repository gets into the box: its `via`, else an archive from GitHub, else `git clone` in the box. */
export function repoVia(repo: RepoSpec): "archive" | "git" {
  return repo.via ?? (isGitHub(repo.url) ? "archive" : "git");
}

/** Whether a spec needs the environment facets at all: it names an environment or a network policy. */
export function needsEnvironmentPlan(spec: ResolvedSpec): boolean {
  return spec.environment !== undefined || spec.network !== undefined;
}

/** The facets for `adapter`. `problem`, when set, is the skip reason (prefixed `environment <name>: `). */
export function environmentPlan(spec: ResolvedSpec, adapter: ProviderAdapter, ctx: EnvironmentPlanContext = {}): EnvironmentPlan {
  const { info } = adapter;
  const id = info.id;
  const env = spec.environment;
  const label = env ? `environment ${env.name}: ` : "";
  const problems: string[] = [];

  const template = spec.template?.[id];
  let start: EnvironmentPlan["start"];
  if (ctx.prepared) start = { via: "prepared", ref: ctx.prepared };
  else if (ctx.image && !template) start = { via: "image", ref: ctx.image };
  else if (template) start = { via: "template", ref: template };
  else if (spec.image && info.capabilities.includes("customImage")) start = { via: "image", ref: spec.image };
  else {
    start = { via: "default" };
    if (spec.image) problems.push("cannot run an arbitrary image (give a template for it instead)");
  }

  // A box started from a prepared build (or the image tier's image) doesn't run setup, so its setup network doesn't apply.
  const baked = ctx.prepared ?? (ctx.image && !template ? ctx.image : undefined);
  const net = networkFacet(spec.network, adapter, ctx, baked ? undefined : env?.setup?.network);
  const network = "problem" in net ? { mode: spec.network?.mode ?? "open", enforcement: "none" as const } : net;
  if ("problem" in net) problems.push(net.problem);

  const s = env?.setup;
  const detached = info.detached !== false;
  let setup: EnvironmentPlan["setup"] = { via: "none", detached: false };
  if (s?.script !== undefined || s?.ready !== undefined) {
    setup = { via: baked && s.script !== undefined ? "prepared" : "on-create", detached };
    const timeout = s.timeoutSec ?? DEFAULT_SETUP_TIMEOUT_SEC;
    if (s.script !== undefined && !baked && !detached && info.maxExecSec !== undefined && timeout > info.maxExecSec) {
      problems.push(`setup may run ${timeout}s, over ${id}'s ${info.maxExecSec}s per command, and it can't keep a detached process`);
    }
  }

  const repos = env?.repos ?? [];
  const vias = repos.map(repoVia);
  const reposFacet: EnvironmentPlan["repos"] = { via: !repos.length ? "none" : vias.includes("git") ? "git" : "archive" };
  for (const [i, r] of repos.entries()) {
    if (vias[i] === "archive" && !isGitHub(r.url)) problems.push(`repository ${r.url}: the router fetches archives from GitHub only; use via "git"`);
    else if (vias[i] === "git" && r.auth) problems.push(`repository ${r.url}: a clone with auth needs the token in the box, which isn't supported yet; use via "archive"`);
    else if (vias[i] === "git" && network.mode === "none") problems.push(`repository ${r.url} is cloned in the box, which network "none" can't reach`);
  }

  // A provider whose create takes no variables gets them from the router on every command.
  const plan: EnvironmentPlan = { start, network, setup, repos: reposFacet, env: { via: info.envAtCreate === false ? "per-exec" : "create" } };
  if (problems.length) plan.problem = `${label}${problems[0]}`;
  return plan;
}
