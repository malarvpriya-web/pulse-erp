/**
 * Finance → Payments: money reaches the ledger (01 Dec 26).
 *
 *   · a customer receipt posts Dr the bank's ledger / Cr 1010 (Accounts Receivable), writes a bank
 *     book line, and settles only what was allocated (allocated_amount);
 *   · clearing a received PDC is a receipt against its linked invoice; clearing
 *     an issued PDC is Dr payables / Cr bank and settles the linked bill;
 *     bounce charges post to 5030; the generic status setter cannot clear;
 *   · a bank account's opening balance is posted against 3005 Opening Balance
 *     Equity (not 3001 Share Capital), and moves when the bank is mapped;
 *   · bank-account reads never carry the full account number;
 *   · a draft forex revaluation can be discarded, a posted one cannot;
 *   · the Razorpay webhook settles a link payment once, for what was paid.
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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser, grantFinanceSettings, paymentApprovalOff } = await import('./helpers/isolatedCompany.js');
const { default: extendedRoutes }  = await import('../modules/finance/routes/extended.routes.js');
const { default: financeRoutes }   = await import('../modules/finance/routes/finance.routes.js');
const { default: forexRoutes }     = await import('../modules/finance/forex.routes.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');
const { default: webhooksRoutes }  = await import('../routes/webhooks.routes.js');

const app = buildApp(
  ['/api/finance', verifyToken, extendedRoutes],
  ['/api/finance', verifyToken, financeRoutes],
  ['/api/forex', verifyToken, requireCompanyScope, forexRoutes],
  ['/api/accounting', verifyToken, accountingRoutes],
  ['/api/webhooks', webhooksRoutes],
);

const PREFIX = 'ZZPLG';
const stamp = Date.now().toString().slice(-8);
let co, today;
const U = {}, A = {};
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]);
  await q(`DELETE FROM bank_transactions WHERE bank_account_id IN (SELECT id FROM bank_accounts WHERE company_id = $1)`);
  await q(`DELETE FROM receipt_allocations WHERE receipt_id IN (SELECT id FROM receipts WHERE company_id = $1)`);
  await q(`DELETE FROM receipts WHERE company_id = $1`);
  await q(`DELETE FROM payment_transactions WHERE company_id = $1`);
  await q(`UPDATE invoices SET journal_entry_id = NULL WHERE company_id = $1`);
  await q(`UPDATE bills SET journal_entry_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM payment_gateway_orders WHERE company_id = $1`);
  await q(`DELETE FROM pdc_register WHERE company_id = $1`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM forex_revaluations WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1 AND module = 'payment_gl_mapping'`);
  await q(`DELETE FROM bank_accounts WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
  await q(`DELETE FROM chart_of_accounts WHERE company_id = $1`);
}

let seq = 0;
async function party(type) {
  seq += 1;
  const letters = `${stamp}${seq}`.replace(/\d/g, n => 'ABCDEFGHIJ'[n]);
  return (await one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active) VALUES ($1, $2, $3, $4, true) RETURNING id`,
    [`ZZPLG-${letters}`, type, `${PREFIX} ${type} ${seq}`, co.companyId])).id;
}
async function invoice(customerId, total) {
  seq += 1;
  return (await one(`INSERT INTO invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, total_amount, paid_amount, balance, status, company_id)
                     VALUES ($1, $2, CURRENT_DATE, CURRENT_DATE + 30, $3, $3, 0, $3, 'sent', $4) RETURNING id`,
    [`ZZPLG-INV-${stamp}-${seq}`, customerId, total, co.companyId])).id;
}
async function bill(supplierId, total) {
  seq += 1;
  return (await one(`INSERT INTO bills (bill_number, supplier_id, bill_date, amount, subtotal, total_amount, paid_amount, balance, status, company_id)
                     VALUES ($1, $2, CURRENT_DATE, $3, $3, $3, 0, $3, 'pending', $4) RETURNING id`,
    [`ZZPLG-BILL-${stamp}-${seq}`, supplierId, total, co.companyId])).id;
}
const linesOf = (refType, refId) => pool.query(
  `SELECT c.code, jl.debit::float AS dr, jl.credit::float AS cr
     FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN chart_of_accounts c ON c.id = jl.account_id
    WHERE je.company_id = $1 AND je.reference_type = $2 AND je.reference_id = $3 AND je.status = 'posted'
    ORDER BY jl.debit DESC`, [co.companyId, refType, String(refId)]).then(r => r.rows);

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);   // Daily Payment Request gate is tested in its own suite
  ({ rows: [{ d: today }] } = await pool.query(`SELECT CURRENT_DATE::text AS d`));
  U.fm = await addUser(pool, co, { label: 'fm', roleCode: 'finance_manager' });
  U.fm2 = await addUser(pool, co, { label: 'fm2', roleCode: 'finance_manager' });
  for (const u of [U.fm, U.fm2]) await grantFinanceSettings(pool, u);   // mappings are a Finance setting (2 Dec 26)
  A.customer = await party('Customer');
  A.supplier = await party('Supplier');
}, 60000);

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('Bank account: opening balance and masking', () => {
  it('posts the opening Dr 1001 / Cr 3005 Opening Balance Equity — never 3001 Share Capital', async () => {
    const r = await call(U.fm, 'post', '/api/finance/bank-accounts').send({
      account_name: `${PREFIX} main`, bank_name: 'ZZ Bank', account_number: `9${stamp}01`, ifsc_code: 'HDFC0001234',
      opening_balance: 25000, opening_date: today,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    A.bank = r.body.id;
    expect(await linesOf('bank_account', A.bank)).toEqual([
      { code: '1001', dr: 25000, cr: 0 }, { code: '3005', dr: 0, cr: 25000 },
    ]);
  });

  it('list, detail and update never return the full account number; a blank number keeps it', async () => {
    const list = await call(U.fm, 'get', '/api/finance/bank-accounts');
    const mine = list.body.find(a => a.id === A.bank);
    expect(mine.account_number).toBeUndefined();
    expect(mine.account_number_last4).toBe(`${stamp}01`.slice(-4));
    expect(JSON.stringify(list.body)).not.toContain(`9${stamp}01`);
    const put = await call(U.fm, 'put', `/api/finance/bank-accounts/${A.bank}`).send({ account_number: '', branch: 'Main' });
    expect(put.status).toBe(200);
    expect(put.body.account_number).toBeUndefined();
    expect((await one(`SELECT account_number FROM bank_accounts WHERE id = $1`, [A.bank])).account_number).toBe(`9${stamp}01`);
  });

  it('mapping the bank to its own ledger moves the opening there', async () => {
    // This company's own bank ledger (a sub-type bank asset account).
    const led = await one(
      `INSERT INTO chart_of_accounts (code, name, account_type, sub_type, is_active, company_id)
       VALUES ($1, $2, 'Asset', 'bank', true, $3) RETURNING code`,
      [`19${stamp}`, `${PREFIX} bank ledger`, co.companyId]);
    const r = await call(U.fm, 'put', '/api/accounting/payment-gl-mapping').send({ accounts_payable_account_code: '2001', bank_ledgers: { [A.bank]: led.code } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { rows } = await pool.query(
      `SELECT c.code, SUM(jl.debit - jl.credit)::float AS net
         FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id JOIN chart_of_accounts c ON c.id = jl.account_id
        WHERE je.company_id = $1 AND (je.reference_id = $2 OR je.reference_id LIKE $2 || ':%')
          AND je.reference_type IN ('bank_account', 'bank_opening_move') GROUP BY c.code`, [co.companyId, String(A.bank)]);
    const net = Object.fromEntries(rows.map(x => [x.code, x.net]));
    expect(net[led.code]).toBe(25000);
    expect(net['1001'] || 0).toBe(0);
  });
});

describe('Customer receipts', () => {
  it('allocated_amount is honoured; Dr bank ledger / Cr 1010; a bank book line; the invoice part-paid', async () => {
    A.inv1 = await invoice(A.customer, 10000);
    const r = await call(U.fm, 'post', '/api/finance/receipts').send({
      receipt_date: today, customer_id: A.customer, amount: 4000, payment_method: 'bank_transfer',
      bank_account_id: A.bank, allocations: [{ invoice_id: A.inv1, allocated_amount: 4000 }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const lines = await linesOf('receipt', r.body.id);
    expect(lines.map(l => [l.dr, l.cr])).toEqual([[4000, 0], [0, 4000]]);
    expect(lines[1].code).toBe('1010');
    expect(await one(`SELECT paid_amount::float AS p, balance::float AS b, status FROM invoices WHERE id = $1`, [A.inv1])).toEqual({ p: 4000, b: 6000, status: 'sent' });
    expect(await one(`SELECT transaction_type, amount::float AS a FROM bank_transactions WHERE bank_account_id = $1 AND reference_number = $2`,
      [A.bank, r.body.receipt_number])).toEqual({ transaction_type: 'Credit', a: 4000 });
  });

  it('refuses an allocation above the invoice balance or another customer\'s invoice', async () => {
    const over = await call(U.fm, 'post', '/api/finance/receipts').send({
      receipt_date: today, customer_id: A.customer, amount: 7000, allocations: [{ invoice_id: A.inv1, allocated_amount: 7000 }],
    });
    expect(over.status).toBe(422);
    const other = await party('Customer');
    const wrong = await call(U.fm, 'post', '/api/finance/receipts').send({
      receipt_date: today, customer_id: other, amount: 10, allocations: [{ invoice_id: A.inv1, allocated_amount: 10 }],
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error).toMatch(/another customer/);
  });
});

describe('PDC clearing and bouncing post to the ledger', () => {
  it('a received cheque against an invoice clears as a receipt that settles it', async () => {
    const inv = await invoice(A.customer, 5000);
    const c = await call(U.fm, 'post', '/api/finance/pdc').send({
      cheque_type: 'receivable', cheque_number: '700001', cheque_date: '2099-01-01', amount: 5000,
      party_id: A.customer, reference_type: 'invoice', reference_id: inv,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await pool.query(`UPDATE pdc_register SET status = 'deposited' WHERE id = $1`, [c.body.id]);
    const noBank = await call(U.fm, 'post', `/api/finance/pdc/${c.body.id}/clear`).send({});
    expect(noBank.status).toBe(422);
    expect(noBank.body.code).toBe('BANK_ACCOUNT_REQUIRED');
    const r = await call(U.fm, 'post', `/api/finance/pdc/${c.body.id}/clear`).send({ bank_account_id: A.bank, cleared_date: today });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'cleared' });
    expect(r.body.receipt_id).toBeTruthy();
    expect(await one(`SELECT status, balance::float AS b FROM invoices WHERE id = $1`, [inv])).toEqual({ status: 'paid', b: 0 });
    expect((await linesOf('receipt', r.body.receipt_id)).map(l => l.code)).toContain('1010');
  });

  it('an issued cheque against a bill clears Dr 2001 / Cr bank and settles the bill', async () => {
    const b = await bill(A.supplier, 3000);
    const c = await call(U.fm, 'post', '/api/finance/pdc').send({
      cheque_type: 'payable', cheque_number: '800001', cheque_date: '2099-01-01', amount: 3000,
      party_id: A.supplier, bank_account_id: A.bank, reference_type: 'bill', reference_id: b,
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await pool.query(`UPDATE pdc_register SET status = 'deposited' WHERE id = $1`, [c.body.id]);
    const r = await call(U.fm, 'post', `/api/finance/pdc/${c.body.id}/clear`).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const lines = await linesOf('pdc', c.body.id);
    expect(lines[0]).toMatchObject({ code: '2001', dr: 3000 });
    expect(lines[1]).toMatchObject({ cr: 3000 });
    expect(await one(`SELECT status, balance::float AS b FROM bills WHERE id = $1`, [b])).toEqual({ status: 'paid', b: 0 });
    // A second clear is refused and posts nothing more.
    expect((await call(U.fm, 'post', `/api/finance/pdc/${c.body.id}/clear`).send({})).status).toBe(409);
    expect(await linesOf('pdc', c.body.id)).toHaveLength(2);
  });

  it('bounce charges post Dr 5030 / Cr bank; the generic setter cannot clear or bounce', async () => {
    const c = await call(U.fm, 'post', '/api/finance/pdc').send({
      cheque_type: 'receivable', cheque_number: '700002', cheque_date: '2099-01-01', amount: 900, party_id: A.customer,
    });
    expect((await call(U.fm, 'put', `/api/finance/pdc/${c.body.id}/status`).send({ status: 'cleared' })).status).toBe(409);
    await pool.query(`UPDATE pdc_register SET status = 'deposited' WHERE id = $1`, [c.body.id]);
    const r = await call(U.fm, 'post', `/api/finance/pdc/${c.body.id}/bounce`).send({ bounce_reason: 'Insufficient funds', bounce_charges: 350, bank_account_id: A.bank });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await linesOf('pdc_bounce', c.body.id)).toEqual([
      expect.objectContaining({ code: '5030', dr: 350 }), expect.objectContaining({ cr: 350 }),
    ]);
  });

  it('a linked invoice must be the party\'s and open', async () => {
    const other = await party('Customer');
    const r = await call(U.fm, 'post', '/api/finance/pdc').send({
      cheque_type: 'receivable', cheque_number: '700003', cheque_date: '2099-01-01', amount: 10,
      party_id: other, reference_type: 'invoice', reference_id: A.inv1,
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/another party/);
  });
});

describe('Forex draft revaluation discard', () => {
  it('a draft is deleted; a posted one is refused', async () => {
    const d = await one(`INSERT INTO forex_revaluations (company_id, revaluation_date, period, status, total_gain, total_loss, net_pgl, details)
                         VALUES ($1, CURRENT_DATE, 'x', 'draft', 0, 0, 0, '[]') RETURNING id`, [co.companyId]);
    const p = await one(`INSERT INTO forex_revaluations (company_id, revaluation_date, period, status, total_gain, total_loss, net_pgl, details)
                         VALUES ($1, CURRENT_DATE, 'x', 'posted', 0, 0, 0, '[]') RETURNING id`, [co.companyId]);
    expect((await call(U.fm, 'delete', `/api/forex/revaluations/${d.id}`)).status).toBe(200);
    expect((await call(U.fm, 'delete', `/api/forex/revaluations/${p.id}`)).status).toBe(409);
    expect(await one(`SELECT COUNT(*)::int n FROM forex_revaluations WHERE id = $1`, [d.id])).toEqual({ n: 0 });
  });
});

describe('Razorpay webhook', () => {
  it('payment_link.paid settles the invoice once, for the amount paid, with a journal', async () => {
    const inv = await invoice(A.customer, 8000);
    const linkId = `plink_ZZ${stamp}`;
    await pool.query(
      `INSERT INTO payment_gateway_orders (invoice_id, company_id, payment_link_id, payment_link_status, amount, currency, status, link_sent)
       VALUES ($1, $2, $3, 'sent', 8000, 'INR', 'link_created', true)`, [inv, co.companyId, linkId]);
    const body = {
      event: 'payment_link.paid',
      payload: {
        payment_link: { entity: { id: linkId } },
        payment: { entity: { id: `pay_ZZ${stamp}`, amount: 300000, order_id: `order_ZZ${stamp}` } },
      },
    };
    // Dev/test: no webhook secret configured → accepted unverified (refused in production).
    const r1 = await request(app).post('/api/webhooks/razorpay').send(body);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.outcome).toBe('settled');
    const r2 = await request(app).post('/api/webhooks/razorpay').send(body);
    expect(r2.body.outcome).toBe('already');
    expect(await one(`SELECT paid_amount::float AS p, status FROM invoices WHERE id = $1`, [inv])).toEqual({ p: 3000, status: 'sent' });
    const { rows: tx } = await pool.query(`SELECT id FROM payment_transactions WHERE invoice_id = $1`, [inv]);
    expect(tx).toHaveLength(1);
    expect((await linesOf('payment_transaction', tx[0].id)).map(l => l.code)).toEqual(['1001', '1010']);
  });
});
