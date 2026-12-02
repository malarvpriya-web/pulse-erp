/**
 * 20261130000001 — one NCR register (30 Nov 26 procurement audit).
 *
 * Procurement → Quality Inspection raised supplier NCRs into
 * `non_conformance_reports`; Quality → NCR Management, CAPA, the NCR
 * escalation cron and the vendor scorecard all read `ncr_reports`. A defect
 * raised by the buyer therefore never reached the quality team, and a defect
 * raised by quality never showed on the procurement screen.
 *
 * `ncr_reports` becomes the only register. It gains the two fields only the
 * procurement screen used (attachment, CAPA due date); the procurement rows
 * are copied across (matched on ncr_number, so a re-run copies nothing twice);
 * the old table is kept, renamed, as the record of what was moved.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE ncr_reports ADD COLUMN IF NOT EXISTS attachment_url TEXT;
    ALTER TABLE ncr_reports ADD COLUMN IF NOT EXISTS capa_due_date DATE;
  `);

  const { rows: [t] } = await knex.raw(`SELECT to_regclass('public.non_conformance_reports') AS t`);
  if (!t?.t) return;

  await knex.raw(`
    INSERT INTO ncr_reports
      (title, description, ncr_number, severity, status, disposition, grn_id, po_id, vendor_id,
       source, type, quantity_rejected, resolution, resolved_at, capa_due_date, attachment_url,
       reference_type, reference_id, company_id, created_at, updated_at)
    SELECT LEFT(COALESCE(NULLIF(n.defect_description, ''), 'Supplier non-conformance'), 200),
           n.defect_description, n.ncr_number, COALESCE(n.severity, 'minor'),
           COALESCE(n.status, 'open'), n.disposition, n.grn_id, g.po_id, n.vendor_id,
           'procurement', 'supplier', n.quantity_affected, n.capa_action, n.closed_at,
           n.capa_due_date, n.attachment_url,
           CASE WHEN n.grn_id IS NOT NULL THEN 'grn' END, n.grn_id,
           n.company_id, n.created_at, COALESCE(n.closed_at, n.created_at)
      FROM non_conformance_reports n
      LEFT JOIN goods_receipt_notes g ON g.id = n.grn_id
     WHERE NOT EXISTS (SELECT 1 FROM ncr_reports r WHERE r.ncr_number = n.ncr_number)
  `);

  await knex.raw(`ALTER TABLE non_conformance_reports RENAME TO non_conformance_reports_retired_20261130`);
}

export async function down(knex) {
  const { rows: [t] } = await knex.raw(`SELECT to_regclass('public.non_conformance_reports_retired_20261130') AS t`);
  if (t?.t) {
    await knex.raw(`ALTER TABLE non_conformance_reports_retired_20261130 RENAME TO non_conformance_reports`);
    await knex.raw(`DELETE FROM ncr_reports r USING non_conformance_reports n WHERE r.ncr_number = n.ncr_number AND r.source = 'procurement' AND r.type = 'supplier'`);
  }
}
