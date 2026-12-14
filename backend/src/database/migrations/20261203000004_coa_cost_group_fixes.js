/**
 * 20261203000004 — two accounts the name rules read wrongly (3 Dec 26).
 * "Commissioning Cost" matched "commission" (a selling word) and
 * "Installation" fell through to administration; both are the cost of
 * delivering a machine to a customer — production (direct) and variable.
 * Only changes rows still at the value 20261203000003 gave them.
 */
export async function up(knex) {
  await knex.raw(`UPDATE chart_of_accounts SET cost_group = 'production', cost_behaviour = 'variable'
                   WHERE LOWER(account_type) = 'expense' AND name ~* '(commissioning|installation)'
                     AND cost_group IN ('selling', 'administration')`);
}
export async function down() { /* classification only — left as corrected */ }
