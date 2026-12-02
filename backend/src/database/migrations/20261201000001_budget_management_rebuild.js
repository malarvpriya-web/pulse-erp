/**
 * 20261201000001 — Budget Management rebuild (1 Dec 26 audit).
 *
 * budgets
 *   - status vocabulary is draft → submitted → approved → closed, with
 *     rejected (edit and resubmit) and superseded (replaced by a revision).
 *     'active' and 'under_review' were two extra clicks with no meaning of
 *     their own; existing rows are mapped to approved / submitted.
 *   - revision_of / revision_no / revision_reason: a revision is its own row
 *     that points at what it revises; when it is approved the original
 *     becomes 'superseded' (superseded_by, superseded_at) so the two are never
 *     counted together. Revision numbers used to be parsed out of "[Rev N]"
 *     in the name and counted with ILIKE '%Source Budget ID: 1%', which also
 *     matched budgets 10–19.
 *   - submitted_by/at, rejected_by/at, rejection_reason: who did what. The old
 *     route wrote a rejection into approved_by/approved_at.
 *   - alert_pct / alerted_level: notify Finance once when spend + commitments
 *     cross alert_pct, and again at 100 %.
 *   - At most one COUNTED budget per company + FY + department (partial
 *     unique index) — two would claim the same ledger spend twice.
 *
 * budget_line_items
 *   - account_id (uuid, chart_of_accounts.id): the line's actual is read
 *     from the ledger on that account. account_code stays for display.
 *   - updated_at.
 *
 * budget_actuals / budget_alerts are no longer read or written: actuals come
 * from the posted ledger. The tables are left in place (history).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE budgets
      ADD COLUMN IF NOT EXISTS revision_of      INTEGER REFERENCES budgets(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS revision_no      INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS revision_reason  TEXT,
      ADD COLUMN IF NOT EXISTS superseded_by    INTEGER REFERENCES budgets(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS superseded_at    TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS submitted_by     INTEGER,
      ADD COLUMN IF NOT EXISTS submitted_at     TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS rejected_by      INTEGER,
      ADD COLUMN IF NOT EXISTS rejected_at      TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
      ADD COLUMN IF NOT EXISTS closed_at        TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS alert_pct        INTEGER NOT NULL DEFAULT 90,
      ADD COLUMN IF NOT EXISTS alerted_level    INTEGER NOT NULL DEFAULT 0
  `);

  await knex.raw(`UPDATE budgets SET status = 'approved' WHERE LOWER(status) = 'active'`);
  await knex.raw(`UPDATE budgets SET status = 'submitted' WHERE LOWER(status) = 'under_review'`);
  await knex.raw(`UPDATE budgets SET status = LOWER(status) WHERE status <> LOWER(status)`);
  await knex.raw(`UPDATE budgets SET status = 'draft' WHERE status IS NULL OR status NOT IN ('draft','submitted','approved','rejected','closed','superseded')`);
  // A rejection used to be stamped into approved_by/approved_at.
  await knex.raw(`
    UPDATE budgets SET rejected_by = approved_by, rejected_at = approved_at, approved_by = NULL, approved_at = NULL
     WHERE status = 'rejected' AND approved_by IS NOT NULL AND rejected_by IS NULL`);

  await knex.raw(`ALTER TABLE budgets ALTER COLUMN status SET DEFAULT 'draft'`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_status_check`);
  await knex.raw(`
    ALTER TABLE budgets ADD CONSTRAINT budgets_status_check
      CHECK (status IN ('draft','submitted','approved','rejected','closed','superseded'))`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_total_amount_nonneg`);
  await knex.raw(`ALTER TABLE budgets ADD CONSTRAINT budgets_total_amount_nonneg CHECK (total_amount >= 0)`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_alert_pct_range`);
  await knex.raw(`ALTER TABLE budgets ADD CONSTRAINT budgets_alert_pct_range CHECK (alert_pct BETWEEN 1 AND 100)`);

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS budgets_one_counted_per_dept_fy
      ON budgets (company_id, financial_year, LOWER(TRIM(department)))
      WHERE status IN ('approved','closed') AND deleted_at IS NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS budgets_company_fy_idx ON budgets (company_id, financial_year) WHERE deleted_at IS NULL`);

  await knex.raw(`
    ALTER TABLE budget_line_items
      ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES chart_of_accounts(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
  `);
  // Link existing lines whose code is a real account.
  await knex.raw(`
    UPDATE budget_line_items li SET account_id = coa.id
      FROM chart_of_accounts coa
     WHERE li.account_id IS NULL AND li.account_code IS NOT NULL AND coa.code = li.account_code
       AND (coa.company_id IS NULL OR coa.company_id = li.company_id)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS budget_line_items_budget_idx ON budget_line_items (budget_id)`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS budgets_one_counted_per_dept_fy`);
  await knex.raw(`DROP INDEX IF EXISTS budgets_company_fy_idx`);
  await knex.raw(`DROP INDEX IF EXISTS budget_line_items_budget_idx`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_status_check`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_total_amount_nonneg`);
  await knex.raw(`ALTER TABLE budgets DROP CONSTRAINT IF EXISTS budgets_alert_pct_range`);
  await knex.raw(`ALTER TABLE budget_line_items DROP COLUMN IF EXISTS account_id, DROP COLUMN IF EXISTS updated_at`);
  await knex.raw(`
    ALTER TABLE budgets
      DROP COLUMN IF EXISTS revision_of, DROP COLUMN IF EXISTS revision_no, DROP COLUMN IF EXISTS revision_reason,
      DROP COLUMN IF EXISTS superseded_by, DROP COLUMN IF EXISTS superseded_at,
      DROP COLUMN IF EXISTS submitted_by, DROP COLUMN IF EXISTS submitted_at,
      DROP COLUMN IF EXISTS rejected_by, DROP COLUMN IF EXISTS rejected_at, DROP COLUMN IF EXISTS rejection_reason,
      DROP COLUMN IF EXISTS closed_at, DROP COLUMN IF EXISTS alert_pct, DROP COLUMN IF EXISTS alerted_level`);
}
