// Switching a running box's network (Claude's "network only" switch): another environment's
// network, or a narrower policy, applied to a box that is already running, through the provider's
// live update (`ProviderAdapter.setNetwork` where `info.egress.liveUpdate`). Who may switch is the
// same rule as everywhere else (docs/environments-plan.md, G5): an agent may only narrow; a person
// (the SDK, the CLI, REST with environments.restWrites) may also widen. Pure, except for what the
// router does with the verdict (router.ts `switchNetwork`).

import { compileNetwork, overlaps } from "./compile.js";
import { covers } from "./entries.js";
import { narrows } from "./merge.js";
import type { NetworkPreset } from "./presets.js";
import type { NetworkPolicy } from "./types.js";

/** Open, with nothing denied: what a box with no recorded policy and mode `open` has. */
export const OPEN_NETWORK: NetworkPolicy = { mode: "open" };

/**
 * Why `target` would let the box reach something `current` doesn't, or undefined when it doesn't
 * (it is the same or narrower). Both have presets expanded already. Stricter than `narrows`, which
 * leaves the environment's deny list to the merge: here nothing keeps the current deny list, so the
 * target has to refuse what the current one refuses.
 */
export function widerNetwork(current: NetworkPolicy, target: NetworkPolicy, table?: Record<string, NetworkPreset>): string | undefined {
  if (target.mode === "none") return undefined;
  const why = narrows(current, target, table);
  if (why) return why;
  const cur = compileNetwork(current);
  if (cur.mode === "none") return `mode "${target.mode}" is wider than "none"`;
  const tgt = compileNetwork(target);
  for (const d of cur.deny) {
    if (d.implicit) continue;
    // A limited target refuses what it doesn't allow; an open one only what it denies.
    const refused = tgt.mode === "limited" ? !tgt.allow.some((a) => overlaps(a, d)) || tgt.deny.some((t) => covers(t, d)) : tgt.deny.some((t) => covers(t, d));
    if (!refused) return `${JSON.stringify(d.text)} is denied now and the new network wouldn't deny it`;
  }
  return undefined;
}
