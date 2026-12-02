// Finance cash samples — 2026-12-01 (owner approved in session).
//
// The only receipt (R-10872-SEED09872) and payment (P-08692-SEED07692) were
// SEED rows kept as page samples on 27 Nov, but both pointed at JE0008, a
// DEPRECIATION journal — so no cash posting existed and the Cash Flow report
// was empty. This:
//   1. adds 2053 "Advance from Customers" (Liability) — missing from the chart;
//   2. records a sample customer advance (Dr 1001 Cash & Bank / Cr 2053) and a
//      sample supplier advance (Dr 1012 Advance to Suppliers / Cr 1001) through
//      the real API, so they post like any user's would. Advances, not invoice
//      or bill settlements: no existing invoice, bill or P&L figure changes;
//   3. deletes the two SEED rows (allocations cascade; the sample payment-batch
//      item's payment_id is SET NULL by its FK), backing them up to backups/
//      and audit_logs first. JE0008 itself (real depreciation) is untouched.
//
// Posts to 1001, NOT to the sample bank account: that account was deactivated
// on the owner's instruction (12 Nov, "SEED test account, must not be paid
// from") and is left as it is.
//
//   TOKEN=<superadmin JWT> node scripts/samples/finance-cash-samples-2026-12-01.mjs          # dry run
//   TOKEN=<superadmin JWT> node scripts/samples/finance-cash-samples-2026-12-01.mjs --apply
import fs from 'fs';
import path from 'path';
import pool from '../../src/config/db.js';

const APPLY = process.argv.includes('--apply');
const API = process.env.API_BASE || 'http://localhost:5000/api';
const TOKEN = process.env.TOKEN;
if (!TOKEN) { console.error('TOKEN env var required'); process.exit(1); }

const q = async (s, p = []) => (await pool.query(s, p)).rows;
async function call(method, url, body) {
  const r = await fetch(`${API}${url}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}
const one = async (sql, p, what) => {
  const rows = await q(sql, p);
  if (rows.length !== 1) throw new Error(`${what}: expected 1 row, got ${rows.length}`);
  return rows[0];
};

try {
  const cash   = await one(`SELECT id, code FROM chart_of_accounts WHERE code='1001' AND deleted_at IS NULL`, [], '1001 Cash & Bank');
  const advSup = await one(`SELECT id FROM chart_of_accounts WHERE code='1012' AND deleted_at IS NULL`, [], '1012 Advance to Suppliers');
  const group  = await one(`SELECT id FROM chart_of_accounts WHERE code='2050' AND deleted_at IS NULL`, [], '2050 Current Liabilities (Group)');
  const customer = await one(`SELECT id, name FROM parties WHERE name='TechCorp Ltd' AND deleted_at IS NULL AND company_id=1`, [], 'customer');
  const supplier = await one(`SELECT id, name FROM parties WHERE name='Office Supplies Co' AND deleted_at IS NULL AND company_id=1`, [], 'supplier');
  const seedR = await q(`SELECT * FROM receipts WHERE receipt_number='R-10872-SEED09872'`);
  const seedP = await q(`SELECT * FROM payments WHERE payment_number='P-08692-SEED07692'`);
  const existing2053 = await q(`SELECT id FROM chart_of_accounts WHERE code='2053' AND deleted_at IS NULL`);
  const already = await q(`SELECT id FROM receipts WHERE notes LIKE '(Sample) Advance received%'`);

  console.log({ cash: cash.code, seedReceipt: seedR.length, seedPayment: seedP.length, has2053: existing2053.length, samplesAlready: already.length });
  if (!APPLY) { console.log('Dry run — pass --apply to make the changes.'); process.exit(0); }
  if (already.length) throw new Error('Sample receipt already exists — refusing to run twice.');

  // 1. Advance from Customers
  let advCustId = existing2053[0]?.id;
  if (!advCustId) {
    const acc = await call('POST', '/finance/accounts', {
      code: '2053', name: 'Advance from Customers', account_type: 'Liability', parent_id: group.id,
      description: 'Money received from customers before an invoice is raised.',
    });
    advCustId = acc.id;
    console.log('created 2053', advCustId);
  }

  // 2. Samples through the real API
  const receipt = await call('POST', '/finance/receipts', {
    receipt_date: '2026-11-20', customer_id: customer.id, amount: 50000,
    payment_method: 'Bank Transfer', reference_number: 'NEFT-SAMPLE-001',
    notes: '(Sample) Advance received from customer against an upcoming order',
    bank_account_id: cash.id, accounts_receivable_id: advCustId, allocations: [],
  });
  console.log('receipt', receipt.receipt_number, receipt.id);
  const payment = await call('POST', '/finance/payments', {
    payment_date: '2026-11-25', payment_type: 'Advance', party_id: supplier.id, amount: 20000,
    payment_method: 'Bank Transfer', reference_number: 'NEFT-SAMPLE-002',
    notes: '(Sample) Advance paid to supplier for office supplies',
    bank_account_id: cash.id, accounts_payable_id: advSup.id, allocations: [],
  });
  console.log('payment', payment.payment_number, payment.id);

  // 3. Remove the SEED rows (backup + audit first)
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const backup = {
      receipts: seedR, payments: seedP,
      receipt_allocations: (await client.query(`SELECT * FROM receipt_allocations WHERE receipt_id = ANY($1)`, [seedR.map(r => r.id)])).rows,
      payment_allocations: (await client.query(`SELECT * FROM payment_allocations WHERE payment_id = ANY($1)`, [seedP.map(r => r.id)])).rows,
      payment_batch_items: (await client.query(`SELECT * FROM payment_batch_items WHERE payment_id = ANY($1)`, [seedP.map(r => r.id)])).rows,
    };
    const dir = path.resolve('backups'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `finance-seed-receipt-payment-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(backup, null, 2));
    for (const [t, rows] of [['receipts', seedR], ['payments', seedP]]) {
      if (!rows.length) continue;
      const { rows: [a] } = await client.query(
        `INSERT INTO audit_logs (user_id, module_name, action_type, reference_type, old_data_json, company_id, created_at)
         VALUES (NULL, 'finance', 'DELETE', $1, $2, 1, NOW()) RETURNING id`,
        [`seed_cleanup:${t}`, JSON.stringify({ reason: 'SEED row linked to depreciation journal JE0008; replaced by posted (Sample) row, 1 Dec 26', rows, related: backup })]);
      await client.query(`DELETE FROM ${t} WHERE id = ANY($1)`, [rows.map(r => r.id)]);
      console.log(`deleted ${t}`, rows.map(r => r.id), 'audit', a.id);
    }
    await client.query('COMMIT');
    console.log('backup', file);
  } catch (e) {
    await client.query('ROLLBACK'); throw e;
  } finally { client.release(); }
} catch (e) {
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
