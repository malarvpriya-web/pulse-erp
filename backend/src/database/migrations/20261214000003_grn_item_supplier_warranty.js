/**
 * 20261214000003_grn_item_supplier_warranty.js
 *
 * Equipment 360 traceability, follow-up to 20261214000002.
 *
 * A receipt held for IQC posts its stock LATER, from grn_items (releaseAfterIqc),
 * not from the request. So anything the store keeper typed at the door has to be
 * on grn_items or it is lost at release. grn_items already keeps the supplier lot
 * identity; this adds the supplier warranty months stated on the consignment.
 * NULL = inherit from the PO line (trg_batch_supplier_warranty).
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS supplier_warranty_months integer`);
  const { rows } = await knex.raw(`SELECT 1 FROM pg_constraint WHERE conname = $1`, ['chk_grn_items_supplier_warranty_nonneg']);
  if (!rows.length) {
    await knex.raw(`
      ALTER TABLE grn_items ADD CONSTRAINT chk_grn_items_supplier_warranty_nonneg
        CHECK (supplier_warranty_months IS NULL OR supplier_warranty_months >= 0)`);
  }
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE grn_items DROP COLUMN IF EXISTS supplier_warranty_months`);
}
