// Hosted-only MCP tools for environments. Listing, reading and creating from environments are the
// router's own tools (src/mcp/server.ts: list_environments, get_environment, create_sandbox with
// `environment`), served here over the account's PostgresEnvironmentStore, so they aren't repeated.
//
// propose_environment_change, only when the account's config says environments.mcp.mayPropose:
// it saves a draft version that no sandbox can use until a person promotes it on the dashboard
// (or POST /v1/environments/:name/promote). An agent can never widen its own box: the draft's
// widening is shown to the person who promotes it.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "../db.js";
import { underAccountLock } from "../keys.js";
import type { Principal, ResolvedPlugins } from "../plugins.js";
import { checkSpec, globMatch, saveEnvironment, viewerFor } from "../environments.js";
import { ENVIRONMENT_NAME } from "../router.js";

export interface EnvironmentToolsDeps {
  db: Db;
  plugins: ResolvedPlugins;
  principal: Principal;
  /** The account's config: environments.mcp.mayPropose. */
  mayPropose: boolean;
  /**
   * The account's config: environments.mcp.mayUse, the names an MCP client may name at all (as
   * the router's own MCP tools check them). A name outside it is refused before anything is read
   * or saved, so a proposal can't reveal or change an environment the client may not use.
   */
  mayUse: string[];
}

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message: string, extra?: unknown) => ({ ...text(extra === undefined ? message : { error: message, ...(extra as object) }), isError: true });

export function registerEnvironmentTools(server: McpServer, deps: EnvironmentToolsDeps): void {
  const { db, plugins, principal: p } = deps;
  if (!deps.mayPropose) return;
  server.registerTool(
      "propose_environment_change",
      {
        description:
          "Propose a new version of an environment as a draft: the whole definition (as get_environment shows it), based on the version you read. Nobody can create a sandbox from a draft until a person reviews what it allows and promotes it on the dashboard, so this never widens a box by itself. baseVersion is the current version you read; if it changed since, nothing is saved and you get how it stands now.",
        inputSchema: {
          name: z.string().describe("The environment's name"),
          spec: z.record(z.unknown()).describe("The whole definition you propose (references only, never a secret's value)"),
          baseVersion: z.number().int().min(1).describe("The current version you read with get_environment"),
          note: z.string().max(500).optional().describe("Why: shown to the person who reviews it"),
        },
      },
      async ({ name, spec, baseVersion, note }) => {
        if (!ENVIRONMENT_NAME.test(name)) return failure(`"${name}" is not an environment name`);
        if (!deps.mayUse.some((g) => globMatch(g, name))) {
          return failure(
            `environment ${name} isn't one an MCP client may use here (environments.mcp.mayUse: ${deps.mayUse.join(", ") || "none"}); a person can allow it in the account's routing config`,
          );
        }
        const checked = checkSpec(name, spec);
        if (!checked.ok) return failure(checked.message);
        const d = await plugins.entitlements.check(p, "environments.manage", { db });
        if (!d.ok) return failure(d.reason);
        const out = await underAccountLock(db, plugins.auth, p, async (q) =>
          saveEnvironment(q, p, await viewerFor(q, p), { spec: checked.spec, baseVersion, draft: true, ...(note ? { note } : {}) }),
        );
        if ("unauthorized" in out) return failure("this key was revoked, or its account disabled, meanwhile");
        const r = out.value;
        switch (r.outcome) {
          case "saved":
            return text({
              draft: `${name}@${r.view.version}`,
              status: "draft",
              widens: r.widens,
              next: "A person promotes it on the dashboard's Environments page (History tab); until then sandboxes keep using the current version.",
            });
          case "stale":
            return failure("the environment changed since that version; nothing was saved", r.view ? { current: r.view } : {});
          case "unchanged":
          case "promoted":
          case "deleted":
            return failure("nothing was proposed");
          default:
            return failure(r.message);
        }
      },
    );
}
