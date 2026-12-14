/**
 * 20261202000006 — a requisition knows which order it is for (2 Dec 26,
 * end-to-end order trace).
 *
 * purchase_requests had no link to the demand behind it. MRP, the BOM
 * shortage check and the production shortage run wrote the source only into
 * free-text `notes`, and PR → PO conversion carried nothing, so not one
 * purchase order could be traced back to the customer order it was bought for
 * (live: 0 of 5). These three columns are the requisition's demand; PR → PO
 * copies sales_order_id / project_id onto purchase_orders, which already has
 * both columns.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE purchase_requests
      ADD COLUMN IF NOT EXISTS sales_order_id      INTEGER REFERENCES sales_orders(id)      ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS production_order_id INTEGER REFERENCES production_orders(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS project_id          INTEGER REFERENCES projects(id)          ON DELETE SET NULL
  `);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_pr_sales_order      ON purchase_requests(sales_order_id)      WHERE sales_order_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_pr_production_order ON purchase_requests(production_order_id) WHERE production_order_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_pr_project          ON purchase_requests(project_id)          WHERE project_id IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw(`
    ALTER TABLE purchase_requests
      DROP COLUMN IF EXISTS sales_order_id,
      DROP COLUMN IF EXISTS production_order_id,
      DROP COLUMN IF EXISTS project_id
  `);
}
