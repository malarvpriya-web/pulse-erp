/**
 * One credit limit per customer (02 Dec 26, owner decision).
 *
 * The party (Finance → Customers & Suppliers) holds the limit, the terms and
 * the credit hold. Sales → Credit Control, /sales/credit-limits,
 * /sales/credit-check, /finance/credit-limits, the quotation → order gates, a
 * new order and an invoice all read or write those same fields:
 *   · a limit set on Credit Control is the limit on the party, and vice versa;
 *   · NULL = no limit, 0 = cash only;
 *   · a hold blocks orders (and needs a reason), not invoices;
 *   · exposure = receivable (the Receivables rule) + open orders;
 *   · 'Both' parties are on Credit Control; another company's are not.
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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: financeRoutes }  = await import('../modules/finance/routes/finance.routes.js');
const { default: extendedRoutes } = await import('../modules/finance/routes/extended.routes.js');
const { default: salesRoutes }    = await import('../modules/sales/routes/sales.routes.js');
const { default: invoiceService } = await import('../modules/finance/services/invoice.service.js');

const app = buildApp(
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, extendedRoutes],
  ['/api/sales', verifyToken, requireCompanyScope, salesRoutes],
);

const PREFIX = 'ZZCRD';
const stamp = Date.now().toString().slice(-6);
let co, other;
const U = {}, P = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString('en-CA');

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM sales_order_items WHERE sales_order_id IN (SELECT id FROM sales_orders WHERE company_id = $1)`);
  await q(`DELETE FROM sales_orders WHERE company_id = $1`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}
const party = async (who, body) => {
  const r = await call(who, 'post', '/api/finance/parties').send({ party_type: 'Customer', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};

beforeAll(async () => {
  for (const pre of [PREFIX, 'ZZCRX']) {
    for (const id of await leftoverCompanies(pool, pre)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  }
  co = await createIsolatedCompany(pool, PREFIX);
  other = await createIsolatedCompany(pool, 'ZZCRX');
  U.fin = await addUser(pool, co, { label: 'fin', roleCode: 'admin' });
  U.out = await addUser(pool, other, { label: 'out', roleCode: 'admin' });
  P.a = await party(U.fin, { name: `${PREFIX} Alpha ${stamp}`, credit_limit: 100000 });
  P.both = await party(U.fin, { name: `${PREFIX} Both ${stamp}`, party_type: 'Both' });
  P.cash = await party(U.fin, { name: `${PREFIX} Cash ${stamp}`, credit_limit: 0 });
  P.foreign = await party(U.out, { name: `${PREFIX} Foreign ${stamp}`, credit_limit: 5000 });
  // Alpha: ₹60,000 receivable and a ₹30,000 open order → ₹90,000 exposure.
  await pool.query(
    `INSERT INTO invoices (invoice_number, customer_id, invoice_date, due_date, total_amount, paid_amount, balance, status, company_id)
     VALUES ($1, $2, $3, $3, 60000, 0, 60000, 'sent', $4)`, [`${PREFIX}-I-${stamp}`, P.a.id, daysAgo(3), co.companyId]);
  await pool.query(
    `INSERT INTO sales_orders (order_number, customer_id, order_date, total_amount, order_status, company_id)
     VALUES ($1, $2, $3, 30000, 'confirmed', $4)`, [`${PREFIX}-SO-${stamp}`, P.a.id, daysAgo(1), co.companyId]);
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
  if (other) { await sweep(other.companyId); await dropIsolatedCompany(pool, other.companyId); }
});

describe('One store', () => {
  it('a party with no limit stores NULL ("no limit"), and 0 stays a cash-only limit', async () => {
    expect(P.both.credit_limit).toBeNull();
    expect(P.cash.credit_limit).toBe(0);
    const { rows: [r] } = await pool.query(`SELECT credit_limit FROM parties WHERE id = $1`, [P.both.id]);
    expect(r.credit_limit).toBeNull();
  });

  it('Credit Control shows the party limit, exposure = receivable + open orders, and lists Both parties', async () => {
    const r = await call(U.fin, 'get', '/api/sales/fulfilment/credit-control');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const a = r.body.find(x => x.id === P.a.id);
    expect(a.credit_limit).toBe(100000);
    expect(a.outstanding_invoices).toBe(60000);
    expect(a.open_orders_value).toBe(30000);
    expect(a.available_credit).toBe(10000);
    expect(a.credit_status).toBe('ok');
    expect(r.body.find(x => x.id === P.both.id).credit_status).toBe('no_limit');
    expect(r.body.find(x => x.id === P.cash.id).credit_status).toBe('ok');
    expect(r.body.map(x => x.id)).not.toContain(P.foreign.id);
  });

  it('a limit set on Credit Control is the limit on Customers & Suppliers', async () => {
    const s = await call(U.fin, 'patch', `/api/sales/fulfilment/credit-control/${P.a.id}`).send({ credit_limit: 150000, credit_terms_days: 45 });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    const p = (await call(U.fin, 'get', `/api/finance/parties/${P.a.id}`)).body;
    expect(p.credit_limit).toBe(150000);
    expect(p.payment_terms).toBe(45);
    expect(p.credit_used_pct).toBe(60);            // 90,000 of 1,50,000
    // …and the other way round
    await call(U.fin, 'patch', `/api/finance/parties/${P.a.id}`).send({ credit_limit: 100000 });
    const cc = (await call(U.fin, 'get', '/api/sales/fulfilment/credit-control')).body.find(x => x.id === P.a.id);
    expect(cc.credit_limit).toBe(100000);
    const fl = (await call(U.fin, 'get', '/api/finance/credit-limits')).body.find(x => x.customer_id === P.a.id);
    expect(fl.credit_limit).toBe(100000);
    const sl = (await call(U.fin, 'get', '/api/sales/credit-limits')).body.find(x => x.customer_id === P.a.id);
    expect(sl.current_outstanding).toBe(90000);
  });

  it('clearing a limit on Credit Control makes it "no limit", not 0', async () => {
    await call(U.fin, 'patch', `/api/sales/fulfilment/credit-control/${P.both.id}`).send({ credit_limit: 5000 });
    const r = await call(U.fin, 'patch', `/api/sales/fulfilment/credit-control/${P.both.id}`).send({ credit_limit: null });
    expect(r.body.credit_limit).toBeNull();
    expect(r.body.credit_status).toBe('no_limit');
  });

  it("cannot read or change another company's customer", async () => {
    expect((await call(U.fin, 'patch', `/api/sales/fulfilment/credit-control/${P.foreign.id}`).send({ credit_limit: 1 })).status).toBe(404);
    expect((await call(U.fin, 'patch', `/api/finance/parties/${P.foreign.id}/credit`).send({ credit_hold: true, credit_hold_reason: 'x' })).status).toBe(404);
  });
});

describe('The gates', () => {
  it('credit-check counts open orders: ₹5,000 more is fine, ₹20,000 more is blocked', async () => {
    const ok = await call(U.fin, 'post', '/api/sales/credit-check').send({ customer_id: P.a.id, order_amount: 5000 });
    expect(ok.body.status).toBe('warning');        // 95% of the limit
    const no = await call(U.fin, 'post', '/api/sales/credit-check').send({ customer_id: P.a.id, order_amount: 20000 });
    expect(no.body.status).toBe('blocked');
    expect(no.body.message).toMatch(/Credit limit exceeded/);
  });

  it('a new order over the limit is refused; no limit is never refused', async () => {
    const r = await call(U.fin, 'post', '/api/sales/orders').send({ customer_id: P.a.id, total_amount: 20000, order_date: daysAgo(0) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CREDIT_LIMIT_EXCEEDED');
    const free = await call(U.fin, 'post', '/api/sales/credit-check').send({ customer_id: P.both.id, order_amount: 99999999 });
    expect(free.body.status).toBe('approved');
  });

  it('cash only (0): any order is over the limit', async () => {
    const r = await call(U.fin, 'post', '/api/sales/credit-check').send({ customer_id: P.cash.id, order_amount: 1 });
    expect(r.body.status).toBe('blocked');
  });

  it('an invoice is checked against the same limit (receivable only)', async () => {
    // 60,000 receivable + 30,000 fits 1,00,000 for an invoice (open orders are not counted twice) …
    await expect(invoiceService.checkCreditLimit(pool, { customerId: P.a.id, totalAmount: 30000, companyId: co.companyId })).resolves.toBeUndefined();
    // … 50,000 does not.
    await expect(invoiceService.checkCreditLimit(pool, { customerId: P.a.id, totalAmount: 50000, companyId: co.companyId }))
      .rejects.toMatchObject({ status: 422, code: 'CREDIT_LIMIT_EXCEEDED', credit_limit: 100000, outstanding: 60000 });
  });

  it('a hold needs a reason, blocks orders but not invoices, and is visible everywhere', async () => {
    expect((await call(U.fin, 'patch', `/api/finance/parties/${P.both.id}/credit`).send({ credit_hold: true })).status).toBe(400);
    const h = await call(U.fin, 'patch', `/api/finance/parties/${P.both.id}/credit`).send({ credit_hold: true, credit_hold_reason: 'Cheque bounced' });
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    expect(h.body.credit_hold).toBe(true);
    const chk = await call(U.fin, 'post', '/api/sales/credit-check').send({ customer_id: P.both.id, order_amount: 1 });
    expect(chk.body.status).toBe('blocked');
    expect(chk.body.message).toMatch(/Cheque bounced/);
    const o = await call(U.fin, 'post', '/api/sales/orders').send({ customer_id: P.both.id, total_amount: 10, order_date: daysAgo(0) });
    expect(o.status).toBe(409);
    expect(o.body.code).toBe('CREDIT_HOLD');
    await expect(invoiceService.checkCreditLimit(pool, { customerId: P.both.id, totalAmount: 10, companyId: co.companyId })).resolves.toBeUndefined();
    const cc = (await call(U.fin, 'get', '/api/sales/fulfilment/credit-control')).body.find(x => x.id === P.both.id);
    expect(cc.is_blocked).toBe(true);
    expect(cc.block_reason).toBe('Cheque bounced');
    // Released from Sales, seen on the party.
    expect((await call(U.fin, 'put', `/api/sales/credit-limits/${P.both.id}/release-hold`)).status).toBe(200);
    expect((await call(U.fin, 'get', `/api/finance/parties/${P.both.id}`)).body.credit_hold).toBe(false);
  });
});
