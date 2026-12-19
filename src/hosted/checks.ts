// `sbr environment check` on the hosted router (REST POST /v1/environments/{ref}/check and the MCP
// tool check_environment): each provider's check makes a box on the account's own provider keys,
// brings it up and probes it, one provider after another, inside one request. Cloud Run cuts a
// request off at its timeout (3600 s for the hosted router), so one call checks at most
// HOSTED_MAX_CHECK_PROVIDERS providers, named or by default, and only the hosted catalog's. A call
// that would check more is refused with the list, never cut short: the caller names fewer.
// (Scheduled checks are capped apart: config environments.checks.schedule, POST /internal/checks.)

import { SandboxRouterError } from "../core/errors.js";
import type { SandboxRouter } from "../core/router.js";
import { catalogEntry } from "./catalog.js";

/**
 * Providers one hosted check call runs, at most. A check box's bring-up and probes take a few
 * minutes on a typical provider (a setup script can take longer; a box lives at most 30 minutes),
 * so three stay well inside Cloud Run's 60-minute request timeout.
 */
export const HOSTED_MAX_CHECK_PROVIDERS = 3;

/**
 * The providers a hosted check of `ref` runs: those named (each in the hosted catalog), or every
 * provider routing would use for it now (recorded results left out, as the check itself plans); an
 * invalid error when that is more than HOSTED_MAX_CHECK_PROVIDERS.
 */
export async function hostedCheckProviders(router: SandboxRouter, ref: string, providers?: string[]): Promise<string[]> {
  const other = providers?.find((p) => !catalogEntry(p));
  if (other !== undefined) throw new SandboxRouterError("invalid", `${other} isn't a provider the hosted router runs`);
  const list = providers?.length ? [...new Set(providers)] : (await router.planForCheck(ref, {})).providers.filter((p) => !p.skipped).map((p) => p.provider);
  if (list.length > HOSTED_MAX_CHECK_PROVIDERS) {
    throw new SandboxRouterError(
      "invalid",
      `the hosted router checks at most ${HOSTED_MAX_CHECK_PROVIDERS} providers per call (each makes and probes a box inside one request); ${providers?.length ? "you named" : `${ref} routes to`} ${list.length}: ${list.join(", ")}. Name at most ${HOSTED_MAX_CHECK_PROVIDERS} with providers`,
    );
  }
  return list;
}
