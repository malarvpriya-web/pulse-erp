/**
 * 20261127000008 — cost categories (27 Nov 26, finance audit open item).
 *
 * Tally groups cost centres under cost categories ("Departments", "Projects",
 * "Branches"…) so one voucher line can be analysed several ways. Pulse keeps
 * the parent/child tree and adds the category as a label on each centre; the
 * cost-centre P&L summary can then be grouped by it. Department was already a
 * column but could not be set from the form; it now can.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE cost_centers ADD COLUMN IF NOT EXISTS category VARCHAR(60);
                  CREATE INDEX IF NOT EXISTS idx_cost_centers_category ON cost_centers (company_id, category);`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS idx_cost_centers_category; ALTER TABLE cost_centers DROP COLUMN IF EXISTS category;`);
}
