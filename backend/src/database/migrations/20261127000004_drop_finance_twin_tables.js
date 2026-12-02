/**
 * 20261127000004 — drop four unused finance twin tables (27 Nov 26).
 *
 * Finance audit: each of these is a second copy of a table the code actually
 * uses, holding only seed rows no screen reads:
 *   financial_periods   → accounting_periods is the real one
 *   journal_entry_lines → journal_lines
 *   gst_returns         → gst_filings
 *   tds_entries         → tds_transactions
 * No code, FK or view references them (checked 27 Nov). Their rows were saved
 * to backend/backups/finance_twin_tables_2026-11-27.json before the drop.
 * unit.deadTableGuard.test.js keeps them from coming back.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    DROP TABLE IF EXISTS financial_periods;
    DROP TABLE IF EXISTS journal_entry_lines;
    DROP TABLE IF EXISTS gst_returns;
    DROP TABLE IF EXISTS tds_entries;
  `);
}

// The tables held only seed data; restore from the JSON backup if ever needed.
export async function down() {}
