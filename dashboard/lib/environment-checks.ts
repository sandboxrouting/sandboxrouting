// A provider's last recorded `sbr environment check`, as the environment page's Compatibility tab
// shows it: read-only, from the plan back answers (`lastCheck` on each provider).
import type { EnvironmentPlanView } from "@sandboxrouting/back/api";

export type LastCheck = EnvironmentPlanView["providers"][number]["lastCheck"];

/** Its date and network result; "never" when the provider has none. */
export function lastCheckText(c: LastCheck): string {
  if (!c) return "never";
  const net = c.network === "pass" ? "network passed" : c.network === "fail" ? "network failed" : c.network === "skip" ? "network not probed" : undefined;
  return `${c.checkedAt.slice(0, 10)}${net ? `, ${net}` : ""}${c.downgraded ? " (downgraded)" : ""}`;
}

/** The cell's hover text: why routing downgrades the provider, else which environment the check used. */
export function lastCheckTitle(c: LastCheck): string | undefined {
  if (!c) return undefined;
  return c.downgraded ? `Routing skips it for that network: ${c.downgraded}` : `Checked with ${c.environment}`;
}
