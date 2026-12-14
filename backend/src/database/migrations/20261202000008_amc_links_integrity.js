/**
 * 20261202000008 — AMC and lifecycle links that cannot point at nothing
 * (2 Dec 26, end-to-end order trace).
 *
 * Found live: amc_contracts had 0 rows, yet customer_equipment pointed five
 * machines at AMC contracts 1–5; only warranty_registrations and
 * project_warranties had a foreign key to amc_contracts, so machines, tickets
 * and field visits could carry any number. All 19 lifecycle_instances pointed
 * at sales orders (and most at projects) that no longer exist — no FK there
 * either. A trace that follows those links shows an AMC or an order that is
 * not there.
 *
 * Dangling ids are cleared (the record they named does not exist), then the
 * FKs are added ON DELETE SET NULL so it cannot recur. amc_contracts gets
 * equipment_id: the contract is for a machine, and the machine register is
 * what service, warranty and IoT already key on.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const AMC_REFS = ['customer_equipment', 'support_tickets', 'field_visits'];

export async function up(knex) {
  for (const t of AMC_REFS) {
    await knex.raw(`
      UPDATE ${t} x SET amc_contract_id = NULL
       WHERE amc_contract_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM amc_contracts a WHERE a.id = x.amc_contract_id)`);
    await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS fk_${t}_amc_contract`);
    await knex.raw(`
      ALTER TABLE ${t} ADD CONSTRAINT fk_${t}_amc_contract
        FOREIGN KEY (amc_contract_id) REFERENCES amc_contracts(id) ON DELETE SET NULL`);
  }

  await knex.raw(`
    ALTER TABLE amc_contracts
      ADD COLUMN IF NOT EXISTS equipment_id INTEGER REFERENCES customer_equipment(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS warranty_registration_id INTEGER REFERENCES warranty_registrations(id) ON DELETE SET NULL
  `);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_amc_contracts_equipment ON amc_contracts(equipment_id) WHERE equipment_id IS NOT NULL`);

  // lifecycle_instances → sales_orders / projects.
  await knex.raw(`
    UPDATE lifecycle_instances li SET sales_order_id = NULL
     WHERE sales_order_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sales_orders s WHERE s.id = li.sales_order_id)`);
  await knex.raw(`
    UPDATE lifecycle_instances li SET project_id = NULL
     WHERE project_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = li.project_id)`);
  await knex.raw(`ALTER TABLE lifecycle_instances DROP CONSTRAINT IF EXISTS fk_lifecycle_sales_order`);
  await knex.raw(`ALTER TABLE lifecycle_instances ADD CONSTRAINT fk_lifecycle_sales_order
    FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id) ON DELETE SET NULL`);
  await knex.raw(`ALTER TABLE lifecycle_instances DROP CONSTRAINT IF EXISTS fk_lifecycle_project`);
  await knex.raw(`ALTER TABLE lifecycle_instances ADD CONSTRAINT fk_lifecycle_project
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL`);
}

export async function down(knex) {
  for (const t of AMC_REFS) await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS fk_${t}_amc_contract`);
  await knex.raw(`ALTER TABLE lifecycle_instances DROP CONSTRAINT IF EXISTS fk_lifecycle_sales_order`);
  await knex.raw(`ALTER TABLE lifecycle_instances DROP CONSTRAINT IF EXISTS fk_lifecycle_project`);
  await knex.raw(`ALTER TABLE amc_contracts DROP COLUMN IF EXISTS equipment_id, DROP COLUMN IF EXISTS warranty_registration_id`);
}
