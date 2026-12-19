// Seeds a PGlite directory for the dashboard smoke test (environments.mjs): an account, its admin
// key (printed), and three live boxes and two jobs, one of each from environment py-ci@1.
// Run with tsx: tsx seed.mts <dir>.
import { createAccount, migrate, openDb } from "@sandboxrouting/back";

const dir = process.argv[2];
if (!dir) throw new Error("usage: seed.mts <pglite dir>");
const db = await openDb(`pglite:${dir}`);
await migrate(db);
const { accountId, adminToken } = await createAccount(db, "e2e");
const t = new Date(Date.now() - 5 * 60_000).toISOString();
await db.query("INSERT INTO installs (account_id, id) VALUES ($1, 'ins_e2e_0001')", [accountId]);
for (const [id, metadata] of [
  ["sbr_e2e_a", { "sandboxrouting.environment": "py-ci@1" }],
  ["sbr_e2e_b", { team: "x" }],
  ["sbr_e2e_c", { "sandboxrouting.environment": "other-env@2" }],
] as const) {
  await db.query(
    `INSERT INTO sandboxes (account_id, id, install_id, provider, state, cpu, memory_mib, created_at, provider_sandbox_id, expires_at, segments, metadata, observed_at, seq)
     VALUES ($1, $2, 'ins_e2e_0001', 'e2b', 'running', 1, 1024, $3, $2 || '-p', '2099-01-01T00:00:00Z', $4::jsonb, $5::jsonb, $3, 1)`,
    [accountId, id, t, JSON.stringify([{ start: t }]), JSON.stringify(metadata)],
  );
}
for (const [id, sandboxId] of [
  ["job_e2e_a", "sbr_e2e_a"],
  ["job_e2e_b", "sbr_e2e_b"],
]) {
  const placed = { sandboxId, provider: "e2b", placedAt: t };
  await db.query(
    `INSERT INTO jobs (account_id, id, install_id, state, version, cursor, steps, migrations, created_at, updated_at, lease_until, box, placements, observed_at, seq)
     VALUES ($1, $2, 'ins_e2e_0001', 'running', 1, 0, 1, 0, $3, $3, '2099-01-01T00:00:00Z', $4::jsonb, $5::jsonb, $3, 1)`,
    [accountId, id, t, JSON.stringify(placed), JSON.stringify([placed])],
  );
}
await db.close();
console.log(adminToken);
