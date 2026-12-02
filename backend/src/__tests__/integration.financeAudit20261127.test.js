/**
 * Finance audit fixes of 27 Nov 26, against the real database (test DB only).
 *
 *  S1  TDS "mark deposited" needs finance APPROVE (it needed only view).
 *  S5  maker-checker: the person who keyed a journal cannot post it; another
 *      approver can, and every step lands in the voucher's history.
 *      The super admin (owner) is exempt.
 *  —   opening balances post once; a second import is refused (409).
 *  —   a GST bill posts to the ledger: Operating Expenses / Input CGST+SGST /
 *      Accounts Payable 2001 — it used to be skipped as unbalanced.
 *  —   Growth & Performance is refused to a plain admin, served to finance_manager.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import request from 'supertest';
import jwt from 'jsonwebtoken';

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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');
const { default: tdsRoutes }        = await import('../modules/finance/tds.routes.js');
const { default: growthRoutes }     = await import('../modules/finance/growth.routes.js');
const { billService }               = await import('../modules/finance/services/bill.service.js');
const { default: gstRoutes }        = await import('../modules/finance/gst.routes.js');
const { default: assetsRoutes }     = await import('../modules/finance/assets.routes.js');
const { default: costCentersRoutes } = await import('../modules/finance/costCenters.routes.js');

const app = buildApp(
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
  ['/api/tds', verifyToken, requireCompanyScope, tdsRoutes],
  ['/api/finance/growth', verifyToken, requireCompanyScope, growthRoutes],
  ['/api/gst', verifyToken, requireCompanyScope, gstRoutes],
  ['/api/fixed-assets', verifyToken, requireCompanyScope, assetsRoutes],
  ['/api/finance/cost-centers', verifyToken, requireCompanyScope, costCentersRoutes],
);

const PREFIX = 'ZZFA27';
let co, maker, checker, exec, fm, owner;
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const acc = async (code) => (await pool.query(`SELECT id FROM chart_of_accounts WHERE code = $1 AND is_active ORDER BY company_id NULLS FIRST LIMIT 1`, [code])).rows[0].id;

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE company_id = $1 AND reference_type = 'journal_entry'`);
  await q(`DELETE FROM tds_transactions WHERE company_id = $1`);
  await q(`DELETE FROM tds_deductees WHERE company_id = $1`);
  await q(`UPDATE bills SET journal_entry_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1 AND reversal_of_id IS NOT NULL`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM invoices WHERE company_id = $1`);
  await q(`DELETE FROM fixed_assets WHERE company_id = $1`);
  await q(`DELETE FROM cost_centers WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  maker   = await addUser(pool, co, { label: 'maker',   roleCode: 'finance' });
  checker = await addUser(pool, co, { label: 'checker', roleCode: 'finance' });
  exec    = await addUser(pool, co, { label: 'exec',    roleCode: 'accounts_exec' });
  fm      = await addUser(pool, co, { label: 'fm',      roleCode: 'finance_manager' });
  owner   = await addUser(pool, co, { label: 'owner',   roleCode: 'super_admin' });
});

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('S1 — TDS writes need the right permission', () => {
  it('an accounts executive (no approve) cannot mark TDS deposited', async () => {
    const res = await call(exec, 'post', '/api/tds/transactions/999999/mark-deposited').send({});
    expect(res.status).toBe(403);
  });
  it('a deductee without name or section is a clear 422, not a 500', async () => {
    const res = await call(exec, 'post', '/api/tds/deductees').send({});
    expect(res.status).toBe(422);
  });
});

describe('S5 — maker-checker on journals, with history', () => {
  let id;
  it('the maker cannot post their own voucher', async () => {
    const [cash, eq] = [await acc('1001'), await acc('3001')];
    const created = await call(maker, 'post', '/api/accounting/journal-entries').send({
      entry_date: new Date().toISOString().slice(0, 10), description: `${PREFIX} test voucher`,
      lines: [{ account_id: cash, debit: 1000, credit: 0 }, { account_id: eq, debit: 0, credit: 1000 }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = created.body.id;
    const self = await call(maker, 'post', `/api/accounting/journal-entries/${id}/post`);
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_POST_BLOCKED');
  });
  it('a second approver can post it', async () => {
    const res = await call(checker, 'post', `/api/accounting/journal-entries/${id}/post`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('posted');
  });
  it('the history shows who created and who posted', async () => {
    await new Promise(r => setTimeout(r, 300)); // logAudit writes asynchronously
    const res = await call(checker, 'get', `/api/accounting/journal-entries/${id}/history`);
    expect(res.status).toBe(200);
    expect(res.body.map(h => [h.action, h.user_id])).toEqual([['create', maker.userId], ['post', checker.userId]]);
    expect(res.body[0].after.lines).toHaveLength(2);
  });
  it('the owner may post their own voucher', async () => {
    const [cash, eq] = [await acc('1001'), await acc('3001')];
    const created = await call(owner, 'post', '/api/accounting/journal-entries').send({
      entry_date: new Date().toISOString().slice(0, 10), description: `${PREFIX} owner voucher`,
      lines: [{ account_id: cash, debit: 10, credit: 0 }, { account_id: eq, debit: 0, credit: 10 }],
    });
    const res = await call(owner, 'post', `/api/accounting/journal-entries/${created.body.id}/post`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe('opening balances post once', () => {
  it('a second import is refused', async () => {
    const body = { as_of_date: '2026-04-01', balances: [{ account_id: await acc('1001'), debit: 5000, credit: 0 }] };
    const first = await call(fm, 'post', '/api/accounting/opening-balances').send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    // Tally debit on an asset → debit line; difference to 3001
    const lines = first.body.journal_entry.lines.map(l => [l.account_code, Number(l.debit), Number(l.credit)]);
    expect(lines).toEqual(expect.arrayContaining([['1001', 5000, 0], ['3001', 0, 5000]]));
    const again = await call(fm, 'post', '/api/accounting/opening-balances').send(body);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('OPENING_EXISTS');
  });
});

describe('a GST bill reaches the ledger', () => {
  it('approving it posts expense, input CGST/SGST and Accounts Payable 2001', async () => {
    const { rows: [b] } = await pool.query(
      `INSERT INTO bills (bill_number, party_name, bill_date, due_date, subtotal, tax_amount, cgst, sgst, igst, total_amount, balance, status, company_id, currency, exchange_rate)
       VALUES ($1, 'ZZ Supplier', CURRENT_DATE, CURRENT_DATE + 30, 10000, 1800, 900, 900, 0, 11800, 11800, 'pending', $2, 'INR', 1) RETURNING id`,
      [`${PREFIX}-B1`, co.companyId]);
    const bill = await billService.approveBill(b.id, maker.userId);
    expect(bill.journal_entry_id, 'the journal was skipped').toBeTruthy();
    const { rows } = await pool.query(
      `SELECT coa.code, jl.debit::float d, jl.credit::float c FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
        WHERE jl.entry_id = $1 ORDER BY coa.code`, [bill.journal_entry_id]);
    expect(rows).toEqual([
      { code: '1020', d: 900, c: 0 }, { code: '1021', d: 900, c: 0 },
      { code: '2001', d: 0, c: 11800 },
      // 5100 Operating Expenses, or 5023 where a chart has no 5100 (the test DB)
      { code: expect.stringMatching(/^(5100|5023)$/), d: 10000, c: 0 },
    ]);
  });
});

describe('Growth & Performance is for the owner and finance managers', () => {
  it('a plain finance login is refused', async () => {
    expect((await call(maker, 'get', '/api/finance/growth')).status).toBe(403);
  });
  it('a finance manager gets the figures, from the ledger', async () => {
    const res = await call(fm, 'get', '/api/finance/growth');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveProperty('this_year_to_date.revenue');
    expect(res.body.returns).toHaveLength(2);
  });
  it('targets save and come back', async () => {
    const fy = (await call(fm, 'get', '/api/finance/growth')).body.financial_year;
    const put = await call(fm, 'put', '/api/finance/growth/inputs').send({ financial_year: fy, target: { revenue_target: 1200000 } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const got = await call(fm, 'get', `/api/finance/growth?fy=${fy}`);
    expect(got.body.expected.revenue_target).toBe(1200000);
    await pool.query(`DELETE FROM finance_targets WHERE company_id = $1`, [co.companyId]);
  });
});

describe('bank statement import skips lines already imported', () => {
  it('importing the same statement twice adds nothing the second time', async () => {
    const { default: bankAccountRepo } = await import('../modules/finance/repositories/bankAccount.repository.js');
    const { rows: [ba] } = await pool.query(
      `INSERT INTO bank_accounts (account_name, account_number, bank_name, ifsc_code, company_id, current_balance, is_active)
       VALUES ('ZZFA27 bank', $1, 'ZZ Bank', 'HDFC0001234', $2, 0, true) RETURNING id`, [`ZZFA27${Date.now()}`, co.companyId]);
    const lines = [{ date: '2030-01-02', description: 'NEFT-ACME', debit: 0, credit: 500, reference: 'UTR1' }];
    expect(await bankAccountRepo.importStatementLines(ba.id, lines, co.companyId)).toHaveLength(1);
    expect(await bankAccountRepo.importStatementLines(ba.id, lines, co.companyId)).toHaveLength(0);
    await pool.query(`DELETE FROM bank_statement_lines WHERE bank_account_id = $1`, [ba.id]);
    await pool.query(`DELETE FROM bank_accounts WHERE id = $1`, [ba.id]);
  });
});

describe('voucher import', () => {
  const v = async (ref, dr, cr) => ({ ref, date: new Date().toISOString().slice(0, 10), narration: `${PREFIX} ${ref}`,
    lines: [{ account_id: await acc('1001'), debit: dr, credit: 0 }, { account_id: await acc('3001'), debit: 0, credit: cr }] });
  it('refuses an unbalanced file and imports nothing', async () => {
    const res = await call(maker, 'post', '/api/accounting/journal-entries/import').send({ vouchers: [await v('ZV1', 100, 100), await v('ZV2', 50, 40)] });
    expect(res.status).toBe(422);
    expect(res.body.problems.join(' ')).toMatch(/ZV2/);
    const { rows } = await pool.query(`SELECT COUNT(*)::int n FROM journal_entries WHERE company_id = $1 AND reference_type = 'import'`, [co.companyId]);
    expect(rows[0].n).toBe(0);
  });
  it('imports as drafts, and refuses the same file twice', async () => {
    const body = { vouchers: [await v('ZV1', 100, 100), await v('ZV2', 40, 40)] };
    const first = await call(maker, 'post', '/api/accounting/journal-entries/import').send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.imported).toBe(2);
    const { rows } = await pool.query(`SELECT status, created_by FROM journal_entries WHERE company_id = $1 AND reference_type = 'import'`, [co.companyId]);
    expect(rows.every(r => r.status === 'draft' && r.created_by === maker.userId)).toBe(true);
    const again = await call(maker, 'post', '/api/accounting/journal-entries/import').send(body);
    expect(again.status).toBe(409);
  });
});

describe('asset custodian and cost centre category', () => {
  it('a custodian from another company is refused', async () => {
    const { rows: [other] } = await pool.query(`SELECT id FROM employees WHERE company_id IS DISTINCT FROM $1 LIMIT 1`, [co.companyId]);
    const res = await call(fm, 'post', '/api/fixed-assets').send({ asset_code: `${PREFIX}-A1`, name: 'ZZ lathe', category: 'Machinery',
      purchase_date: '2026-04-01', purchase_cost: 1000, useful_life_years: 5, custodian_employee_id: other.id, entry_mode: 'none' });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    const { rows } = await pool.query(`SELECT 1 FROM fixed_assets WHERE asset_code = $1`, [`${PREFIX}-A1`]);
    expect(rows).toHaveLength(0);
  });
  it('a cost centre keeps its category and department', async () => {
    const res = await call(fm, 'post', '/api/finance/cost-centers').send({ code: `${PREFIX}CC`, name: 'ZZ plant', category: 'Departments', department: 'Production' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect([res.body.category, res.body.department]).toEqual(['Departments', 'Production']);
  });
});

describe('e-invoice recorded from the portal', () => {
  it('rejects a malformed IRN and saves a real one once', async () => {
    const { rows: [inv] } = await pool.query(
      `INSERT INTO invoices (invoice_number, party_name, invoice_date, due_date, subtotal, tax_amount, total_amount, balance, status, company_id, currency, exchange_rate)
       VALUES ($1, 'ZZ Buyer', CURRENT_DATE, CURRENT_DATE + 30, 100, 18, 118, 118, 'sent', $2, 'INR', 1) RETURNING id`, [`${PREFIX}-I1`, co.companyId]);
    expect((await call(fm, 'post', '/api/gst/e-invoice/record').send({ invoice_id: inv.id, irn: 'abc', ack_no: '1', ack_date: '2026-11-27' })).status).toBe(422);
    const irn = 'a'.repeat(64);
    const ok = await call(fm, 'post', '/api/gst/e-invoice/record').send({ invoice_id: inv.id, irn, ack_no: '112410000001', ack_date: '2026-11-27' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.irn).toBe(irn);
    expect((await call(fm, 'post', '/api/gst/e-invoice/record').send({ invoice_id: inv.id, irn, ack_no: '2', ack_date: '2026-11-27' })).status).toBe(409);
  });
});
