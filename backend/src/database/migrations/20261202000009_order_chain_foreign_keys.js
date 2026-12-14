/**
 * 20261202000009 — every link on the order chain is a real foreign key
 * (2 Dec 26, end-to-end order trace).
 *
 * Audited live: these order-chain link columns had NO foreign key, and several
 * already pointed at orders / projects that no longer exist —
 *   warranty_registrations.sales_order_id   5 dangling
 *   commissioning_reports.sales_order_id    5 dangling
 *   commissioning_workflows.project_id      3 dangling
 *   customer_equipment.project_id           3 dangling
 *   production_orders.sales_order_id        3 dangling
 *   amc_contracts.sales_order_id / project_id, invoices.sales_order_id,
 *   purchase_orders.sales_order_id          0 dangling, no FK
 * A dangling link makes the Order Journey (and every report that joins on it)
 * show or count a record that is not there, and refuse to build on it (an AMC
 * from such a warranty failed "Sales order not found"). Dangling values are
 * cleared — the row they named does not exist — and the FKs are added
 * ON DELETE SET NULL so it cannot recur.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const LINKS = [
  ['warranty_registrations', 'sales_order_id', 'sales_orders'],
  ['commissioning_reports',  'sales_order_id', 'sales_orders'],
  ['commissioning_workflows','project_id',     'projects'],
  ['customer_equipment',     'project_id',     'projects'],
  ['production_orders',      'sales_order_id', 'sales_orders'],
  ['amc_contracts',          'sales_order_id', 'sales_orders'],
  ['amc_contracts',          'project_id',     'projects'],
  ['invoices',               'sales_order_id', 'sales_orders'],
  ['purchase_orders',        'sales_order_id', 'sales_orders'],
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
  for (const [t, c, ref] of LINKS) {
    await knex.raw(`
      UPDATE ${t} x SET ${c} = NULL
       WHERE ${c} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${ref} r WHERE r.id = x.${c})`);
    if (await hasFk(knex, t, c)) continue;
    await knex.raw(`ALTER TABLE ${t} ADD CONSTRAINT ${fkName(t, c)}
      FOREIGN KEY (${c}) REFERENCES ${ref}(id) ON DELETE SET NULL`);
  }
}

export async function down(knex) {
  for (const [t, c] of LINKS) await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${fkName(t, c)}`);
}
