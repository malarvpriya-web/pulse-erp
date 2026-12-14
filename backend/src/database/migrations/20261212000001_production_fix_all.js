/**
 * Production module check — fix-all (12 Dec 26).
 *
 * 1. subcontract_orders.production_order_id had no foreign key: all five sample
 *    job-work orders pointed at production orders 1–5, which never existed.
 *    Dangling links are cleared and the key is added (ON DELETE SET NULL).
 * 2. The sample job-work orders were numbered SO-… — the sales-order prefix. New
 *    ones are SC-<id>; the samples are renumbered to match.
 * 3. BOM rows typed as free text are linked to the item master where the text
 *    matches exactly ONE active item by code or name (same rule as the new
 *    bomItems.js resolveItem). Ambiguous or unknown text stays unlinked.
 * 4. Booked work-centre downtime could not be cancelled: status + who/when.
 */

export async function up(knex) {
  // 1. job-work → production order
  await knex.raw(`
    UPDATE subcontract_orders s SET production_order_id = NULL
     WHERE production_order_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM production_orders p WHERE p.id = s.production_order_id)`);
  await knex.raw(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'subcontract_orders_production_order_fk') THEN
        ALTER TABLE subcontract_orders
          ADD CONSTRAINT subcontract_orders_production_order_fk
          FOREIGN KEY (production_order_id) REFERENCES production_orders(id) ON DELETE SET NULL;
      END IF;
    END $$`);

  // 2. sample job-work numbers SO-… → SC-<id>
  await knex.raw(`
    UPDATE subcontract_orders
       SET sc_number = 'SC-' || LPAD(id::text, 5, '0')
     WHERE sc_number LIKE 'SO-%'`);

  // 3. link BOM components and products to the item master (unique exact match)
  await knex.raw(`
    UPDATE bom_lines l
       SET component_id = m.item_id
      FROM (
        SELECT l2.id AS line_id, MIN(i.id) AS item_id
          FROM bom_lines l2
          JOIN inventory_items i
            ON (i.company_id = l2.company_id OR i.company_id IS NULL)
           AND COALESCE(i.is_active, true) = true
           AND (LOWER(i.item_code) = LOWER(TRIM(l2.component_name)) OR LOWER(i.item_name) = LOWER(TRIM(l2.component_name)))
         WHERE l2.component_id IS NULL
         GROUP BY l2.id
        HAVING COUNT(DISTINCT i.id) = 1
      ) m
     WHERE l.id = m.line_id`);
  await knex.raw(`
    UPDATE bom_headers h
       SET product_id = m.item_id
      FROM (
        SELECT h2.id AS bom_id, MIN(i.id) AS item_id
          FROM bom_headers h2
          JOIN inventory_items i
            ON (i.company_id = h2.company_id OR i.company_id IS NULL)
           AND COALESCE(i.is_active, true) = true
           AND (LOWER(i.item_code) = LOWER(TRIM(h2.product_name)) OR LOWER(i.item_name) = LOWER(TRIM(h2.product_name)))
         WHERE h2.product_id IS NULL
         GROUP BY h2.id
        HAVING COUNT(DISTINCT i.id) = 1
      ) m
     WHERE h.id = m.bom_id`);

  // 4. downtime can be cancelled
  await knex.raw(`ALTER TABLE work_centre_downtime ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'booked'`);
  await knex.raw(`ALTER TABLE work_centre_downtime ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
  await knex.raw(`ALTER TABLE work_centre_downtime ADD COLUMN IF NOT EXISTS cancelled_by INTEGER`);
  await knex.raw(`ALTER TABLE work_centre_downtime ADD COLUMN IF NOT EXISTS cancel_reason TEXT`);

  // 5. Scenario runs are tagged so the real screens ignore them. A what-if ran
  //    the real MRP/CRP engines and its runs then became "the latest run" in
  //    MRP Workbench, Shortages, S&OP and the CRP engine.
  await knex.raw(`ALTER TABLE mrp_runs ADD COLUMN IF NOT EXISTS scenario_id INTEGER`);
  await knex.raw(`ALTER TABLE crp_runs ADD COLUMN IF NOT EXISTS scenario_id INTEGER`);
  await knex.raw(`
    UPDATE mrp_runs m SET scenario_id = s.id
      FROM planning_scenarios s WHERE s.mrp_run_id = m.id AND m.scenario_id IS NULL`);
  await knex.raw(`
    UPDATE crp_runs c SET scenario_id = s.id
      FROM planning_scenarios s WHERE s.crp_run_id = c.id AND c.scenario_id IS NULL`);
  // Exact pre-scenario values, so an interrupted run can be put back by hand.
  await knex.raw(`ALTER TABLE planning_scenarios ADD COLUMN IF NOT EXISTS restore_snapshot JSONB`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE subcontract_orders DROP CONSTRAINT IF EXISTS subcontract_orders_production_order_fk`);
  // Links, renumbering and the downtime columns are left in place: they hold data.
}
