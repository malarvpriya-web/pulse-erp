/**
 * 20261127000001 — travel budgets (27 Nov 26).
 *
 * A travel budget for a period, set by Finance / admin, for ONE of:
 *   project  (project_id)   — trips on the project or its opportunity
 *   customer (customer_id)  — trips for the CRM account
 *   vendor   (vendor_id)    — supplier visits
 *   department (department) — trips raised by that department
 *   company  (no scope id)  — every trip
 * alert_pct: notify the travel / finance desks when spend + approved
 *            commitments reach this share of the budget (default 80).
 * block_over: refuse to APPROVE a trip that would take the budget over 100 %.
 * alerted_level: the last alert sent (0 / alert_pct / 100) so a crossing is
 *            announced once, not on every trip.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS travel_budgets (
      id            SERIAL PRIMARY KEY,
      company_id    INTEGER,
      scope_type    VARCHAR(20) NOT NULL CHECK (scope_type IN ('project','customer','vendor','department','company')),
      project_id    INTEGER,
      customer_id   INTEGER,
      vendor_id     INTEGER,
      department    VARCHAR(120),
      period_from   DATE NOT NULL,
      period_to     DATE NOT NULL,
      amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      alert_pct     INTEGER NOT NULL DEFAULT 80 CHECK (alert_pct BETWEEN 1 AND 100),
      block_over    BOOLEAN NOT NULL DEFAULT FALSE,
      alerted_level INTEGER NOT NULL DEFAULT 0,
      notes         TEXT,
      created_by    INTEGER,
      updated_by    INTEGER,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at    TIMESTAMPTZ,
      CHECK (period_to >= period_from)
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_travel_budgets_scope ON travel_budgets (company_id, scope_type) WHERE deleted_at IS NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS travel_budgets`);
}
