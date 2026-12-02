/**
 * 20261201000004 — Finance → Tax & Compliance (1 Dec 26).
 *
 * 1. form16a_records.company_id — the table had none, so GET /tds/form16a listed
 *    every tenant's certificates. Backfilled from the deductee.
 * 2. rcm_self_invoices.company_id — GET /gst/rcm/gstr3b-table filtered on a
 *    column that did not exist and answered 500 every time. Backfilled from the
 *    bill.
 * 3. tds_deductees.vendor_id — a deductee is a supplier. party_id is INTEGER
 *    while parties.id is UUID, so nothing could ever link a deductee to anyone,
 *    and the bill → TDS register insert (party uuid into an int column) threw
 *    inside the journal savepoint and rolled back the bill's journal.
 * 4. Settings key 'tax_compliance' (finance-gated) — the page saved to
 *    'compliance', which is the QC/ISO permission module. The Finance role holds
 *    no compliance grant, so it could neither load nor save the page. Only the
 *    keys the page still offers are copied; GSTIN/TAN now live on the company
 *    profile only (Form 16A / 27D / 138 read them from there).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE form16a_records ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE`);
  await knex.raw(`
    UPDATE form16a_records f SET company_id = d.company_id
      FROM tds_deductees d WHERE d.id = f.deductee_id AND f.company_id IS NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_form16a_company ON form16a_records(company_id)`);

  await knex.raw(`ALTER TABLE rcm_self_invoices ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE`);
  await knex.raw(`
    UPDATE rcm_self_invoices r SET company_id = b.company_id
      FROM bills b WHERE b.id = r.bill_id AND r.company_id IS NULL`);

  await knex.raw(`ALTER TABLE tds_deductees ADD COLUMN IF NOT EXISTS vendor_id INTEGER REFERENCES vendors(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_tds_deductees_vendor ON tds_deductees(company_id, vendor_id)`);

  await knex.raw(`
    INSERT INTO company_settings (company_id, module, settings)
    SELECT company_id, 'tax_compliance',
           jsonb_strip_nulls(jsonb_build_object(
             'gst_filing_frequency', settings->'gst_filing_frequency',
             'gstr1_due_day',        settings->'gstr1_due_day',
             'gstr3b_due_day',       settings->'gstr3b_due_day',
             'tds_payment_due_day',  settings->'tds_payment_due_day',
             'einvoice_enabled',     settings->'einvoice_enabled',
             'alert_gst_due',        settings->'alert_gst_due',
             'alert_tds_due',        settings->'alert_tds_due'))
      FROM company_settings c
     WHERE module = 'compliance'
       AND NOT EXISTS (SELECT 1 FROM company_settings x WHERE x.company_id = c.company_id AND x.module = 'tax_compliance')
  `);
}

export async function down(knex) {
  await knex.raw(`DELETE FROM company_settings WHERE module = 'tax_compliance'`);
  await knex.raw(`ALTER TABLE tds_deductees DROP COLUMN IF EXISTS vendor_id`);
  await knex.raw(`ALTER TABLE rcm_self_invoices DROP COLUMN IF EXISTS company_id`);
  await knex.raw(`ALTER TABLE form16a_records DROP COLUMN IF EXISTS company_id`);
}
