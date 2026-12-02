/**
 * 20261127000006 — Growth & Performance inputs (27 Nov 26, finance audit step 5).
 *
 * Owner: "last year ROI … how much percentage growth I achieved, how much I was
 * expecting … at which rate I'm growing, how is my operations cost increasing.
 * Simple inputs only I am giving."
 *
 * Everything is calculated from the ledger, except the two things the ledger
 * cannot know, which the owner types in once:
 *   finance_targets          — what was expected for a financial year
 *   finance_history_monthly  — months before Pulse's books began (12 monthly
 *                              totals from the old system / Tally)
 *   finance_history_yearly   — year-end balance-sheet totals for those years,
 *                              needed for ROCE / ROE / ROA
 * A month that has ledger entries always uses the ledger; typed history is used
 * only for months the ledger does not cover.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS finance_targets (
      id                  SERIAL PRIMARY KEY,
      company_id          INTEGER NOT NULL REFERENCES companies(id),
      financial_year      VARCHAR(7) NOT NULL CHECK (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
      revenue_target      NUMERIC(16,2),
      gross_profit_target NUMERIC(16,2),
      net_profit_target   NUMERIC(16,2),
      opex_budget         NUMERIC(16,2),
      notes               TEXT,
      updated_by          INTEGER,
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (company_id, financial_year)
    );

    CREATE TABLE IF NOT EXISTS finance_history_monthly (
      id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company_id        INTEGER NOT NULL REFERENCES companies(id),
      month             DATE NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
      revenue           NUMERIC(16,2) NOT NULL DEFAULT 0,
      cost_of_goods     NUMERIC(16,2) NOT NULL DEFAULT 0,
      operating_expense NUMERIC(16,2) NOT NULL DEFAULT 0,
      other_income      NUMERIC(16,2) NOT NULL DEFAULT 0,
      finance_cost      NUMERIC(16,2) NOT NULL DEFAULT 0,
      depreciation      NUMERIC(16,2) NOT NULL DEFAULT 0,
      tax               NUMERIC(16,2) NOT NULL DEFAULT 0,
      source            VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','tally_import')),
      updated_by        INTEGER,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (company_id, month)
    );

    CREATE TABLE IF NOT EXISTS finance_history_yearly (
      id                  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company_id          INTEGER NOT NULL REFERENCES companies(id),
      financial_year      VARCHAR(7) NOT NULL CHECK (financial_year ~ '^[0-9]{4}-[0-9]{2}$'),
      total_assets        NUMERIC(16,2),
      current_liabilities NUMERIC(16,2),
      total_equity        NUMERIC(16,2),
      updated_by          INTEGER,
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (company_id, financial_year)
    );
  `);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS finance_history_yearly; DROP TABLE IF EXISTS finance_history_monthly; DROP TABLE IF EXISTS finance_targets;`);
}
