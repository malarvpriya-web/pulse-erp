/**
 * 20261201000002 — Period close controls (1 Dec 26, Finance → Accounting).
 *
 * accounting_periods
 *   - close_checklist  JSONB: the month-end / year-end checklist ticks, saved
 *     per period as { item_id: { done, by, by_name, at } }. They lived only in
 *     the browser and were lost on refresh; the close now requires the
 *     critical items to be ticked here.
 *   - reopened_by / reopened_at / reopen_reason: who reopened a closed period
 *     and why. A reopen now needs a reason and a finance-manager role.
 *   - One period per company + start + end: "Create monthly periods" must not
 *     make a second copy of a month.
 *
 * Periods are the ONE control over posting dates. company_settings.finance
 * lock_date is now written only by the period close / reopen code (the end of
 * the run of closed periods from the earliest), never typed in Finance Settings.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE accounting_periods
      ADD COLUMN IF NOT EXISTS close_checklist JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS reopened_by     INTEGER,
      ADD COLUMN IF NOT EXISTS reopened_at     TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS reopen_reason   TEXT
  `);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS accounting_periods_company_range_uniq
      ON accounting_periods (company_id, start_date, end_date)
  `);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS accounting_periods_company_range_uniq`);
  await knex.raw(`
    ALTER TABLE accounting_periods
      DROP COLUMN IF EXISTS close_checklist,
      DROP COLUMN IF EXISTS reopened_by,
      DROP COLUMN IF EXISTS reopened_at,
      DROP COLUMN IF EXISTS reopen_reason
  `);
}
