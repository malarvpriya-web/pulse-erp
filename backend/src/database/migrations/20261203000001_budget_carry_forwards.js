/**
 * 20261203000001 — what a department carries into next year (3 Dec 26, owner).
 *
 * Owner decision: every year gets a FRESH budget, set from a share of last
 * year's profit (the "profit pool", company_settings module 'budget_pool').
 * Unused money lapses back to the company. Only two things may move to next
 * year, each approved by the super admin at year end:
 *   order    a purchase order placed this year and not yet billed — the money
 *            is already promised to a supplier (po_id, at most its open value);
 *   project  an approved piece of work that runs across the year end
 *            (description, at most the budget's unused amount).
 * Each approved item is one row here. Next year's budget for the department
 * shows it as "Carried forward", separate from the fresh amount, and adds it
 * to what is available (budgetFigures.service.js). Cancelling an item stamps
 * cancelled_at; rows are never deleted.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS budget_carry_forwards (
      id                  SERIAL PRIMARY KEY,
      company_id          INTEGER,
      from_budget_id      INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
      department          VARCHAR(150) NOT NULL,
      from_financial_year VARCHAR(20) NOT NULL,
      to_financial_year   VARCHAR(20) NOT NULL,
      kind                VARCHAR(20) NOT NULL CHECK (kind IN ('order', 'project')),
      po_id               INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
      description         TEXT,
      amount              NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      approved_by         INTEGER,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      cancelled_at        TIMESTAMPTZ,
      cancelled_by        INTEGER
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_budget_cf_target ON budget_carry_forwards (company_id, to_financial_year, LOWER(department)) WHERE cancelled_at IS NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_budget_cf_from ON budget_carry_forwards (from_budget_id)`);
  await knex.raw(`COMMENT ON TABLE budget_carry_forwards IS
    'Approved year-end carry-forwards (3 Dec 26): open purchase orders or ongoing projects moved from one FY budget into the next. Unused budget otherwise lapses.'`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS budget_carry_forwards`);
}
