/**
 * Finance → Payments: seed junk → valid samples (01 Dec 26).
 *
 * Every row the five Payments tabs showed was seed output with statuses the
 * code never writes ('active'), so the rows matched no filter and offered no
 * action. Per the keep-samples rule, one valid "(Sample)" row stays per tab;
 * rows with nothing to repair are removed. Each change is written to
 * audit_logs with the old row. One transaction; run with --apply to commit.
 *
 *   node scripts/payments_seed_cleanup_2026-12-01.mjs           # dry run
 *   node scripts/payments_seed_cleanup_2026-12-01.mjs --apply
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

  // 1. Bank account 22 — inactive but not deleted, so it showed as a normal
  //    account and was offered as a paying account that processing refused.
  const ba = await one(`SELECT * FROM bank_accounts WHERE id = 22 AND company_id = 1`);
  if (ba && ba.is_active === false && !ba.deleted_at) {
    const nu = await one(`UPDATE bank_accounts SET is_active = true, updated_at = NOW() WHERE id = 22 RETURNING *`);
    const a = await audit('SAMPLE_REPAIRED', 'bank_accounts', 22, ba, { is_active: true }, 1);
    log.push(`bank_accounts 22 → active (audit ${a.rows[0].id})`);
  }

  // 2. Payment batch 22 — status 'active' with approved/processed/rejected
  //    stamps all set at once, payment_count 5 for one line, mode 'Standard'.
  const pb = await one(`SELECT * FROM payment_batches WHERE id = 22 AND company_id = 1`);
  if (pb && !['draft', 'pending_approval', 'approved', 'processed', 'rejected'].includes(pb.status)) {
    const { rows: [{ n, total }] } = await c.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total FROM payment_batch_items WHERE batch_id = 22`);
    const { rows: [creator] } = await c.query(`SELECT id FROM users WHERE id = $1`, [pb.created_by]);
    await c.query(
      `UPDATE payment_batches
          SET batch_number = 'PB-SAMPLE-01', status = 'draft', payment_mode = 'neft',
              payment_count = $1, total_amount = $2, bill_count = NULL,
              notes = '(Sample) Cloud services — monthly supplier payment',
              batch_date = CURRENT_DATE, scheduled_date = NULL,
              approved_by = NULL, approved_at = NULL, processed_at = NULL,
              rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL,
              neft_file_path = NULL, created_by = $3, updated_at = NOW()
        WHERE id = 22`, [n, total, creator?.id ?? null]);
    await c.query(`UPDATE payment_batch_items SET payment_method = 'neft', status = NULL, notes = '(Sample)' WHERE batch_id = 22 AND payment_id IS NULL`);
    const a = await audit('SAMPLE_REPAIRED', 'payment_batches', 22, pb, { batch_number: 'PB-SAMPLE-01', status: 'draft', payment_count: n }, 1);
    log.push(`payment_batches 22 → PB-SAMPLE-01 draft, ${n} line(s) (audit ${a.rows[0].id})`);
  }

  // 3. PDC 21 — status 'active' (no filter shows it) and a past cheque date.
  const pdc = await one(`SELECT * FROM pdc_register WHERE id = 21 AND company_id = 1`);
  if (pdc && !['pending', 'deposited', 'cleared', 'bounced', 'cancelled'].includes(pdc.status)) {
    await c.query(
      `UPDATE pdc_register
          SET status = 'pending', cheque_date = CURRENT_DATE + 45, cheque_number = COALESCE(NULLIF(cheque_number, ''), '000451'),
              deposit_date = NULL, cleared_date = NULL, bounce_reason = NULL, bounce_charges = 0,
              notes = '(Sample) Customer post-dated cheque against an open invoice', updated_at = NOW()
        WHERE id = 21`);
    const a = await audit('SAMPLE_REPAIRED', 'pdc_register', 21, pdc, { status: 'pending' }, 1);
    log.push(`pdc_register 21 → pending, dated +45 days (audit ${a.rows[0].id})`);
  }

  // 4. Gateway junk: a payment transaction on NO invoice (it could never be
  //    listed — history joins invoices) and its order whose link STATUS is a URL.
  const pts = (await c.query(`SELECT * FROM payment_transactions WHERE invoice_id IS NULL AND company_id = 1`)).rows;
  for (const t of pts) {
    await c.query(`DELETE FROM payment_transactions WHERE id = $1`, [t.id]);
    const a = await audit('SEED_JUNK_DELETED', 'payment_transactions', t.id, t, null, 1);
    log.push(`payment_transactions ${t.id} deleted (audit ${a.rows[0].id})`);
  }
  const pgos = (await c.query(`SELECT * FROM payment_gateway_orders WHERE invoice_id IS NULL AND company_id = 1`)).rows;
  for (const o of pgos) {
    await c.query(`DELETE FROM payment_gateway_orders WHERE id = $1`, [o.id]);
    const a = await audit('SEED_JUNK_DELETED', 'payment_gateway_orders', o.id, o, null, 1);
    log.push(`payment_gateway_orders ${o.id} deleted (audit ${a.rows[0].id})`);
  }

  // 5. Forex revaluation 22 — status 'active', period 'SEED period 1', never
  //    posted. The real draft run (27) stays as the tab's sample.
  const rv = await one(`SELECT * FROM forex_revaluations WHERE id = 22 AND company_id = 1 AND status = 'active' AND journal_entry_id IS NULL`);
  if (rv) {
    await c.query(`DELETE FROM forex_revaluations WHERE id = 22`);
    const a = await audit('SEED_JUNK_DELETED', 'forex_revaluations', 22, rv, null, 1);
    log.push(`forex_revaluations 22 deleted (audit ${a.rows[0].id})`);
  }

  // 6. Seed values in fields the forms read back: account_type 'Standard' (not
  //    an option of the Account Type select, so Edit showed the wrong type),
  //    "SEED" bank name / account number, PDC reference_type 'Standard'.
  const ba2 = await one(`SELECT * FROM bank_accounts WHERE id = 22 AND company_id = 1`);
  if (ba2 && (ba2.account_type === 'Standard' || /SEED/i.test(`${ba2.bank_name} ${ba2.account_number}`))) {
    await c.query(
      `UPDATE bank_accounts
          SET account_name = 'HDFC Current A/c (Sample)', bank_name = 'HDFC Bank', account_type = 'current',
              account_number = '50100001016820', account_number_last4 = '6820', updated_at = NOW()
        WHERE id = 22`);
    const a = await audit('SAMPLE_REPAIRED', 'bank_accounts', 22, ba2, { account_type: 'current', bank_name: 'HDFC Bank' }, 1);
    log.push(`bank_accounts 22 → HDFC Current A/c (Sample) (audit ${a.rows[0].id})`);
  }
  const pdc2 = await one(`SELECT * FROM pdc_register WHERE id = 21 AND company_id = 1 AND reference_type = 'Standard'`);
  if (pdc2) {
    await c.query(`UPDATE pdc_register SET reference_type = NULL, reference_id = NULL, bank_name = COALESCE(NULLIF(bank_name, ''), 'ICICI Bank') WHERE id = 21`);
    const a = await audit('SAMPLE_REPAIRED', 'pdc_register', 21, pdc2, { reference_type: null }, 1);
    log.push(`pdc_register 21 → reference cleared (audit ${a.rows[0].id})`);
  }

  if (APPLY) { await c.query('COMMIT'); console.log('APPLIED'); }
  else { await c.query('ROLLBACK'); console.log('DRY RUN (rolled back) — pass --apply to commit'); }
  log.forEach(l => console.log(' ·', l));
} catch (e) {
  await c.query('ROLLBACK');
  console.error('FAILED, nothing changed:', e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
