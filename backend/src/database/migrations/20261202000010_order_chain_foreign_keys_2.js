/**
 * 20261202000010 — the last order-chain links without a foreign key
 * (2 Dec 26, end-to-end order trace; sweep after 20261202000009).
 *
 * A sweep of every sales-order / project / lifecycle / production-order /
 * commissioning / machine / AMC / warranty link on the chain tables found five
 * still unenforced:
 *   warranty_registrations.lifecycle_instance_id  5 dangling — made "Create
 *       AMC from warranty" fail ("Lifecycle not found") on every sample warranty
 *   amc_renewal_history.amc_contract_id           5 dangling — "SEED renewed by
 *       N" history rows for AMC contracts 1–5, which no longer exist. The
 *       column is NOT NULL, so they cannot be detached; they are deleted, and
 *       the FK cascades so history goes with its contract. (Left in place, a
 *       new contract that ever took one of those ids would inherit a fake
 *       renewal history.)
 *   pick_lists.sales_order_id, ncr_reports.project_id,
 *   purchase_orders.project_id                    0 dangling, no FK
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const SET_NULL = [
  ['warranty_registrations', 'lifecycle_instance_id', 'lifecycle_instances'],
  ['pick_lists',             'sales_order_id',        'sales_orders'],
  ['ncr_reports',            'project_id',            'projects'],
  ['purchase_orders',        'project_id',            'projects'],
];

const fkName = (t, c) => `fk_${t}_${c}`.slice(0, 63);

async function hasFk(knex, table, column) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM pg_constraint k
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE k.contype = 'f' AND k.conrelid = $1::regclass AND a.attname = $2`, [table, column]);
  return rows.length > 0;
}

export async function up(knex) {
  for (const [t, c, ref] of SET_NULL) {
    await knex.raw(`UPDATE ${t} x SET ${c} = NULL
      WHERE ${c} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${ref} r WHERE r.id = x.${c})`);
    if (!(await hasFk(knex, t, c))) {
      await knex.raw(`ALTER TABLE ${t} ADD CONSTRAINT ${fkName(t, c)}
        FOREIGN KEY (${c}) REFERENCES ${ref}(id) ON DELETE SET NULL`);
    }
  }

  await knex.raw(`DELETE FROM amc_renewal_history h
    WHERE NOT EXISTS (SELECT 1 FROM amc_contracts a WHERE a.id = h.amc_contract_id)`);
  if (!(await hasFk(knex, 'amc_renewal_history', 'amc_contract_id'))) {
    await knex.raw(`ALTER TABLE amc_renewal_history ADD CONSTRAINT fk_amc_renewal_history_amc_contract_id
      FOREIGN KEY (amc_contract_id) REFERENCES amc_contracts(id) ON DELETE CASCADE`);
  }
}

export async function down(knex) {
  for (const [t, c] of SET_NULL) await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${fkName(t, c)}`);
  await knex.raw(`ALTER TABLE amc_renewal_history DROP CONSTRAINT IF EXISTS fk_amc_renewal_history_amc_contract_id`);
}
