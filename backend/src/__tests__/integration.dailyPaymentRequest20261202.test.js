/**
 * Daily Payment Request (2 Dec 26).
 *
 * Owner's rule: Finance lists each day what it wants to pay, with a reason
 * and an amount; the super admin (the only management) approves line by line;
 * ONLY an approved line can be paid.
 *
 *   · request: one per day, never a past day; a line needs a reason, and a
 *     record that is really due (an unapproved bill is not); one live line
 *     per record; part amounts only for supplier bills
 *   · decisions: super admin only; reject needs a reason; approve can lower
 *     the amount, never raise it; revoke an unused approval
 *   · the gate: a bill cannot be paid before approval (draft, pending, none),
 *     above the approved amount, or twice; a payment uses the approval
 *   · a manual voucher that takes money out of the bank names an approved
 *     GST / other line, and posting it uses that line
 *   · the switch is the super admin's; off → payments are not gated
 *   · the Approval Center row is the super admin's alone
 *   · reversing a payment voucher gives its approval back
 *   · a payment with no company is refused, never waved through the gate
 *   · GST: a month's GST is paid from its own screen with an approved line;
 *     the journal clears the payable, uses the input credit and credits the
 *     bank; cancelling reverses it and gives the approval back
 *
 * Real routers and database; two throwaway companies, removed afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';

const here = dirname(fileURLToPath(import.meta.url));
if (!process.env.DATABASE_URL) {
  const envText = readFileSync(resolve(here, '../../.env'), 'utf8');
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1]?.trim();
  if (!dbPassword) throw new Error('DB_PASSWORD not found in backend/.env — this suite needs a real database.');
  process.env.DB_PASSWORD = dbPassword;
}

const { default: pool }            = await import('../config/db.js');
const { verifyToken }              = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }      = await import('../shared/scope.js');
const { buildApp }                 = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: dprRoutes }       = await import('../modules/finance/dailyPaymentRequest.routes.js');
const { default: financeRoutes }   = await import('../modules/finance/routes/finance.routes.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');
const { SOURCE_BY_TYPE }           = await import('../modules/approvals/approvals.sources.js');
const { default: extendedRoutes }  = await import('../modules/finance/routes/extended.routes.js');
const { default: gstRoutes }       = await import('../modules/finance/gst.routes.js');
const dprService                   = await import('../modules/finance/services/dailyPaymentRequest.service.js');
const { verifiedVendorFixture, dropBeneficiaryFixtures } = await import('./helpers/paymentGlFixture.js');

const app = buildApp(
  ['/api/finance/daily-payments', verifyToken, requireCompanyScope, dprRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
  ['/api/fin-ext', verifyToken, requireCompanyScope, extendedRoutes],
  ['/api/gst', verifyToken, requireCompanyScope, gstRoutes],
);

const PREFIX = 'ZZDPR';
const stamp = Date.now().toString().slice(-8);
let co, other, today;
const U = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const base = '/api/finance/daily-payments';

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch((e) => console.warn('[sweep]', e.message));
  await q(`DELETE FROM gst_payments WHERE company_id = $1`);
  await q(`DELETE FROM bank_transactions WHERE bank_account_id IN (SELECT id FROM bank_accounts WHERE company_id = $1)`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments WHERE company_id = $1)`);
  await q(`DELETE FROM payments WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM daily_payment_request_lines WHERE company_id = $1`);
  await q(`DELETE FROM daily_payment_requests WHERE company_id = $1`);
  await q(`DELETE FROM payment_batch_items WHERE batch_id IN (SELECT id FROM payment_batches WHERE company_id = $1)`);
  await q(`DELETE FROM payment_batches WHERE company_id = $1`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await dropBeneficiaryFixtures(pool, [companyId]).catch((e) => console.warn('[sweep]', e.message));
  await q(`DELETE FROM bank_accounts WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}

let seq = 0;
async function party(company) {
  seq += 1;
  const { rows: [p] } = await pool.query(
    `INSERT INTO parties (name, party_code, party_type, company_id) VALUES ($1, $3, 'supplier', $2) RETURNING id`,
    [`${PREFIX} supplier ${stamp}-${seq}`, company.companyId, `ZZD${stamp}${seq}`]);
  return p.id;
}
async function bill(total, { status = 'approved', company = co, partyId } = {}) {
  seq += 1;
  const { rows: [r] } = await pool.query(
    `INSERT INTO bills (bill_number, party_name, bill_date, due_date, amount, subtotal, total_amount, paid_amount, balance, status, company_id, supplier_id)
     VALUES ($1, 'ZZ Supplier', CURRENT_DATE, CURRENT_DATE, $2, $2, $2, 0, $2, $3, $4, $5) RETURNING id, bill_number`,
    [`ZZDPR-${stamp}-${seq}`, total, status, company.companyId, partyId ?? await party(company)]);
  return r;
}
const pay = (who, b, amount) => call(who, 'post', '/api/finance/payments').send({
  payment_date: today, payment_method: 'cash', amount, allocations: [{ bill_id: b.id, amount }], reference_number: `ZZ-${stamp}`,
});
const lineOf = (req, sourceId) => req.lines.find(l => String(l.source_id) === String(sourceId));

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  other = await createIsolatedCompany(pool, `${PREFIX}X`);
  ({ rows: [{ d: today }] } = await pool.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d`));
  U.maker = await addUser(pool, co, { label: 'maker', roleCode: 'accounts_exec' });
  U.fm = await addUser(pool, co, { label: 'fm', roleCode: 'finance_manager' });
  U.owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
  U.outsider = await addUser(pool, other, { label: 'maker', roleCode: 'finance_manager' });
});

afterAll(async () => {
  for (const c of [co, other]) { if (c) { await sweep(c.companyId); await dropIsolatedCompany(pool, c.companyId); } }
});

describe('Daily Payment Request', () => {
  let reqId, approvedBill, pendingBill, otherLineId;

  it('creates one request per day, never for a past day', async () => {
    const past = await call(U.maker, 'post', base).send({ request_date: '2020-01-01' });
    expect(past.status).toBe(422);
    const r = await call(U.maker, 'post', base).send({ notes: 'Supplier run' });
    expect(r.status).toBe(201);
    expect(r.body.request_date).toBe(today);
    expect(r.body.status).toBe('draft');
    reqId = r.body.id;
    const dup = await call(U.fm, 'post', base).send({});
    expect(dup.status).toBe(409);
    expect(dup.body.id).toBe(reqId);
  });

  it('lists only records that are really due — an unapproved bill is not', async () => {
    approvedBill = await bill(1000);
    pendingBill = await bill(500, { status: 'pending' });
    const due = await call(U.maker, 'get', `${base}/due?type=supplier_bill`);
    expect(due.status).toBe(200);
    const ids = due.body.map(d => String(d.source_id));
    expect(ids).toContain(String(approvedBill.id));
    expect(ids).not.toContain(String(pendingBill.id));
  });

  it('a line needs a reason, a due record, and not more than is due', async () => {
    const noReason = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: approvedBill.id, amount: 1000 });
    expect(noReason.status).toBe(422);
    const notDue = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: pendingBill.id, amount: 500, reason: 'Pay it' });
    expect(notDue.status).toBe(422);
    const over = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: approvedBill.id, amount: 1500, reason: 'Pay it' });
    expect(over.status).toBe(422);
    const ok = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ lines: [
      { source_type: 'supplier_bill', source_id: approvedBill.id, amount: 1000, reason: 'Raw material, due today' },
      { source_type: 'other', payee_name: 'Landlord', reference: 'Dec rent', amount: 25000, reason: 'Office rent for December' },
    ] });
    expect(ok.status).toBe(201);
    expect(ok.body.lines).toHaveLength(2);
    expect(ok.body.lines.every(l => l.status === 'draft')).toBe(true);
    otherLineId = ok.body.lines.find(l => l.source_type === 'other').id;
    const again = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: approvedBill.id, amount: 100, reason: 'Again' });
    expect(again.status).toBe(422);   // already on an open request → no longer in the due list
  });

  it('refuses to pay a bill that is only on a draft request', async () => {
    const r = await pay(U.fm, approvedBill, 1000);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('PAYMENT_NOT_APPROVED');
    expect(r.body.error).toMatch(/not been sent/);
  });

  it('another company cannot see the request', async () => {
    const r = await call(U.outsider, 'get', `${base}/${reqId}`);
    expect(r.status).toBe(404);
  });

  it('submit sends the lines to the super admin; Finance cannot decide them', async () => {
    const s = await call(U.maker, 'post', `${base}/${reqId}/submit`);
    expect(s.status).toBe(200);
    expect(s.body.status).toBe('submitted');
    expect(s.body.lines.every(l => l.status === 'pending')).toBe(true);
    const waiting = await pay(U.fm, approvedBill, 1000);
    expect(waiting.status).toBe(409);
    expect(waiting.body.error).toMatch(/waiting for the super admin/);
    const line = lineOf(s.body, approvedBill.id);
    const fm = await call(U.fm, 'post', `${base}/${reqId}/decide`).send({ decisions: [{ line_id: line.id, decision: 'approve' }] });
    expect(fm.status).toBe(403);
  });

  it('shows in the Approval Center for the super admin only', async () => {
    const src = SOURCE_BY_TYPE.dpr;
    const rows = await src.pending(co.companyId);
    const row = rows.find(r => r.source_id === String(reqId));
    expect(row).toBeTruthy();
    expect(Number(row.amount)).toBe(26000);
    expect(src.canAct({ roles: ['super_admin'] }, row)).toBe(true);
    expect(src.canAct({ roles: ['finance_manager', 'admin'] }, row)).toBe(false);
  });

  it('super admin approves a lower amount, never a higher one; reject needs a reason', async () => {
    const cur = (await call(U.owner, 'get', `${base}/${reqId}`)).body;
    const billLine = lineOf(cur, approvedBill.id);
    const raise = await call(U.owner, 'post', `${base}/${reqId}/decide`).send({ decisions: [{ line_id: billLine.id, decision: 'approve', amount: 2000 }] });
    expect(raise.status).toBe(422);
    const noReason = await call(U.owner, 'post', `${base}/${reqId}/decide`).send({ decisions: [{ line_id: otherLineId, decision: 'reject' }] });
    expect(noReason.status).toBe(422);
    const d = await call(U.owner, 'post', `${base}/${reqId}/decide`).send({ decisions: [
      { line_id: billLine.id, decision: 'approve', amount: 600, note: 'Pay 600 now' },
      { line_id: otherLineId, decision: 'approve', note: 'OK' },
    ] });
    expect(d.status).toBe(200);
    expect(d.body.status).toBe('decided');
    expect(lineOf(d.body, approvedBill.id).approved_amount).toBe(600);
  });

  it('pays only up to the approved amount, and only once', async () => {
    const over = await pay(U.fm, approvedBill, 1000);
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('PAYMENT_OVER_APPROVED');
    const ok = await pay(U.fm, approvedBill, 600);
    expect(ok.status).toBe(201);
    const after = (await call(U.fm, 'get', `${base}/${reqId}`)).body;
    const line = lineOf(after, approvedBill.id);
    expect(line.status).toBe('paid');
    expect(line.paid_amount).toBe(600);
    const twice = await pay(U.fm, approvedBill, 100);
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('PAYMENT_NOT_APPROVED');
  });

  it('the rest of a part-paid bill can go on a new line', async () => {
    const due = await call(U.maker, 'get', `${base}/due?type=supplier_bill`);
    const d = due.body.find(x => String(x.source_id) === String(approvedBill.id));
    expect(d?.amount).toBe(400);
  });

  it('a manual voucher paying money out of the bank must name an approved GST / other line', async () => {
    const { rows: accts } = await pool.query(
      `SELECT DISTINCT ON (code) id, code FROM chart_of_accounts WHERE code IN ('1001', '5030') AND is_active AND company_id IS NULL ORDER BY code`);
    const bank = accts.find(a => a.code === '1001'), exp = accts.find(a => a.code === '5030');
    const lines = [{ account_id: exp.id, debit: 25000, credit: 0, narration: 'Rent' }, { account_id: bank.id, debit: 0, credit: 25000, narration: 'Rent' }];
    const bare = await call(U.fm, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: 'Rent', entry_type: 'payment', lines });
    expect(bare.status).toBe(422);
    expect(bare.body.code).toBe('PAYMENT_LINE_REQUIRED');
    const tooMuch = await call(U.fm, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: 'Rent', entry_type: 'payment', payment_request_line_id: otherLineId,
      lines: [{ ...lines[0], debit: 30000 }, { ...lines[1], credit: 30000 }] });
    expect(tooMuch.status).toBe(409);
    const ok = await call(U.fm, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: 'Rent', entry_type: 'payment', payment_request_line_id: otherLineId, department: 'General', lines });
    expect(ok.status).toBe(201);
    expect(ok.body.payment_request_line_id).toBe(otherLineId);
    const post = await call(U.owner, 'post', `/api/accounting/journal-entries/${ok.body.id}/post`);
    expect(post.status).toBe(200);
    const { rows: [l] } = await pool.query(`SELECT status, paid_amount FROM daily_payment_request_lines WHERE id = $1`, [otherLineId]);
    expect(l.status).toBe('paid');
    expect(Number(l.paid_amount)).toBe(25000);
    // The approval is used: a second voucher naming it is refused at once.
    const second = await call(U.fm, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: 'Rent again', entry_type: 'payment', payment_request_line_id: otherLineId, lines });
    expect(second.status).toBe(409);
    // Reversing the voucher puts the money back — and the approval with it.
    const rev = await call(U.owner, 'post', `/api/accounting/journal-entries/${ok.body.id}/reverse`);
    expect(rev.status).toBe(201);
    const { rows: [back] } = await pool.query(`SELECT status, paid_amount FROM daily_payment_request_lines WHERE id = $1`, [otherLineId]);
    expect(back.status).toBe('approved');
    expect(Number(back.paid_amount)).toBe(0);
    const again = await call(U.fm, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: 'Rent, correct voucher', entry_type: 'payment', payment_request_line_id: otherLineId, department: 'General', lines });
    expect(again.status).toBe(201);
  });

  it('super admin can revoke an approval that has not been used', async () => {
    const b = await bill(300);
    const add = await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: b.id, amount: 300, reason: 'Small spares' });
    expect(add.status).toBe(201);
    await call(U.maker, 'post', `${base}/${reqId}/submit`).expect(200);
    const line = lineOf((await call(U.owner, 'get', `${base}/${reqId}`)).body, b.id);
    await call(U.owner, 'post', `${base}/${reqId}/approve`).send({ comment: 'ok' }).expect(200);
    const noWhy = await call(U.owner, 'post', `${base}/${reqId}/lines/${line.id}/revoke`).send({});
    expect(noWhy.status).toBe(422);
    const rv = await call(U.owner, 'post', `${base}/${reqId}/lines/${line.id}/revoke`).send({ reason: 'Supplier on hold' });
    expect(rv.status).toBe(200);
    expect(lineOf(rv.body, b.id).status).toBe('cancelled');
    const r = await pay(U.fm, b, 300);
    expect(r.status).toBe(409);
  });

  it('a payment batch takes only bills approved on the request, and never a bill awaiting approval', async () => {
    const vendorId = (await verifiedVendorFixture(pool, co.companyId)).vendorId;
    const { rows: [{ party_id: vParty }] } = await pool.query(`SELECT party_id FROM vendors WHERE id = $1`, [vendorId]);
    const { rows: [bank] } = await pool.query(
      `INSERT INTO bank_accounts (account_name, account_number, bank_name, ifsc_code, company_id, current_balance, is_active)
       VALUES ('ZZDPR bank', $1, 'ZZ Bank', 'HDFC0001234', $2, 100000, true) RETURNING id`, [`ZZDPR${stamp}`, co.companyId]);
    const ok = await bill(800, { partyId: vParty });
    const waiting = await bill(900, { status: 'pending', partyId: vParty });
    const batch = (billId, amount) => call(U.maker, 'post', '/api/fin-ext/payment-batches').send({
      batch_date: today, bank_account_id: bank.id, items: [{ supplier_id: vendorId, bill_id: billId, amount, method: 'neft' }] });
    const notOnRequest = await batch(ok.id, 800);
    expect(notOnRequest.status).toBe(422);
    expect(notOnRequest.body.error).toMatch(/daily payment request/);
    const pendingBill = await batch(waiting.id, 900);
    expect(pendingBill.status).toBe(422);
    expect(pendingBill.body.error).toMatch(/not an open bill/);
    const noBill = await call(U.maker, 'post', '/api/fin-ext/payment-batches').send({
      batch_date: today, bank_account_id: bank.id, items: [{ supplier_id: vendorId, amount: 100, method: 'neft' }] });
    expect(noBill.status).toBe(422);
    // Approved on the request → the batch saves.
    await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'supplier_bill', source_id: ok.id, amount: 800, reason: 'Batch run' }).expect(201);
    await call(U.maker, 'post', `${base}/${reqId}/submit`).expect(200);
    await call(U.owner, 'post', `${base}/${reqId}/approve`).send({}).expect(200);
    const saved = await batch(ok.id, 800);
    expect(saved.status).toBe(201);
  });

  it('GST is paid from its own screen, only with an approved line; cancelling gives the approval back', async () => {
    // Last month: sales tax 900 + 900, purchase credit 300 + 300 → cash 600 + 600.
    const { rows: [{ d: lastMonthDay, p: period }] } = await pool.query(
      `SELECT to_char(date_trunc('month', CURRENT_DATE) - interval '1 month' + interval '9 days', 'YYYY-MM-DD') AS d,
              to_char(date_trunc('month', CURRENT_DATE) - interval '1 month', 'MMYYYY') AS p`);
    await pool.query(
      `INSERT INTO invoices (invoice_number, invoice_date, total_amount, cgst, sgst, igst, status, company_id)
       VALUES ($1, $2, 11800, 900, 900, 0, 'sent', $3)`, [`ZZDPR-INV-${stamp}`, lastMonthDay, co.companyId]);
    await pool.query(
      `INSERT INTO bills (bill_number, party_name, bill_date, amount, subtotal, total_amount, paid_amount, balance, status, company_id, cgst, sgst, igst)
       VALUES ($1, 'ZZ GST supplier', $2, 3600, 3000, 3600, 3600, 0, 'paid', $3, 300, 300, 0)`, [`ZZDPR-GB-${stamp}`, lastMonthDay, co.companyId]);
    const { rows: [bank] } = await pool.query(
      `INSERT INTO bank_accounts (account_name, account_number, bank_name, ifsc_code, company_id, current_balance, is_active)
       VALUES ('ZZDPR gst bank', $1, 'ZZ Bank', 'HDFC0001234', $2, 100000, true) RETURNING id`, [`ZZDPRG${stamp}`, co.companyId]);

    const list = await call(U.fm, 'get', '/api/gst/payments?months=2');
    expect(list.status).toBe(200);
    const month = list.body.find(r => r.period === period);
    expect(month).toMatchObject({ liability_total: 1800, credit_total: 600, cash_total: 1200 });

    const payBody = { period, cpin: '26113300012345', cin: 'HDFC2611330001', paid_on: today, bank_account_id: bank.id };
    const early = await call(U.fm, 'post', '/api/gst/payments').send(payBody);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('PAYMENT_NOT_APPROVED');

    const due = await call(U.maker, 'get', `${base}/due?type=gst`);
    expect(due.body.find(d => d.source_id === period)?.amount).toBe(1200);
    await call(U.maker, 'post', `${base}/${reqId}/lines`).send({ source_type: 'gst', source_id: period, amount: 1200, reason: 'GSTR-3B due on the 20th' }).expect(201);
    await call(U.maker, 'post', `${base}/${reqId}/submit`).expect(200);
    await call(U.owner, 'post', `${base}/${reqId}/approve`).send({}).expect(200);

    const badCpin = await call(U.fm, 'post', '/api/gst/payments').send({ ...payBody, cpin: '123' });
    expect(badCpin.status).toBe(422);
    const paid = await call(U.fm, 'post', '/api/gst/payments').send(payBody);
    expect(paid.status).toBe(201);
    expect(Number(paid.body.cash_total)).toBe(1200);
    const { rows: jl } = await pool.query(
      `SELECT jl.account_code, jl.debit::float AS dr, jl.credit::float AS cr FROM journal_lines jl WHERE jl.entry_id = $1 ORDER BY jl.account_code`, [paid.body.journal_entry_id]);
    const by = Object.fromEntries(jl.map(l => [l.account_code, l]));
    expect(by['2010'].dr).toBe(900);
    expect(by['2011'].dr).toBe(900);
    expect(by['1020'].cr).toBe(300);
    expect(by['1021'].cr).toBe(300);
    expect(jl.reduce((s, l) => s + l.dr - l.cr, 0)).toBe(0);
    const { rows: [used] } = await pool.query(
      `SELECT status FROM daily_payment_request_lines WHERE company_id = $1 AND source_type = 'gst' AND source_id = $2 ORDER BY id DESC LIMIT 1`, [co.companyId, period]);
    expect(used.status).toBe('paid');
    expect((await call(U.fm, 'post', '/api/gst/payments').send(payBody)).status).toBe(409);

    const noWhy = await call(U.fm, 'post', `/api/gst/payments/${paid.body.id}/cancel`).send({});
    expect(noWhy.status).toBe(422);
    const cancel = await call(U.fm, 'post', `/api/gst/payments/${paid.body.id}/cancel`).send({ reason: 'Wrong CIN' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.cancelled_at).toBeTruthy();
    const { rows: [backAgain] } = await pool.query(
      `SELECT status, paid_amount FROM daily_payment_request_lines WHERE company_id = $1 AND source_type = 'gst' AND source_id = $2 ORDER BY id DESC LIMIT 1`, [co.companyId, period]);
    expect(backAgain.status).toBe('approved');
    expect(Number(backAgain.paid_amount)).toBe(0);
    // The correct payment can now be recorded with the same approval.
    expect((await call(U.fm, 'post', '/api/gst/payments').send({ ...payBody, cin: 'HDFC2611330009' })).status).toBe(201);
  });

  it('a payment with no company is refused — the gate is never skipped', async () => {
    const client = await pool.connect();
    try {
      await expect(dprService.consumeApproval(client, { companyId: null, type: 'supplier_bill', sourceId: '1', amount: 100 }))
        .rejects.toMatchObject({ status: 409, code: 'PAYMENT_COMPANY_REQUIRED' });
      await expect(dprService.assertApproved(client, { companyId: null, type: 'supplier_bill', sourceId: '1', amount: 100 }))
        .rejects.toMatchObject({ code: 'PAYMENT_COMPANY_REQUIRED' });
      await expect(dprService.consumeLineById(client, { companyId: null, lineId: 1, amount: 100 }))
        .rejects.toMatchObject({ code: 'PAYMENT_COMPANY_REQUIRED' });
      // nothing leaves the bank → nothing to approve, company or not
      expect(await dprService.consumeApproval(client, { companyId: null, type: 'expense_claim', sourceId: '1', amount: 0 })).toBeNull();
      // no company → nothing counts as approved, and the rule cannot be off
      expect(await dprService.approvedRemaining(client, null, 'supplier_bill', ['1'])).toEqual(new Map());
      expect(await dprService.getSettings(null, client)).toEqual({ required: true });
    } finally { client.release(); }
  });

  it('the switch is the super admin\'s; with it off, payments are not gated', async () => {
    const fm = await call(U.fm, 'put', `${base}/settings`).send({ required: false });
    expect(fm.status).toBe(403);
    const off = await call(U.owner, 'put', `${base}/settings`).send({ required: false });
    expect(off.status).toBe(200);
    expect(off.body.required).toBe(false);
    const b = await bill(200);
    const r = await pay(U.fm, b, 200);
    expect(r.status).toBe(201);
    await call(U.owner, 'put', `${base}/settings`).send({ required: true }).expect(200);
    const b2 = await bill(200);
    expect((await pay(U.fm, b2, 200)).status).toBe(409);
  });
});
