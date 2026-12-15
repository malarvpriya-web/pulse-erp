/**
 * 20261214000006_component_inspection_cost.js
 *
 * Total cost of ownership per COMPONENT, continued from 20261214000005 (owner,
 * 14 Dec 26): incoming inspection cost differs by component too — a gauge-
 * checked machined part is not a bag of washers.
 *
 *   grn_items.inspection_cost                  what inspecting THIS component on
 *                                              THIS receipt cost. Recorded on the
 *                                              goods receipt, because inspection
 *                                              happens per delivery and one PO can
 *                                              arrive in several deliveries.
 *   inventory_items.inspection_cost_per_receipt the component's standing figure
 *                                              when no receipt has recorded one
 *
 * NULLABLE, NO DEFAULT: blank = not recorded, 0 = not inspected / no cost.
 * The company default in Procurement Settings is only the fallback.
 */
const CHECKS = [
  ['grn_items',       'chk_grn_items_inspection_cost_nonneg', 'inspection_cost IS NULL OR inspection_cost >= 0'],
  ['inventory_items', 'chk_items_inspection_cost_nonneg',     'inspection_cost_per_receipt IS NULL OR inspection_cost_per_receipt >= 0'],
];

export async function up(knex) {
  await knex.raw(`ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS inspection_cost numeric(14,2)`);
  await knex.raw(`ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS inspection_cost_per_receipt numeric(14,2)`);
  for (const [table, name, expr] of CHECKS) {
    const { rows } = await knex.raw(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [name]);
    if (!rows.length) await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
  await knex.raw(`COMMENT ON COLUMN grn_items.inspection_cost IS 'Cost of inspecting this component on this receipt. NULL = not recorded, 0 = none. Feeds TCO per component.'`);
  await knex.raw(`COMMENT ON COLUMN inventory_items.inspection_cost_per_receipt IS 'Standing incoming-inspection cost per receipt for this component. NULL = use the company default in Procurement Settings.'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE grn_items DROP COLUMN IF EXISTS inspection_cost`);
  await knex.raw(`ALTER TABLE inventory_items DROP COLUMN IF EXISTS inspection_cost_per_receipt`);
}
