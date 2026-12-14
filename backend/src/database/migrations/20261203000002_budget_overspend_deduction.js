/**
 * 20261203000002 — an overspent department gets less next year (3 Dec 26, owner).
 *
 * "If they overused, next year it has to be reduced, in each department."
 * At year end the super admin records the overspend as a budget_carry_forwards
 * row of kind 'overspend'. It is NOT added to next year's available money
 * (orders / projects are); it is DEDUCTED from the department's allocation in
 * next year's profit pool (budgetPool.service.js), so next year's budget for
 * that department can only be approved up to the reduced allocation.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE budget_carry_forwards DROP CONSTRAINT IF EXISTS budget_carry_forwards_kind_check`);
  await knex.raw(`ALTER TABLE budget_carry_forwards ADD CONSTRAINT budget_carry_forwards_kind_check CHECK (kind IN ('order', 'project', 'overspend'))`);
}

export async function down(knex) {
  await knex.raw(`DELETE FROM budget_carry_forwards WHERE kind = 'overspend'`);
  await knex.raw(`ALTER TABLE budget_carry_forwards DROP CONSTRAINT IF EXISTS budget_carry_forwards_kind_check`);
  await knex.raw(`ALTER TABLE budget_carry_forwards ADD CONSTRAINT budget_carry_forwards_kind_check CHECK (kind IN ('order', 'project'))`);
}
