/**
 * 20261203000005 — purchase requests: manager first, then super admin (3 Dec 26, owner).
 *
 * "Executive raises → manager approves → super admin approves. When the company
 * starts there may be no managers, so the super admin approving alone is fine —
 * but the order must be there."
 *
 *   procurement_settings.pr_two_level_approval  the switch (Procurement Settings).
 *        Off by default, so a new company — and every test company — keeps the
 *        single approval it had; switched ON here for company 1, the owner's.
 *   purchase_requests.manager_approved_*        who gave the first approval.
 *
 * With the switch on, a manager's approval is step 1 (the request stays
 * "pending approval", marked manager-approved) and only the super admin's
 * approval makes it "approved". The super admin may approve at any point,
 * with or without a manager's step first.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE procurement_settings ADD COLUMN IF NOT EXISTS pr_two_level_approval BOOLEAN NOT NULL DEFAULT false`);
  await knex.raw(`ALTER TABLE purchase_requests
    ADD COLUMN IF NOT EXISTS manager_approved_by      INTEGER,
    ADD COLUMN IF NOT EXISTS manager_approved_by_user INTEGER,
    ADD COLUMN IF NOT EXISTS manager_approved_at      TIMESTAMPTZ`);
  await knex.raw(`COMMENT ON COLUMN purchase_requests.manager_approved_at IS
    'Step 1 of the two-level approval (3 Dec 26): a manager approved; the super admin gives the final approval.'`);
  // The owner's company only — not the isolated test database, whose company 1
  // is shared by suites that expect the single approval.
  const { rows: [db] } = await knex.raw(`SELECT current_database() AS name`);
  const testDb = process.env.PULSE_TEST_DB_NAME || 'pulse_e2e';
  if (db?.name !== testDb && process.env.PULSE_TEST_DB !== '1') {
    await knex.raw(`UPDATE procurement_settings SET pr_two_level_approval = true WHERE company_id = 1`);
  }
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE purchase_requests DROP COLUMN IF EXISTS manager_approved_by, DROP COLUMN IF EXISTS manager_approved_by_user, DROP COLUMN IF EXISTS manager_approved_at`);
  await knex.raw(`ALTER TABLE procurement_settings DROP COLUMN IF EXISTS pr_two_level_approval`);
}
