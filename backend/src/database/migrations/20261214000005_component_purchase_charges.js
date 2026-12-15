/**
 * 20261214000005_component_purchase_charges.js
 *
 * Total cost of ownership is per COMPONENT, not per company (owner, 14 Dec 26).
 *
 * Freight and ordering cost differ from one component to the next — some carry
 * them, some do not — so the buyer records them on the purchase itself:
 *
 *   purchase_order_items.freight_amount    freight paid to bring THIS line in
 *   purchase_order_items.ordering_charges  cost of placing the order for THIS
 *                                          line (packing & forwarding, handling,
 *                                          courier, order fee …)
 *   inventory_items.ordering_cost_per_po   the component's standing ordering
 *                                          cost when no purchase has recorded one
 *
 * All three are NULLABLE with NO DEFAULT on purpose: blank = "not recorded",
 * a typed 0 = "measured, nothing charged". A DEFAULT 0 is how
 * purchase_orders.freight_amount lost that distinction
 * (project_tco_freight_inputs_never_captured). The TCO engine falls back to the
 * company figures in Procurement Settings only when these are blank.
 */
const CHECKS = [
  ['purchase_order_items', 'chk_poi_freight_amount_nonneg',   'freight_amount IS NULL OR freight_amount >= 0'],
  ['purchase_order_items', 'chk_poi_ordering_charges_nonneg', 'ordering_charges IS NULL OR ordering_charges >= 0'],
  ['inventory_items',      'chk_items_ordering_cost_nonneg',  'ordering_cost_per_po IS NULL OR ordering_cost_per_po >= 0'],
];

export async function up(knex) {
  await knex.raw(`ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS freight_amount numeric(14,2)`);
  await knex.raw(`ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS ordering_charges numeric(14,2)`);
  await knex.raw(`ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS ordering_cost_per_po numeric(14,2)`);
  for (const [table, name, expr] of CHECKS) {
    const { rows } = await knex.raw(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [name]);
    if (!rows.length) await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
  await knex.raw(`COMMENT ON COLUMN purchase_order_items.freight_amount IS 'Freight for this line, entered on the PO. NULL = not recorded, 0 = none charged. Feeds TCO per component.'`);
  await knex.raw(`COMMENT ON COLUMN purchase_order_items.ordering_charges IS 'Cost of placing the order for this line (P&F, handling, courier). NULL = not recorded, 0 = none. Feeds TCO per component.'`);
  await knex.raw(`COMMENT ON COLUMN inventory_items.ordering_cost_per_po IS 'Standing ordering cost per order for this component. NULL = use the company default in Procurement Settings.'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE purchase_order_items DROP COLUMN IF EXISTS freight_amount`);
  await knex.raw(`ALTER TABLE purchase_order_items DROP COLUMN IF EXISTS ordering_charges`);
  await knex.raw(`ALTER TABLE inventory_items DROP COLUMN IF EXISTS ordering_cost_per_po`);
}
