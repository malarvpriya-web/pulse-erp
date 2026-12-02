/**
 * 20261126000003 — what a trip is for, and the supplier link (26 Nov 26).
 *
 *  travel_requests  trip_for (sales | project | service | supplier | internal),
 *                   the supplier visited (vendor_id + name) and the supplier
 *                   purchase order the visit is about (purchase_order_id).
 *                   Existing trips get trip_for from their travel type.
 *  visit_reports    the supplier visited, so a supplier visit report links to
 *                   Vendor 360 the way a customer visit links to Customer 360.
 *  master_values    supplier-side travel types (Supplier Visit, Vendor Audit,
 *                   Material Inspection, Expediting).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const SUPPLIER_TYPES = ['Supplier Visit', 'Vendor Audit', 'Material Inspection', 'Expediting'];

export async function up(knex) {
  await knex.raw(`
    ALTER TABLE travel_requests
      ADD COLUMN IF NOT EXISTS trip_for          VARCHAR(20),
      ADD COLUMN IF NOT EXISTS vendor_id         INTEGER,
      ADD COLUMN IF NOT EXISTS vendor_name       VARCHAR(255),
      ADD COLUMN IF NOT EXISTS purchase_order_id INTEGER`);
  await knex.raw(`
    ALTER TABLE visit_reports
      ADD COLUMN IF NOT EXISTS vendor_id   INTEGER,
      ADD COLUMN IF NOT EXISTS vendor_name VARCHAR(255)`);
  await knex.raw(`
    UPDATE travel_requests SET trip_for = CASE
      WHEN travel_type IN ('Sales Visit','Customer Meeting','Tender Discussion') THEN 'sales'
      WHEN travel_type IN ('Site Survey','Application Engineering','Design Discussion','FAT Support','Installation','Commissioning') THEN 'project'
      WHEN travel_type IN ('Service Visit','AMC Visit') THEN 'service'
      WHEN travel_type IN ('Supplier Visit','Vendor Audit','Material Inspection','Expediting') THEN 'supplier'
      ELSE 'internal' END
     WHERE trip_for IS NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_travel_requests_project ON travel_requests (project_id) WHERE project_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_travel_requests_opportunity ON travel_requests (opportunity_id) WHERE opportunity_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_travel_requests_vendor ON travel_requests (vendor_id) WHERE vendor_id IS NOT NULL`);
  const { rows: [m] } = await knex.raw(`SELECT COALESCE(MAX(sort_order), 0) AS s FROM master_values WHERE type = 'TRAVEL_TYPE' AND company_id IS NULL`);
  let sort = Number(m?.s || 0);
  for (const v of SUPPLIER_TYPES) {
    sort += 1;
    await knex.raw(`
      INSERT INTO master_values (type, value, sort_order, is_active, company_id)
      SELECT 'TRAVEL_TYPE', $1::text, $2::int, true, NULL
       WHERE NOT EXISTS (SELECT 1 FROM master_values WHERE type = 'TRAVEL_TYPE' AND company_id IS NULL AND LOWER(value) = LOWER($1::text))`, [v, sort]);
  }
}

export async function down(knex) {
  await knex.raw(`DELETE FROM master_values WHERE type = 'TRAVEL_TYPE' AND company_id IS NULL AND value = ANY($1::text[])`, [SUPPLIER_TYPES]);
  await knex.raw(`DROP INDEX IF EXISTS idx_travel_requests_vendor`);
  await knex.raw(`DROP INDEX IF EXISTS idx_travel_requests_opportunity`);
  await knex.raw(`DROP INDEX IF EXISTS idx_travel_requests_project`);
  await knex.raw(`ALTER TABLE visit_reports DROP COLUMN IF EXISTS vendor_name, DROP COLUMN IF EXISTS vendor_id`);
  await knex.raw(`ALTER TABLE travel_requests DROP COLUMN IF EXISTS purchase_order_id, DROP COLUMN IF EXISTS vendor_name, DROP COLUMN IF EXISTS vendor_id, DROP COLUMN IF EXISTS trip_for`);
}
