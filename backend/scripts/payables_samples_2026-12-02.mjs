/**
 * Finance → Payables: seed junk → valid samples (02 Dec 26).
 *
 * BILL-001 "Office Supplies Co (Sample)" had no supplier link, a total of
 * ₹12,000 over lines that added to ₹10,00,000 (seed filler text), a date in
 * the previous FY (so the Bills tab never showed it) and a due date months
 * past. DN-04605-SEED03605 had CGST, SGST and IGST all at 1,800 (illegal
 * together) on a ₹1,800 taxable value with a ₹1,25,000 total, and a journal id
 * on a draft. Per the keep-samples rule both stay, repaired into valid
 * samples:
 *   · BILL-001 → Office Supplies Co, one ₹12,000 line at 0% GST, dated this
 *     month, pending approval (a sample for the approval flow).
 *   · DN 21    → a draft against the Dell sample bill: ₹1,000 + CGST/SGST 9%.
 * The two throwaway rows the 02 Dec API check created and soft-deleted (bill
 * 15021, DN 27) are removed. Every change goes to audit_logs with the old row.
 * One transaction; run with --apply to commit.
 *
 *   node scripts/payables_samples_2026-12-02.mjs           # dry run
 *   node scripts/payables_samples_2026-12-02.mjs --apply
 */
import 'dotenv/config';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const c = new pg.Client({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
await c.connect();

const audit = (action, table, id, oldRow, newRow, companyId) => c.query(
  `INSERT INTO audit_logs (user_id, module_name, action_type, reference_id, reference_type, old_data_json, new_data_json, company_id)
   VALUES (NULL, 'finance', $1, $2, $3, $4, $5, $6) RETURNING id`,
  [action, String(id), table, oldRow ? JSON.stringify(oldRow) : null, newRow ? JSON.stringify(newRow) : null, companyId ?? null]);
const one = async (sql, p) => (await c.query(sql, p)).rows[0];
const log = [];

try {
  await c.query('BEGIN');

  // 1. BILL-001
  const b = await one(`SELECT * FROM bills WHERE id = 1 AND company_id = 1 AND deleted_at IS NULL`);
  const office = await one(`SELECT id, name FROM parties WHERE company_id = 1 AND name = 'Office Supplies Co' AND deleted_at IS NULL LIMIT 1`);
  if (b && office && b.journal_entry_id == null && ['pending', 'draft'].includes(String(b.status).toLowerCase())) {
    const items = (await c.query(`SELECT * FROM bill_items WHERE bill_id = 1`)).rows;
    await c.query(`DELETE FROM bill_items WHERE bill_id = 1`);
    await c.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_price, tax_rate, amount)
                   VALUES (1, 'Office stationery — monthly supply (Sample)', 1, 12000, 0, 12000)`);
    const nu = await one(
      `UPDATE bills SET supplier_id = $1, party_name = 'Office Supplies Co (Sample)', bill_date = '2026-11-25', due_date = '2026-12-25',
              payment_terms = 30, subtotal = 12000, tax_amount = 0, cgst = 0, sgst = 0, igst = 0, total_amount = 12000,
              tds_amount = 0, tds_rate = 0, tds_section = NULL, net_payable = 12000, paid_amount = 0, balance = 12000,
              status = 'pending', approval_status = 'Pending', notes = '(Sample) awaiting approval', updated_at = NOW()
        WHERE id = 1 RETURNING *`, [office.id]);
    const a = await audit('SAMPLE_REPAIRED', 'bills', 1, { ...b, items }, nu, 1);
    log.push(`bills 1 (BILL-001) repaired → pending ₹12,000, Office Supplies Co (audit ${a.rows[0].id})`);
  } else log.push('bills 1: skipped (not found / already posted)');

  // 2. DN 21
  const dn = await one(`SELECT * FROM debit_notes WHERE id = 21 AND company_id = 1 AND deleted_at IS NULL`);
  const dell = await one(`SELECT id FROM bills WHERE company_id = 1 AND bill_number = 'DELL/SMPL/2611-042' AND deleted_at IS NULL`);
  const dellParty = '28f3a65e-bd17-4a2e-9af3-078b69495f66';
  if (dn && dn.status === 'draft') {
    const items = (await c.query(`SELECT * FROM debit_note_items WHERE debit_note_id = 21`)).rows;
    await c.query(`DELETE FROM debit_note_items WHERE debit_note_id = 21`);
    const nu = await one(
      `UPDATE debit_notes SET debit_note_number = 'DN-2026-0003', party_id = $1, party_name = 'Dell Technologies', party_gstin = NULL,
              original_bill_id = $2, debit_note_date = '2026-12-01', reason = 'price_revision',
              taxable_value = 1000, cgst = 90, sgst = 90, igst = 0, cess = 0, total_amount = 1180, journal_entry_id = NULL,
              notes = '(Sample) draft — price difference on docking stations', updated_at = NOW()
        WHERE id = 21 RETURNING *`, [dellParty, dell?.id ?? null]);
    const a = await audit('SAMPLE_REPAIRED', 'debit_notes', 21, { ...dn, items }, nu, 1);
    log.push(`debit_notes 21 repaired → draft ₹1,180 vs Dell sample bill (audit ${a.rows[0].id})`);
  } else log.push('debit_notes 21: skipped');

  // 3. throwaway rows from the API check (soft-deleted already)
  const tb = await one(`SELECT * FROM bills WHERE id = 15021 AND deleted_at IS NOT NULL AND journal_entry_id IS NULL`);
  if (tb) {
    await c.query(`DELETE FROM bills WHERE id = 15021`);
    const a = await audit('JUNK_REMOVED', 'bills', 15021, tb, null, 1);
    log.push(`bills 15021 (API check) removed (audit ${a.rows[0].id})`);
  }
  const td = await one(`SELECT * FROM debit_notes WHERE id = 27 AND deleted_at IS NOT NULL AND journal_entry_id IS NULL`);
  if (td) {
    await c.query(`DELETE FROM debit_notes WHERE id = 27`);
    const a = await audit('JUNK_REMOVED', 'debit_notes', 27, td, null, 1);
    log.push(`debit_notes 27 (API check) removed (audit ${a.rows[0].id})`);
  }

  if (APPLY) await c.query('COMMIT'); else await c.query('ROLLBACK');
  console.log((APPLY ? 'APPLIED' : 'DRY RUN') + '\n  ' + log.join('\n  '));
} catch (e) {
  await c.query('ROLLBACK');
  console.error('FAILED, rolled back:', e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
