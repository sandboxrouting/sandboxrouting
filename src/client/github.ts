// What a sandbox made inside GitHub Actions records about the run, from the variables GitHub sets
// in every step. The dashboard groups sandboxes by these keys, and `sbr cleanup` finds a run's
// leftovers by them. Over a credential the server verifies (GitHub OIDC), the server sets them
// itself and these are overridden.

/** GitHub's variable for each metadata key. */
const FROM_ENV: Record<string, string> = {
  "github.repository": "GITHUB_REPOSITORY",
  "github.workflow_ref": "GITHUB_WORKFLOW_REF",
  "github.run_id": "GITHUB_RUN_ID",
  "github.run_attempt": "GITHUB_RUN_ATTEMPT",
  "github.job": "GITHUB_JOB",
  "github.ref": "GITHUB_REF",
  "github.sha": "GITHUB_SHA",
  // Set by sandboxrouting/action/setup: one job's sandboxes, apart from its matrix siblings,
  // which share the run, attempt and job name.
  "github.job_instance": "SBR_JOB_INSTANCE",
};

/** The run's metadata when running in GitHub Actions (GITHUB_ACTIONS=true), else nothing. */
export function githubRunMetadata(env: Record<string, string | undefined> = process.env): Record<string, string> {
  if (env["GITHUB_ACTIONS"] !== "true") return {};
  const out: Record<string, string> = {};
  for (const [key, name] of Object.entries(FROM_ENV)) {
    const v = env[name];
    if (v) out[key] = v.slice(0, 512);
  }
  return out;
}

/** `metadata` with the run's keys added where it doesn't set them itself. */
export function withRunMetadata(metadata: Record<string, string> | undefined, env: Record<string, string | undefined> = process.env): Record<string, string> | undefined {
  const run = githubRunMetadata(env);
  if (!Object.keys(run).length) return metadata;
  return { ...run, ...metadata };
}
