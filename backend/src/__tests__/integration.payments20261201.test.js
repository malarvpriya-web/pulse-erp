/**
 * Finance → Payments audit (01 Dec 26).
 *
 *   · Batches: payees are vendors; a line may only pay an open bill of its own
 *     vendor, never more than is left on it, and never the part another open
 *     batch already holds; drafts / rejected batches can be edited and deleted,
 *     nothing later; payment_count is not doubled; a rejection needs a reason.
 *   · Bank reconciliation: auto-match pairs a statement credit with a book
 *     Credit (money in), never with a Debit.
 *   · PDC: a pending cheque can be edited; anything else cannot; bad input is refused.
 *   · Payment Collection: every route needs a finance grant; mark-paid is retired.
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

const { default: pool }          = await import('../config/db.js');
const { verifyToken }            = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }    = await import('../shared/scope.js');
const { buildApp }               = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser, paymentApprovalOff } = await import('./helpers/isolatedCompany.js');
const { default: financeRoutes } = await import('../modules/finance/routes/extended.routes.js');
const { default: paymentGWRoutes } = await import('../modules/integrations/payment.routes.js');
const { verifiedVendorFixture, dropBeneficiaryFixtures } = await import('./helpers/paymentGlFixture.js');

const app = buildApp(
  ['/api/finance', verifyToken, financeRoutes],
  ['/api/payments', verifyToken, requireCompanyScope, paymentGWRoutes],
);

const PREFIX = 'ZZPAY';
const stamp = Date.now().toString().slice(-8);
let co, other, today;
const U = {}, A = {}, B = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const base = '/api/finance/payment-batches';

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]);
  await q(`DELETE FROM payment_batch_items WHERE batch_id IN (SELECT id FROM payment_batches WHERE company_id = $1)`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await dropBeneficiaryFixtures(pool, [companyId]);
  await q(`DELETE FROM payment_batches WHERE company_id = $1`);
  await q(`DELETE FROM bank_statement_lines WHERE bank_account_id IN (SELECT id FROM bank_accounts WHERE company_id = $1)`);
  await q(`DELETE FROM bank_transactions WHERE bank_account_id IN (SELECT id FROM bank_accounts WHERE company_id = $1)`);
  await q(`DELETE FROM pdc_register WHERE company_id = $1`);
  await q(`DELETE FROM bank_accounts WHERE company_id = $1`);
}

let seq = 0;
async function bankAccount(company, { active = true } = {}) {
  seq += 1;
  const { rows: [r] } = await pool.query(
    `INSERT INTO bank_accounts (account_name, account_number, bank_name, ifsc_code, company_id, current_balance, is_active)
     VALUES ($1, $2, 'ZZ Bank', 'HDFC0001234', $3, 100000, $4) RETURNING id`,
    [`${PREFIX} bank ${seq}`, `ZZPAY${stamp}${seq}`, company.companyId, active]);
  return r.id;
}
async function bill(total, vendorId, company = co) {
  seq += 1;
  // An approved bill: a pending one is awaiting approval and cannot be batched (2 Dec 26).
  const { rows: [r] } = await pool.query(
    `INSERT INTO bills (bill_number, party_name, bill_date, amount, subtotal, total_amount, paid_amount, balance, status, company_id, supplier_id)
     VALUES ($1, 'ZZ Supplier', CURRENT_DATE, $2, $2, $2, 0, $2, 'approved', $3, (SELECT party_id FROM vendors WHERE id = $4)) RETURNING id`,
    [`ZZPAY-${stamp}-${seq}`, total, company.companyId, vendorId]);
  return r.id;
}
const create = (lines, { who = U.maker, bankId = A.bank, extra = {} } = {}) =>
  call(who, 'post', base).send({ batch_date: today, bank_account_id: bankId, items: lines, ...extra });

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);   // Daily Payment Request gate is tested in its own suite
  other = await createIsolatedCompany(pool, `${PREFIX}X`);
  await paymentApprovalOff(pool, other.companyId);   // Daily Payment Request gate is tested in its own suite
  ({ rows: [{ d: today }] } = await pool.query(`SELECT CURRENT_DATE::text AS d`));
  U.maker = await addUser(pool, co, { label: 'maker', roleCode: 'accounts_exec' });
  U.checker = await addUser(pool, co, { label: 'checker', roleCode: 'finance_manager' });
  U.emp = await addUser(pool, co, { label: 'emp', roleCode: 'employee' });
  A.vendor = (await verifiedVendorFixture(pool, co.companyId)).vendorId;
  A.vendor2 = (await verifiedVendorFixture(pool, co.companyId)).vendorId;
  B.vendor = (await verifiedVendorFixture(pool, other.companyId)).vendorId;
  A.bank = await bankAccount(co);
  A.inactive = await bankAccount(co, { active: false });
  B.bank = await bankAccount(other);
}, 60000);

afterAll(async () => {
  for (const c of [co, other]) if (c) { await sweep(c.companyId); await dropIsolatedCompany(pool, c.companyId); }
});

describe('Payees and bills for a batch line', () => {
  it('lists this company\'s vendors (integer ids) with a verified-bank flag and outstanding', async () => {
    await bill(4000, A.vendor);
    const r = await call(U.maker, 'get', `${base}/payees`);
    expect(r.status).toBe(200);
    const mine = r.body.find(p => p.id === A.vendor);
    expect(mine).toMatchObject({ bank_verified: true, outstanding: 4000 });
    expect(r.body.some(p => p.id === B.vendor)).toBe(false);
  });

  it('a vendor\'s open bills show what is still free to batch', async () => {
    const r = await call(U.maker, 'get', `${base}/payees/${A.vendor}/bills`);
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ balance: 4000, in_other_batches: 0, available: 4000 });
  });
});

describe('Saving a batch is validated', () => {
  it('refuses a parties uuid, another company\'s vendor, another company\'s or an inactive bank account', async () => {
    const uuid = (await create([{ supplier_id: '0fa92b82-b5bf-4902-a24b-7d7462ad2164', amount: 10 }]));
    expect(uuid.status).toBe(422);
    expect(uuid.body.problems.join(' ')).toMatch(/choose a supplier from the vendor list/);
    const foreignVendor = await create([{ supplier_id: B.vendor, amount: 10 }]);
    expect(foreignVendor.body.problems.join(' ')).toMatch(/not a vendor of this company/);
    for (const bankId of [B.bank, A.inactive]) {
      const r = await create([{ supplier_id: A.vendor, amount: 10 }], { bankId });
      expect(r.status).toBe(422);
      expect(r.body.problems.join(' ')).toMatch(/not an active bank account of this company/);
    }
    expect((await pool.query(`SELECT COUNT(*)::int n FROM payment_batches WHERE company_id = $1`, [co.companyId])).rows[0].n).toBe(0);
  });

  it('a line pays only its own vendor\'s bill, and never more than is left', async () => {
    const billId = (await pool.query(`SELECT id FROM bills WHERE company_id = $1 ORDER BY id LIMIT 1`, [co.companyId])).rows[0].id;
    const wrongVendor = await create([{ supplier_id: A.vendor2, bill_id: billId, amount: 100 }]);
    expect(wrongVendor.status).toBe(422);
    expect(wrongVendor.body.problems.join(' ')).toMatch(/not an open bill of/);
    const over = await create([{ supplier_id: A.vendor, bill_id: billId, amount: 4000.01 }]);
    expect(over.status).toBe(422);
    expect(over.body.problems.join(' ')).toMatch(/4000\.00 left to pay/);
    const split = await create([{ supplier_id: A.vendor, bill_id: billId, amount: 3000 }, { supplier_id: A.vendor, bill_id: billId, amount: 1001 }]);
    expect(split.status).toBe(422);
  });

  it('saves a valid batch with server-assigned number, counted once, names from the vendor master', async () => {
    const billId = (await pool.query(`SELECT id FROM bills WHERE company_id = $1 ORDER BY id LIMIT 1`, [co.companyId])).rows[0].id;
    const r = await create([
      { supplier_id: A.vendor, bill_id: billId, amount: 2500, supplier_name: 'Typed' },
      { supplier_id: A.vendor2, amount: 700 },
    ], { extra: { batch_number: 'FORGED-1', payment_count: 9, total_amount: 1 } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.batch_number).not.toBe('FORGED-1');
    expect(Number(r.body.payment_count)).toBe(2);
    expect(Number(r.body.total_amount)).toBe(3200);
    const { rows: items } = await pool.query(`SELECT supplier_name, bill_ref FROM payment_batch_items WHERE batch_id = $1 ORDER BY id`, [r.body.id]);
    expect(items[0].supplier_name).not.toBe('Typed');
    expect(items[0].bill_ref).toMatch(/^ZZPAY-/);
    A.batch = r.body.id;
    A.bill = billId;
  });

  it('another open batch cannot take what this one already holds on the bill', async () => {
    const left = await call(U.maker, 'get', `${base}/payees/${A.vendor}/bills`);
    expect(left.body[0]).toMatchObject({ in_other_batches: 2500, available: 1500 });
    const second = await create([{ supplier_id: A.vendor, bill_id: A.bill, amount: 1600 }]);
    expect(second.status).toBe(422);
    expect(second.body.problems.join(' ')).toMatch(/already in another open batch/);
    // Editing the batch itself does not count its own lines against it.
    const self = await call(U.maker, 'get', `${base}/payees/${A.vendor}/bills?except_batch=${A.batch}`);
    expect(self.body[0].available).toBe(4000);
  });
});

describe('Editing, deleting and rejecting', () => {
  it('a draft can be edited: header and lines replaced, totals recomputed', async () => {
    const r = await call(U.maker, 'put', `${base}/${A.batch}`).send({
      batch_date: today, bank_account_id: A.bank, notes: 'edited',
      items: [{ supplier_id: A.vendor, bill_id: A.bill, amount: 4000 }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'draft', notes: 'edited' });
    expect(Number(r.body.payment_count)).toBe(1);
    expect(Number(r.body.total_amount)).toBe(4000);
  });

  it('a rejection needs a reason; the rejected batch can be edited and resubmitted in one step', async () => {
    expect((await call(U.maker, 'post', `${base}/${A.batch}/submit`)).status).toBe(200);
    expect((await call(U.maker, 'put', `${base}/${A.batch}`).send({ bank_account_id: A.bank, items: [] })).status).toBe(409);
    const noReason = await call(U.checker, 'post', `${base}/${A.batch}/reject`).send({});
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('REASON_REQUIRED');
    expect((await call(U.checker, 'post', `${base}/${A.batch}/reject`).send({ reason: 'Split the bill' })).status).toBe(200);
    const again = await call(U.maker, 'put', `${base}/${A.batch}?submit=1`).send({
      bank_account_id: A.bank, items: [{ supplier_id: A.vendor, bill_id: A.bill, amount: 1000 }],
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ status: 'pending_approval', rejection_reason: null });
  });

  it('only a draft or rejected batch can be deleted, by a finance:delete holder', async () => {
    expect((await call(U.checker, 'delete', `${base}/${A.batch}`)).status).toBe(409);   // pending approval
    const d = await create([{ supplier_id: A.vendor2, amount: 50 }]);
    const del = await call(U.checker, 'delete', `${base}/${d.body.id}`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect((await call(U.checker, 'get', `${base}/${d.body.id}`)).status).toBe(404);
  });

  it('another company cannot edit or delete the batch', async () => {
    const fmB = await addUser(pool, other, { label: 'fm', roleCode: 'finance_manager' });
    expect((await call(fmB, 'put', `${base}/${A.batch}`).send({ bank_account_id: B.bank, items: [] })).status).toBe(404);
    expect((await call(fmB, 'delete', `${base}/${A.batch}`)).status).toBe(404);
  });
});

describe('Bank auto-match direction', () => {
  it('a statement credit pairs with a book Credit (money in), never with a Debit', async () => {
    const acct = await bankAccount(co);
    const { rows: [out] } = await pool.query(
      `INSERT INTO bank_transactions (bank_account_id, transaction_date, transaction_type, amount, reference_number, description)
       VALUES ($1, CURRENT_DATE, 'Debit', 777, 'OUT', 'payment out') RETURNING id`, [acct]);
    await pool.query(
      `INSERT INTO bank_statement_lines (bank_account_id, stmt_date, description, debit, credit) VALUES ($1, CURRENT_DATE, 'deposit', 0, 777)`, [acct]);
    const none = await call(U.checker, 'post', `/api/finance/bank-accounts/${acct}/auto-match`).send({});
    expect(none.body.matched).toBe(0);
    const { rows: [inn] } = await pool.query(
      `INSERT INTO bank_transactions (bank_account_id, transaction_date, transaction_type, amount, reference_number, description)
       VALUES ($1, CURRENT_DATE, 'Credit', 777, 'IN', 'receipt in') RETURNING id`, [acct]);
    const one = await call(U.checker, 'post', `/api/finance/bank-accounts/${acct}/auto-match`).send({});
    expect(one.body.matched).toBe(1);
    const { rows } = await pool.query(`SELECT id, reconciled FROM bank_transactions WHERE id = ANY($1::int[]) ORDER BY id`, [[out.id, inn.id]]);
    expect(rows.map(r => r.reconciled)).toEqual([false, true]);
  });
});

describe('PDC edit and validation', () => {
  it('refuses a bad type, a zero amount, today\'s date and another company\'s bank account', async () => {
    const good = { cheque_type: 'receivable', cheque_number: '000123', amount: 500, cheque_date: '2099-01-01' };
    for (const [patch, msg] of [
      [{ cheque_type: 'active' }, /Type must be/],
      [{ amount: 0 }, /greater than zero/],
      [{ cheque_date: today }, /future date/],
      [{ bank_account_id: B.bank }, /not a bank account of this company/],
    ]) {
      const r = await call(U.checker, 'post', '/api/finance/pdc').send({ ...good, ...patch });
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(msg);
    }
  });

  it('a pending cheque can be edited; a deposited one cannot', async () => {
    const c = await call(U.checker, 'post', '/api/finance/pdc').send({ cheque_type: 'receivable', cheque_number: '000124', amount: 500, cheque_date: '2099-01-01' });
    expect(c.status).toBe(201);
    const e = await call(U.checker, 'put', `/api/finance/pdc/${c.body.id}`).send({ cheque_number: '000125', amount: 650 });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body).toMatchObject({ cheque_number: '000125' });
    expect(Number(e.body.amount)).toBe(650);
    expect((await call(U.checker, 'post', `/api/finance/pdc/${c.body.id}/deposit`).send({})).status).toBe(200);
    expect((await call(U.checker, 'put', `/api/finance/pdc/${c.body.id}`).send({ amount: 1 })).status).toBe(409);
  });
});

describe('Payment Collection permissions', () => {
  it('an employee without a finance grant is refused every route', async () => {
    for (const [m, p] of [['get', '/api/payments/unpaid-invoices'], ['get', '/api/payments/kpis'], ['get', '/api/payments/history'],
                          ['post', '/api/payments/create-order'], ['post', '/api/payments/create-link'], ['patch', '/api/payments/mark-paid']]) {
      expect((await call(U.emp, m, p).send({})).status, `${m} ${p}`).toBe(403);
    }
  });

  it('finance reads work; history validates its dates; mark-paid is retired (410)', async () => {
    expect((await call(U.checker, 'get', '/api/payments/unpaid-invoices')).status).toBe(200);
    expect((await call(U.checker, 'get', '/api/payments/kpis')).status).toBe(200);
    expect((await call(U.checker, 'get', `/api/payments/history?from=2026-01-01&to=${today}`)).status).toBe(200);
    expect((await call(U.checker, 'get', '/api/payments/history?from=xx')).status).toBe(400);
    const mp = await call(U.checker, 'patch', '/api/payments/mark-paid').send({ invoice_id: 1 });
    expect(mp.status).toBe(410);
    expect(mp.body.code).toBe('RECEIPT_MOVED');
  });

  it('create-order refuses an invoice that is not this company\'s open invoice', async () => {
    const r = await call(U.checker, 'post', '/api/payments/create-order').send({ invoice_id: 999999999 });
    expect(r.status).toBe(404);
  });
});
