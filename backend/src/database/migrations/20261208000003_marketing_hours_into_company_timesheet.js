/**
 * 20261208000003 — Marketing hours move into the company Timesheet (8 Dec 26).
 *
 * Owner decision: one timesheet. Marketing kept its own marketing_timesheets
 * table because the company Timesheet could only book hours to projects, so
 * people doing both logged time twice and campaign hours had no submit /
 * approve step. Now a timesheet_entries row is booked to EITHER a project OR a
 * marketing campaign (optionally one of the campaign's marketing tasks), and
 * goes through the same week / submit / approve flow.
 *
 *   timesheet_entries.campaign_id        → marketing_campaigns(id)
 *   timesheet_entries.marketing_task_id  → marketing_tasks(id)  (uuid; task_id
 *                                          stays the project-task column)
 *
 * The old rows are copied across as APPROVED (approved_by NULL = automatic,
 * like auto-approve): they were already accepted records with no approval
 * step, and putting them back in "submitted" would flood the Approvals queue
 * with Aug–Oct work. Not billable — campaign time is internal cost.
 *
 * marketing_timesheets is then dropped. Full copy in
 * backups/marketing_timesheets_before_merge_2026-12-08.json.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE timesheet_entries
      ADD COLUMN IF NOT EXISTS campaign_id INTEGER REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS marketing_task_id UUID REFERENCES marketing_tasks(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_timesheet_entries_campaign ON timesheet_entries (campaign_id) WHERE campaign_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_timesheet_entries_mtask ON timesheet_entries (marketing_task_id) WHERE marketing_task_id IS NOT NULL`);
  await knex.raw(`ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_one_target_chk`);
  await knex.raw(`ALTER TABLE timesheet_entries ADD CONSTRAINT timesheet_entries_one_target_chk
                    CHECK (project_id IS NULL OR campaign_id IS NULL)`);
  await knex.raw(`ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_mtask_needs_campaign_chk`);
  await knex.raw(`ALTER TABLE timesheet_entries ADD CONSTRAINT timesheet_entries_mtask_needs_campaign_chk
                    CHECK (marketing_task_id IS NULL OR campaign_id IS NOT NULL)`);

  const exists = (await knex.raw(`SELECT to_regclass('public.marketing_timesheets') AS r`)).rows[0].r != null;
  if (exists) {
    await knex.raw(`
      INSERT INTO timesheet_entries
        (employee_id, campaign_id, marketing_task_id, work_date, entry_date, hours_worked, hours,
         description, task_description, is_billable, billable, status, submitted_at, approved_at, approved_by,
         company_id, created_at)
      SELECT mt.employee_id,
             COALESCE(mt.campaign_id, mtk.campaign_id),
             mt.task_id,
             mt.date, mt.date, mt.hours, mt.hours,
             COALESCE(NULLIF(mt.description, ''), 'Marketing hours') || ' · moved from the Marketing timesheet',
             mt.description,
             false, false, 'approved', mt.created_at, mt.created_at, NULL,
             mt.company_id, mt.created_at
        FROM marketing_timesheets mt
        LEFT JOIN marketing_tasks mtk ON mtk.id = mt.task_id`);
    await knex.raw(`DROP TABLE marketing_timesheets`);
  }
}

export async function down(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS marketing_timesheets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id INTEGER, employee_id INTEGER, campaign_id INTEGER, task_id UUID,
      date DATE NOT NULL, hours NUMERIC NOT NULL, description TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW())`);
  await knex.raw(`
    INSERT INTO marketing_timesheets (company_id, employee_id, campaign_id, task_id, date, hours, description, created_at)
    SELECT company_id, employee_id, campaign_id, marketing_task_id, work_date, hours_worked, description, created_at
      FROM timesheet_entries WHERE campaign_id IS NOT NULL AND deleted_at IS NULL`);
  await knex.raw(`DELETE FROM timesheet_entries WHERE campaign_id IS NOT NULL`);
  await knex.raw(`ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_mtask_needs_campaign_chk`);
  await knex.raw(`ALTER TABLE timesheet_entries DROP CONSTRAINT IF EXISTS timesheet_entries_one_target_chk`);
  await knex.raw(`ALTER TABLE timesheet_entries DROP COLUMN IF EXISTS marketing_task_id, DROP COLUMN IF EXISTS campaign_id`);
}
