/**
 * 20261214000002_equipment360_traceability.js
 *
 * Equipment 360 traceability (14 Dec 26). Makes the full top-to-bottom chain
 * (installed unit → factory serial → components → lots → GRN → PO → supplier,
 * who assembled, who tested, warranty) reachable from one installed unit.
 *
 * 1. customer_equipment.serial_id — a real link from an installed unit to the
 *    factory serial it was built as. Until now the only link was an exact TEXT
 *    match of customer_equipment.serial_number against serial_numbers, and it
 *    matched 0 of 7 units, so no genealogy could appear. One live unit per
 *    serial (partial unique index). Backfilled ONLY where the text already
 *    matches exactly in the same company — no link is guessed.
 *
 * 2. Supplier warranty on bought-in components, carried through the chain:
 *      quote / vendor price list (warranty_months already there)
 *        → purchase_order_items.warranty_months          (new)
 *        → inventory_batches.supplier_warranty_months    (new)
 *        → inventory_batches.supplier_warranty_end       (new, received_date + months)
 *    Before this the supplier's warranty was captured at quote stage and then
 *    dropped, so nobody could say whether a failed component was still under the
 *    supplier's warranty (i.e. claimable back from the supplier).
 *
 *    Defaults are derived by triggers so EVERY path that writes a PO line or a
 *    batch (manual PO, RFQ award, amendment, GRN, manual batch) is covered
 *    without each caller having to remember:
 *      PO line : explicit value, else the vendor price list for item+vendor
 *      batch   : explicit value, else the PO line behind its GRN, else the
 *                vendor price list for item+supplier
 *    The end date is always recomputed from received_date + months, never typed.
 */

export async function up(knex) {
  // ── 1. equipment → factory serial ──────────────────────────────────────────
  await knex.raw(`ALTER TABLE customer_equipment ADD COLUMN IF NOT EXISTS serial_id integer`);
  const { rows: fk } = await knex.raw(
    `SELECT 1 FROM pg_constraint WHERE conname = $1`, ['customer_equipment_serial_id_fkey']);
  if (!fk.length) {
    await knex.raw(`
      ALTER TABLE customer_equipment
        ADD CONSTRAINT customer_equipment_serial_id_fkey
        FOREIGN KEY (serial_id) REFERENCES serial_numbers(id) ON DELETE SET NULL`);
  }
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_equipment_serial_id
      ON customer_equipment (serial_id) WHERE serial_id IS NOT NULL`);
  await knex.raw(`
    UPDATE customer_equipment ce
       SET serial_id = sn.id
      FROM serial_numbers sn
     WHERE ce.serial_id IS NULL
       AND sn.serial_number = ce.serial_number
       AND sn.company_id = ce.company_id
       AND sn.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM customer_equipment x WHERE x.serial_id = sn.id)`);

  // ── 2. supplier warranty columns ───────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE purchase_order_items
      ADD COLUMN IF NOT EXISTS warranty_months integer`);
  await knex.raw(`
    ALTER TABLE inventory_batches
      ADD COLUMN IF NOT EXISTS supplier_warranty_months integer,
      ADD COLUMN IF NOT EXISTS supplier_warranty_end    date`);

  for (const [name, table, col] of [
    ['chk_poi_warranty_months_nonneg', 'purchase_order_items', 'warranty_months'],
    ['chk_batch_supplier_warranty_nonneg', 'inventory_batches', 'supplier_warranty_months'],
  ]) {
    const { rows } = await knex.raw(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [name]);
    if (!rows.length) {
      await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${col} IS NULL OR ${col} >= 0)`);
    }
  }

  // Vendor price-list warranty for an item from a supplier.
  await knex.raw(`
    CREATE OR REPLACE FUNCTION fn_vendor_warranty_months(p_item_id int, p_vendor_id int)
    RETURNS int LANGUAGE sql STABLE AS $fn$
      SELECT ivp.warranty_months
        FROM item_vendor_prices ivp
       WHERE ivp.item_id = p_item_id AND ivp.vendor_id = p_vendor_id
         AND ivp.deleted_at IS NULL AND ivp.warranty_months IS NOT NULL
       ORDER BY ivp.is_preferred DESC NULLS LAST, ivp.updated_at DESC NULLS LAST, ivp.id DESC
       LIMIT 1
    $fn$`);

  // Supplier warranty months a batch inherits: PO line behind its GRN first.
  await knex.raw(`
    CREATE OR REPLACE FUNCTION fn_batch_supplier_warranty_months(p_item_id int, p_grn_id int, p_supplier_id int)
    RETURNS int LANGUAGE sql STABLE AS $fn$
      SELECT COALESCE(
        (SELECT poi.warranty_months
           FROM goods_receipt_notes g
           JOIN purchase_order_items poi ON poi.po_id = g.po_id AND poi.item_id = p_item_id
          WHERE g.id = p_grn_id AND poi.warranty_months IS NOT NULL
          ORDER BY poi.id LIMIT 1),
        fn_vendor_warranty_months(p_item_id, p_supplier_id)
      )
    $fn$`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION trg_poi_warranty_default() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW.warranty_months IS NULL AND NEW.item_id IS NOT NULL THEN
        NEW.warranty_months := fn_vendor_warranty_months(
          NEW.item_id, (SELECT supplier_id FROM purchase_orders WHERE id = NEW.po_id));
      END IF;
      RETURN NEW;
    END $fn$`);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_poi_warranty_default ON purchase_order_items`);
  await knex.raw(`
    CREATE TRIGGER trg_poi_warranty_default
      BEFORE INSERT ON purchase_order_items
      FOR EACH ROW EXECUTE FUNCTION trg_poi_warranty_default()`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION trg_batch_supplier_warranty() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' AND NEW.supplier_warranty_months IS NULL THEN
        NEW.supplier_warranty_months := fn_batch_supplier_warranty_months(
          NEW.item_id, NEW.grn_id, NEW.supplier_id);
      END IF;
      NEW.supplier_warranty_end := CASE
        WHEN NEW.supplier_warranty_months IS NOT NULL AND NEW.received_date IS NOT NULL
          THEN (NEW.received_date + make_interval(months => NEW.supplier_warranty_months))::date
        ELSE NULL END;
      RETURN NEW;
    END $fn$`);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_batch_supplier_warranty ON inventory_batches`);
  await knex.raw(`
    CREATE TRIGGER trg_batch_supplier_warranty
      BEFORE INSERT OR UPDATE OF supplier_warranty_months, received_date ON inventory_batches
      FOR EACH ROW EXECUTE FUNCTION trg_batch_supplier_warranty()`);

  // Backfill: only where a real source exists (PO line or vendor price list).
  await knex.raw(`
    UPDATE purchase_order_items poi
       SET warranty_months = fn_vendor_warranty_months(poi.item_id, po.supplier_id)
      FROM purchase_orders po
     WHERE po.id = poi.po_id AND poi.warranty_months IS NULL AND poi.item_id IS NOT NULL
       AND fn_vendor_warranty_months(poi.item_id, po.supplier_id) IS NOT NULL`);
  await knex.raw(`
    UPDATE inventory_batches b
       SET supplier_warranty_months = fn_batch_supplier_warranty_months(b.item_id, b.grn_id, b.supplier_id)
     WHERE b.supplier_warranty_months IS NULL
       AND fn_batch_supplier_warranty_months(b.item_id, b.grn_id, b.supplier_id) IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_batch_supplier_warranty ON inventory_batches`);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_poi_warranty_default ON purchase_order_items`);
  await knex.raw(`DROP FUNCTION IF EXISTS trg_batch_supplier_warranty()`);
  await knex.raw(`DROP FUNCTION IF EXISTS trg_poi_warranty_default()`);
  await knex.raw(`DROP FUNCTION IF EXISTS fn_batch_supplier_warranty_months(int, int, int)`);
  await knex.raw(`DROP FUNCTION IF EXISTS fn_vendor_warranty_months(int, int)`);
  await knex.raw(`ALTER TABLE inventory_batches DROP COLUMN IF EXISTS supplier_warranty_end, DROP COLUMN IF EXISTS supplier_warranty_months`);
  await knex.raw(`ALTER TABLE purchase_order_items DROP COLUMN IF EXISTS warranty_months`);
  await knex.raw(`DROP INDEX IF EXISTS uq_customer_equipment_serial_id`);
  await knex.raw(`ALTER TABLE customer_equipment DROP COLUMN IF EXISTS serial_id`);
}
