/**
 * Finance → Payables (02 Dec 26).
 *
 *   · a bill's totals, GST split and TDS are computed by the server from its
 *     lines; Save Draft keeps a draft; the supplier's invoice number is kept
 *     and cannot be booked twice in a company;
 *   · approval: pending only, maker ≠ checker, posts expense / input GST /
 *     TDS payable / AP net in one step; a second approval is refused;
 *   · reject needs and stores a reason; only a pre-ledger bill can be edited
 *     or deleted;
 *   · payments: approved bills only, never above the balance, need a bank
 *     account, post Dr AP / Cr bank with a bank book line; a supplier payment
 *     with no allocations is applied oldest-due first;
 *   · another company's bill cannot be read, approved or paid;
 *   · a debit note's total is computed; issuing posts and reduces the bill;
 *     cancelling an issued note reverses both;
 *   · AP ageing holds approved bills only, nets unapplied debit-note credit,
 *     and reports the ledger's AP beside it.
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

const { default: pool }           = await import('../config/db.js');
const { verifyToken }             = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }     = await import('../shared/scope.js');
const { buildApp }                = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser, paymentApprovalOff } = await import('./helpers/isolatedCompany.js');
const { default: financeRoutes }  = await import('../modules/finance/routes/finance.routes.js');
const { default: extendedRoutes } = await import('../modules/finance/routes/extended.routes.js');
const { default: debitNotesRoutes } = await import('../modules/finance/debitNotes.routes.js');
const { default: assetsRoutes }   = await import('../modules/finance/assets.routes.js');

const app = buildApp(
  ['/api/finance/debit-notes', verifyToken, requireCompanyScope, debitNotesRoutes],
  ['/api/fixed-assets', verifyToken, requireCompanyScope, assetsRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, extendedRoutes],
);

const PREFIX = 'ZZPAY';
const stamp = Date.now().toString().slice(-8);
let co, other, today;
const U = {}, A = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]);
  await q(`DELETE FROM bank_transactions WHERE bank_account_id IN (SELECT id FROM bank_accounts WHERE company_id = $1)`);
  await q(`DELETE FROM payment_allocations WHERE payment_id IN (SELECT id FROM payments WHERE company_id = $1)`);
  await q(`UPDATE payments SET journal_entry_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM payments WHERE company_id = $1`);
  await q(`DELETE FROM tds_transactions WHERE company_id = $1`);
  await q(`DELETE FROM tds_deductees WHERE company_id = $1`);
  await q(`UPDATE fixed_assets SET bill_id = NULL, supplier_id = NULL WHERE company_id = $1`);
  await q(`UPDATE bills SET journal_entry_id = NULL WHERE company_id = $1`);
  await q(`UPDATE debit_notes SET journal_entry_id = NULL, reversal_journal_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM debit_notes WHERE company_id = $1`);
  await q(`DELETE FROM bill_items WHERE bill_id IN (SELECT id FROM bills WHERE company_id = $1)`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM bank_accounts WHERE company_id = $1`);
  await q(`DELETE FROM fixed_assets WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}

let seq = 0;
async function supplier(companyId) {
  seq += 1;
  const letters = `${stamp}${seq}`.replace(/\d/g, n => 'ABCDEFGHIJ'[n]);
  return (await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active) VALUES ($1, 'Supplier', $2, $3, true) RETURNING id`,
    [`ZZPAY-${letters}`, `${PREFIX} supplier ${seq}`, companyId])).id;
}
const linesOf = (refType, refId) => pool.query(
  `SELECT c.code, jl.debit::float AS dr, jl.credit::float AS cr
     FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN chart_of_accounts c ON c.id = jl.account_id
    WHERE je.company_id = $1 AND je.reference_type = $2 AND je.reference_id = $3 AND je.status = 'posted'
    ORDER BY c.code, jl.debit DESC`, [co.companyId, refType, String(refId)]).then(r => r.rows);

const billBody = (over = {}) => ({
  supplier_id: A.sup, bill_date: today, due_date: today, gst_type: 'intra',
  items: [{ description: 'Widgets', quantity: 10, unit_price: 100, gst_rate: 18 }], ...over,
});
async function approvedBill(over = {}) {
  const c = await call(U.maker, 'post', '/api/finance/bills').send(billBody(over));
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await call(U.checker, 'post', `/api/finance/bills/${c.body.id}/approve`).send({});
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return a.body;
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  for (const id of await leftoverCompanies(pool, 'ZZPAX')) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);   // Daily Payment Request gate is tested in its own suite
  other = await createIsolatedCompany(pool, 'ZZPAX');
  await paymentApprovalOff(pool, other.companyId);   // Daily Payment Request gate is tested in its own suite
  ({ rows: [{ d: today }] } = await pool.query(`SELECT CURRENT_DATE::text AS d`));
  U.maker = await addUser(pool, co, { label: 'maker', roleCode: 'finance_manager' });
  U.checker = await addUser(pool, co, { label: 'checker', roleCode: 'finance_manager' });
  U.outsider = await addUser(pool, other, { label: 'out', roleCode: 'finance_manager' });
  // The operating-expense account the service picks: 5100, else 5023 (charts differ).
  A.exp = (await one(`SELECT code FROM chart_of_accounts WHERE code IN ('5100','5023') AND is_active AND (company_id = $1 OR company_id IS NULL)
                       ORDER BY array_position(ARRAY['5100','5023'], code::text) LIMIT 1`, [co.companyId])).code;
  A.sup = await supplier(co.companyId);
  A.sup2 = await supplier(co.companyId);
  A.bank = (await one(`INSERT INTO bank_accounts (account_name, bank_name, account_number, company_id, is_active, current_balance)
                       VALUES ($1, 'ZZ Bank', $2, $3, true, 1000000) RETURNING id`, [`${PREFIX} bank`, `7${stamp}`, co.companyId])).id;
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
  if (other) { await sweep(other.companyId); await dropIsolatedCompany(pool, other.companyId); }
});

describe('Recording a bill', () => {
  it('computes totals, GST split and TDS on the server and keeps a draft a draft', async () => {
    const r = await call(U.maker, 'post', '/api/finance/bills').send(billBody({
      status: 'draft', bill_number: `INV-${stamp}-1`, tds_applicable: true, tds_section: '194C', tds_rate: 2,
      items: [{ description: 'Service', quantity: 2, unit_price: 5000, gst_rate: 18 }],
      total_amount: 1, subtotal: 1, net_payable: 1,
    }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.status).toBe('draft');
    expect(Number(r.body.subtotal)).toBe(10000);
    expect(Number(r.body.cgst)).toBe(900);
    expect(Number(r.body.sgst)).toBe(900);
    expect(Number(r.body.total_amount)).toBe(11800);
    expect(Number(r.body.tds_amount)).toBe(200);
    expect(Number(r.body.balance)).toBe(11600);
    expect(r.body.bill_number).toBe(`INV-${stamp}-1`);
    expect(Number(r.body.items[0].tax_rate)).toBe(18);
    A.draft = r.body;
  });

  it('refuses the same supplier invoice number twice in a company', async () => {
    const r = await call(U.maker, 'post', '/api/finance/bills').send(billBody({ bill_number: `inv-${stamp}-1` }));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DUPLICATE_BILL');
  });

  it("refuses another company's supplier", async () => {
    const r = await call(U.outsider, 'post', '/api/finance/bills').send(billBody());
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('SUPPLIER_INVALID');
  });

  it('edits a draft (lines replaced) and submits it', async () => {
    const r = await call(U.maker, 'put', `/api/finance/bills/${A.draft.id}`).send(billBody({ status: 'draft', bill_number: A.draft.bill_number, gst_type: 'inter' }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Number(r.body.igst)).toBe(180);
    expect(r.body.items).toHaveLength(1);
    const s = await call(U.maker, 'post', `/api/finance/bills/${A.draft.id}/submit`);
    expect(s.body.status).toBe('pending');
  });
});

describe('Approval', () => {
  it('blocks the maker, then the checker approves and the bill posts in the same step', async () => {
    const self = await call(U.maker, 'post', `/api/finance/bills/${A.draft.id}/approve`).send({});
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_APPROVAL_BLOCKED');
    const a = await call(U.checker, 'post', `/api/finance/bills/${A.draft.id}/approve`).send({});
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.journal_entry_id).toBeTruthy();
    expect(await linesOf('bill', A.draft.id)).toEqual([
      { code: '1022', dr: 180, cr: 0 },
      { code: '2001', dr: 0, cr: 1180 },
      { code: A.exp, dr: 1000, cr: 0 },
    ]);
  });

  it('refuses a second approval, an edit and a delete of a posted bill', async () => {
    expect((await call(U.checker, 'post', `/api/finance/bills/${A.draft.id}/approve`).send({})).status).toBe(409);
    expect((await call(U.maker, 'put', `/api/finance/bills/${A.draft.id}`).send(billBody())).status).toBe(409);
    expect((await call(U.maker, 'delete', `/api/finance/bills/${A.draft.id}`)).status).toBe(409);
  });

  it('reject needs a reason and keeps it; a rejected bill can be deleted', async () => {
    const c = await call(U.maker, 'post', '/api/finance/bills').send(billBody());
    expect((await call(U.checker, 'post', `/api/finance/bills/${c.body.id}/reject`).send({})).status).toBe(400);
    const r = await call(U.checker, 'post', `/api/finance/bills/${c.body.id}/reject`).send({ reason: 'No GSTIN' });
    expect(r.body.status).toBe('rejected');
    expect(r.body.rejection_reason).toBe('No GSTIN');
    expect((await call(U.maker, 'delete', `/api/finance/bills/${c.body.id}`)).status).toBe(200);
  });

  it("cannot read or approve another company's bill", async () => {
    expect((await call(U.outsider, 'get', `/api/finance/bills/${A.draft.id}`)).status).toBe(404);
    const c = await call(U.maker, 'post', '/api/finance/bills').send(billBody());
    expect((await call(U.outsider, 'post', `/api/finance/bills/${c.body.id}/approve`).send({})).status).toBe(404);
  });
});

describe('Paying bills', () => {
  it('refuses an unapproved bill, more than the balance, and no bank account', async () => {
    const pend = await call(U.maker, 'post', '/api/finance/bills').send(billBody());
    let r = await call(U.maker, 'post', '/api/finance/payments').send({ payment_date: today, amount: 10, payment_method: 'NEFT', bank_account_id: A.bank, allocations: [{ bill_id: pend.body.id, amount: 10 }] });
    expect(r.body.code).toBe('NOT_APPROVED');
    r = await call(U.maker, 'post', '/api/finance/payments').send({ payment_date: today, amount: 5000, payment_method: 'NEFT', bank_account_id: A.bank, allocations: [{ bill_id: A.draft.id, amount: 5000 }] });
    expect(r.body.code).toBe('OVER_BALANCE');
    r = await call(U.maker, 'post', '/api/finance/payments').send({ payment_date: today, amount: 10, payment_method: 'NEFT', allocations: [{ bill_id: A.draft.id, amount: 10 }] });
    expect(r.body.code).toBe('BANK_REQUIRED');
  });

  it('posts Dr AP / Cr bank, writes the bank line, and settles the bill', async () => {
    const r = await call(U.maker, 'post', '/api/finance/payments').send({ payment_date: today, amount: 1180, payment_method: 'NEFT', bank_account_id: A.bank, reference_number: 'UTR1', allocations: [{ bill_id: A.draft.id, amount: 1180 }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await linesOf('payment', r.body.id)).toEqual([{ code: '1001', dr: 0, cr: 1180 }, { code: '2001', dr: 1180, cr: 0 }]);
    expect((await one(`SELECT transaction_type, amount::float AS a FROM bank_transactions WHERE bank_account_id = $1 AND reference_number = 'UTR1'`, [A.bank]))).toEqual({ transaction_type: 'Debit', a: 1180 });
    const b = await one(`SELECT status, balance::float AS bal FROM bills WHERE id = $1`, [A.draft.id]);
    expect(b).toEqual({ status: 'paid', bal: 0 });
  });

  it('a TDS bill is paid in full at its net amount', async () => {
    const b = await approvedBill({ tds_applicable: true, tds_section: '194J', tds_rate: 10 });   // 1000 + 180 GST − 100 TDS
    expect(Number(b.balance)).toBe(1080);
    const r = await call(U.maker, 'post', '/api/finance/payments').send({ payment_date: today, amount: 1080, payment_method: 'Cash', allocations: [{ bill_id: b.id, amount: 1080 }] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await one(`SELECT status FROM bills WHERE id = $1`, [b.id])).status).toBe('paid');
    expect((await one(`SELECT tds_amount::float AS t FROM tds_transactions WHERE bill_id = $1`, [b.id])).t).toBe(100);
  });

  it('a supplier payment without allocations is applied to the oldest-due bills first', async () => {
    const older = await approvedBill({ supplier_id: A.sup2, due_date: today, bill_date: today });
    const newer = await approvedBill({ supplier_id: A.sup2, due_date: '2099-01-01' });
    const r = await call(U.maker, 'post', '/api/finance/payments').send({ supplier_id: A.sup2, payment_date: today, amount: 1500, payment_method: 'NEFT', bank_account_id: A.bank });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.allocations.map(a => [a.bill_id, a.amount])).toEqual([[older.id, 1180], [newer.id, 320]]);
    expect((await one(`SELECT balance::float AS b FROM bills WHERE id = $1`, [newer.id])).b).toBe(860);
    const over = await call(U.maker, 'post', '/api/finance/payments').send({ supplier_id: A.sup2, payment_date: today, amount: 900, payment_method: 'NEFT', bank_account_id: A.bank });
    expect(over.body.code).toBe('OVER_BALANCE');
    A.newer = newer;
  });

  it("cannot pay another company's bill", async () => {
    const r = await call(U.outsider, 'post', '/api/finance/payments').send({ payment_date: today, amount: 10, payment_method: 'Cash', allocations: [{ bill_id: A.newer.id, amount: 10 }] });
    expect(r.status).toBe(422);
  });
});

describe('Debit notes', () => {
  it('computes the total, posts on issue and takes it off the bill', async () => {
    const c = await call(U.maker, 'post', '/api/finance/debit-notes').send({
      party_id: A.sup2, original_bill_id: A.newer.id, debit_note_date: today, reason: 'short_supply',
      taxable_value: 100, cgst: 9, sgst: 9, total_amount: 99999,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(Number(c.body.data.total_amount)).toBe(118);
    const i = await call(U.checker, 'post', `/api/finance/debit-notes/${c.body.data.id}/issue`);
    expect(i.status, JSON.stringify(i.body)).toBe(200);
    expect(Number(i.body.data.bill_adjusted)).toBe(118);
    expect(await linesOf('debit_note', c.body.data.id)).toEqual([
      { code: '1020', dr: 0, cr: 9 }, { code: '1021', dr: 0, cr: 9 }, { code: '2001', dr: 118, cr: 0 }, { code: A.exp, dr: 0, cr: 100 },
    ]);
    expect((await one(`SELECT balance::float AS b FROM bills WHERE id = $1`, [A.newer.id])).b).toBe(742);
    A.dn = c.body.data.id;
  });

  it('cancelling an issued note needs a reason, reverses the journal and restores the bill', async () => {
    expect((await call(U.maker, 'post', `/api/finance/debit-notes/${A.dn}/cancel`).send({})).status).toBe(400);
    const r = await call(U.maker, 'post', `/api/finance/debit-notes/${A.dn}/cancel`).send({ reason: 'Supplier disputed' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await linesOf('debit_note_cancel', A.dn)).toEqual([
      { code: '1020', dr: 9, cr: 0 }, { code: '1021', dr: 9, cr: 0 }, { code: '2001', dr: 0, cr: 118 }, { code: A.exp, dr: 100, cr: 0 },
    ]);
    expect((await one(`SELECT balance::float AS b FROM bills WHERE id = $1`, [A.newer.id])).b).toBe(860);
  });

  it("a note with no bill is a credit against the supplier; another company's note is invisible", async () => {
    const c = await call(U.maker, 'post', '/api/finance/debit-notes').send({ party_id: A.sup2, debit_note_date: today, reason: 'other', taxable_value: 60 });
    expect((await call(U.outsider, 'post', `/api/finance/debit-notes/${c.body.data.id}/issue`)).status).toBe(404);
    expect((await call(U.checker, 'post', `/api/finance/debit-notes/${c.body.data.id}/issue`)).status).toBe(200);
  });
});

describe('AP ageing', () => {
  it('holds approved bills only, nets debit-note credit, and agrees with the ledger', async () => {
    const r = await call(U.maker, 'get', '/api/finance/supplier-outstanding');
    expect(r.status).toBe(200);
    const s2 = r.body.rows.find(x => x.supplier_id === A.sup2);
    expect(Number(s2.unapplied_credit)).toBe(60);
    expect(Number(s2.balance)).toBe(800);                  // 860 open − 60 credit
    const s1 = r.body.rows.find(x => x.supplier_id === A.sup);
    expect(s1).toBeUndefined();                            // only pending / paid bills left for supplier 1
    expect(Math.abs(r.body.ledger.difference)).toBeLessThan(0.01);
    expect(r.body.ledger.ap_balance).toBe(800);
  });
});

// Owner decision 02 Dec 26: an asset bought on credit raises a supplier bill.
describe('Fixed asset bought on credit', () => {
  const assetBody = (over = {}) => ({
    asset_code: `${PREFIX}-FA${++seq}`, name: 'ZZ laptop', category: 'IT Equipment', department: 'Finance',
    purchase_date: today, purchase_cost: 50000, useful_life_years: 3, entry_mode: 'payable',
    supplier_id: A.sup, invoice_number: `ZZFA/${stamp}/${seq}`, ...over,
  });

  it('needs a supplier and an invoice number, and refuses an invoice number already billed', async () => {
    expect((await call(U.maker, 'post', '/api/fixed-assets').send(assetBody({ supplier_id: '' }))).status).toBe(422);
    expect((await call(U.maker, 'post', '/api/fixed-assets').send(assetBody({ invoice_number: '' }))).status).toBe(422);
    const b = await one(`SELECT bill_number FROM bills WHERE company_id = $1 AND deleted_at IS NULL LIMIT 1`, [co.companyId]);
    expect((await call(U.maker, 'post', '/api/fixed-assets').send(assetBody({ invoice_number: b.bill_number }))).status).toBe(409);
    const other2 = await supplier(other.companyId);
    expect((await call(U.maker, 'post', '/api/fixed-assets').send(assetBody({ supplier_id: other2 }))).status).toBe(422);
  });

  it('raises one approved bill whose journal is the purchase voucher, payable from Payables', async () => {
    const r = await call(U.maker, 'post', '/api/fixed-assets').send(assetBody());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.bill?.id).toBeTruthy();
    const bill = await one(`SELECT * FROM bills WHERE id = $1`, [r.body.bill.id]);
    expect(bill.status).toBe('approved');
    expect(Number(bill.total_amount)).toBe(50000);
    expect(Number(bill.balance)).toBe(50000);
    expect(bill.supplier_id).toBe(A.sup);
    expect(bill.journal_entry_id).toBe(r.body.voucher.id);
    // still exactly one posting: Dr asset / Cr AP
    const { rows: [{ n }] } = await pool.query(`SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1 AND reference_id = $2 AND deleted_at IS NULL`,
      [co.companyId, String(r.body.id)]);
    expect(n).toBe(1);
    const fa = await one(`SELECT supplier_id, bill_id FROM fixed_assets WHERE id = $1`, [r.body.id]);
    expect([fa.supplier_id, fa.bill_id]).toEqual([A.sup, bill.id]);

    // AP ageing still agrees with the ledger
    const ag = await call(U.maker, 'get', '/api/finance/supplier-outstanding');
    expect(Math.abs(ag.body.ledger.difference)).toBeLessThan(0.01);

    // a cost correction before payment follows onto the bill
    const e = await call(U.maker, 'put', `/api/fixed-assets/${r.body.id}`).send({ purchase_cost: 52000 });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    const b2 = await one(`SELECT total_amount, balance FROM bills WHERE id = $1`, [bill.id]);
    expect([Number(b2.total_amount), Number(b2.balance)]).toEqual([52000, 52000]);
    const ag2 = await call(U.maker, 'get', '/api/finance/supplier-outstanding');
    expect(Math.abs(ag2.body.ledger.difference)).toBeLessThan(0.01);
    expect(ag2.body.ledger.not_on_bills).toEqual([]);

    // pay part of it; then cost / supplier / invoice are fixed
    const p = await call(U.maker, 'post', '/api/finance/payments').send({
      supplier_id: A.sup, amount: 10000, payment_date: today, payment_method: 'Bank Transfer', bank_account_id: A.bank,
      allocations: [{ bill_id: bill.id, amount: 10000 }],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect((await call(U.maker, 'put', `/api/fixed-assets/${r.body.id}`).send({ purchase_cost: 53000 })).status).toBe(409);
    expect((await call(U.maker, 'put', `/api/fixed-assets/${r.body.id}`).send({ supplier_id: A.sup2 })).status).toBe(409);
    expect((await call(U.maker, 'put', `/api/fixed-assets/${r.body.id}`).send({ location: 'Store' })).status).toBe(200);
  });

  it('paid from bank raises no bill', async () => {
    const r = await call(U.maker, 'post', '/api/fixed-assets').send(assetBody({ entry_mode: 'bank', supplier_id: undefined }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.bill).toBeNull();
  });
});
