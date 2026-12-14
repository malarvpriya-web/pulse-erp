/**
 * 20261207000003 — Marketing: one status, one call log (7 Dec 26).
 *
 * 1. Calls / meetings / e-mails about a Marketing target account go into the ONE
 *    activity log (crm_activities), tagged with the target account. When the
 *    account is handed to CRM as an enquiry, those rows get the enquiry's
 *    lead_id, so the enquiry's trail starts with Marketing's history instead of
 *    a second log living in Marketing.
 * 2. marketing_tasks / marketing_deliverables: all 5 + 5 rows carried status
 *    'active', which neither page offers (pending / in progress / completed or
 *    delivered) — the status filter never matched them and they could not be
 *    put back once changed. 'active' → 'in_progress'. CHECKs keep the
 *    vocabulary from drifting again.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE crm_activities ADD COLUMN IF NOT EXISTS target_account_id UUID
    REFERENCES marketing_pursuit_list(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_crm_activities_target_account
    ON crm_activities(target_account_id) WHERE target_account_id IS NOT NULL`);

  await knex.raw(`UPDATE marketing_tasks SET status = 'in_progress'
     WHERE status IS NULL OR status NOT IN ('pending','in_progress','completed')`);
  await knex.raw(`UPDATE marketing_deliverables SET status = 'in_progress'
     WHERE status IS NULL OR status NOT IN ('pending','in_progress','delivered')`);
  await knex.raw(`ALTER TABLE marketing_tasks ALTER COLUMN status SET NOT NULL`);
  await knex.raw(`ALTER TABLE marketing_deliverables ALTER COLUMN status SET NOT NULL`);
  await knex.raw(`ALTER TABLE marketing_tasks DROP CONSTRAINT IF EXISTS marketing_tasks_status_chk`);
  await knex.raw(`ALTER TABLE marketing_tasks ADD CONSTRAINT marketing_tasks_status_chk
    CHECK (status IN ('pending','in_progress','completed'))`);
  await knex.raw(`ALTER TABLE marketing_deliverables DROP CONSTRAINT IF EXISTS marketing_deliverables_status_chk`);
  await knex.raw(`ALTER TABLE marketing_deliverables ADD CONSTRAINT marketing_deliverables_status_chk
    CHECK (status IN ('pending','in_progress','delivered'))`);
  await knex.raw(`ALTER TABLE marketing_pursuit_list DROP CONSTRAINT IF EXISTS marketing_pursuit_list_status_chk`);
  await knex.raw(`ALTER TABLE marketing_pursuit_list ADD CONSTRAINT marketing_pursuit_list_status_chk
    CHECK (status IN ('targeted','contacted','engaged','converted','dropped'))`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE marketing_pursuit_list DROP CONSTRAINT IF EXISTS marketing_pursuit_list_status_chk`);
  await knex.raw(`ALTER TABLE marketing_deliverables DROP CONSTRAINT IF EXISTS marketing_deliverables_status_chk`);
  await knex.raw(`ALTER TABLE marketing_tasks DROP CONSTRAINT IF EXISTS marketing_tasks_status_chk`);
  await knex.raw(`ALTER TABLE marketing_deliverables ALTER COLUMN status DROP NOT NULL`);
  await knex.raw(`ALTER TABLE marketing_tasks ALTER COLUMN status DROP NOT NULL`);
  await knex.raw(`DROP INDEX IF EXISTS idx_crm_activities_target_account`);
  await knex.raw(`ALTER TABLE crm_activities DROP COLUMN IF EXISTS target_account_id`);
}
