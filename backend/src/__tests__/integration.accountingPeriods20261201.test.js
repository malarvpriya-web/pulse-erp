/**
 * Finance → Accounting, 1 Dec 26, against the real database (test DB only).
 *
 *  —  Cost centre P&L reads 'Revenue' accounts (it compared against 'income'
 *     and was always zero) and counts posted entries only.
 *  —  Monthly periods can be created for a financial year, once.
 *  —  A month closes only with its critical checklist ticked; the tick is
 *     saved on the period; a financial-year period must go through Year-End
 *     Close.
 *  —  Periods are the one lock: closing moves Finance Settings' lock_date to
 *     the end of the closed run, a closed month inside an open year blocks
 *     posting, and Finance Settings can no longer move lock_date itself.
 *  —  Reopen: Finance Manager / Super Admin only, with a reason; a month inside
 *     a closed year cannot be reopened on its own.
 *  —  Standard (shared) chart accounts can be changed by the Super Admin only.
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
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: financeRoutes }    = await import('../modules/finance/routes/finance.routes.js');
const { default: extendedRoutes }   = await import('../modules/finance/routes/extended.routes.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');
const { default: costCenterRoutes } = await import('../modules/finance/costCenters.routes.js');
const { default: settingsRoutes }   = await import('../modules/admin/settings-status.routes.js');
const { assertPeriodOpen }          = await import('../modules/finance/services/postingGuards.js');
const { CRITICAL_MONTH_ITEMS, CRITICAL_YEAR_ITEMS } = await import('../modules/finance/services/periodClose.service.js');

const app = buildApp(
  ['/api/finance/cost-centers', verifyToken, requireCompanyScope, costCenterRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, extendedRoutes],
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
  ['/api/settings', verifyToken, settingsRoutes],
);

const PREFIX = 'ZZAP01';
const FY = 2030; // a year no other data touches
let co, owner, fm, clerk;
const call = (who, method, path, body) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
  return body ? r.send(body) : r;
};
const acc = async (code) => (await pool.query(
  `SELECT id FROM chart_of_accounts WHERE code = $1 AND is_active AND deleted_at IS NULL ORDER BY company_id NULLS FIRST LIMIT 1`, [code])).rows[0].id;
const lockDate = async () => (await pool.query(
  `SELECT settings->>'lock_date' AS d FROM company_settings WHERE company_id = $1 AND module = 'finance'`, [co.companyId])).rows[0]?.d ?? null;
const periodId = async (s, e) => (await pool.query(
  `SELECT id FROM accounting_periods WHERE company_id = $1 AND start_date = $2 AND end_date = $3`, [co.companyId, s, e])).rows[0]?.id;
const tickAll = async (id, items) => { for (const item_id of items) {
  const r = await call(owner, 'put', `/api/finance/periods/${id}/checklist`, { item_id, done: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
} };

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM accounting_periods WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1 AND module = 'finance'`);
  await q(`DELETE FROM cost_centers WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co    = await createIsolatedCompany(pool, PREFIX);
  owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
  fm    = await addUser(pool, co, { label: 'fm',    roleCode: 'finance_manager' });
  clerk = await addUser(pool, co, { label: 'clerk', roleCode: 'finance' });
});

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('Cost centre P&L', () => {
  it('counts a posted Revenue line tagged to the centre, and not a draft', async () => {
    const cc = await call(owner, 'post', '/api/finance/cost-centers', { code: `${PREFIX}CC`, name: 'Sales team' });
    expect(cc.status, JSON.stringify(cc.body)).toBe(201);
    const [cash, sales] = [await acc('1001'), await acc('4001')];
    const mk = async () => call(owner, 'post', '/api/accounting/journal-entries', {
      entry_date: new Date().toISOString().slice(0, 10), description: `${PREFIX} sale`,
      lines: [
        { account_id: cash,  debit: 1000, credit: 0, cost_center_id: cc.body.id },
        { account_id: sales, debit: 0, credit: 1000, cost_center_id: cc.body.id },
      ] });
    const posted = await mk();
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect((await call(owner, 'post', `/api/accounting/journal-entries/${posted.body.id}/post`)).status).toBe(200);
    expect((await mk()).status).toBe(201); // left as a draft

    const pl = await call(owner, 'get', '/api/finance/cost-centers/pl-summary');
    const row = pl.body.cost_centers.find(r => r.id === cc.body.id);
    expect(parseFloat(row.income)).toBe(1000);
    expect(parseFloat(row.net_profit)).toBe(1000);
    const list = await call(owner, 'get', '/api/finance/cost-centers');
    expect(parseFloat(list.body.find(r => r.id === cc.body.id).mtd_net)).toBe(1000);

    const del = await call(owner, 'delete', `/api/finance/cost-centers/${cc.body.id}`);
    expect(del.status).toBe(409);
    // tidy so the period tests below start from an empty ledger
    await pool.query(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`, [co.companyId]);
    await pool.query(`DELETE FROM journal_entries WHERE company_id = $1`, [co.companyId]);
  });
});

describe('Accounting periods', () => {
  it('creates the 12 months of a financial year once', async () => {
    await pool.query(`INSERT INTO accounting_periods (company_id, name, start_date, end_date, status)
                      VALUES ($1, 'FY 2030-31', '${FY}-04-01', '${FY + 1}-03-31', 'open')`, [co.companyId]);
    const first = await call(fm, 'post', '/api/finance/periods/create-monthly', { fy_start_year: FY });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.created).toBe(12);
    expect(first.body.periods.map(p => p.name)).toContain('Mar 2031');
    const again = await call(fm, 'post', '/api/finance/periods/create-monthly', { fy_start_year: FY });
    expect(again.body.created).toBe(0);
  });

  it('refuses to close a month until its critical tasks are ticked', async () => {
    const apr = await periodId(`${FY}-04-01`, `${FY}-04-30`);
    const early = await call(fm, 'post', `/api/finance/periods/${apr}/close`);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('CHECKLIST_INCOMPLETE');

    await tickAll(apr, CRITICAL_MONTH_ITEMS);
    const saved = (await pool.query(`SELECT close_checklist FROM accounting_periods WHERE id = $1`, [apr])).rows[0].close_checklist;
    expect(saved.rec_bank.done).toBe(true);
    expect(saved.rec_bank.by).toBeTruthy();

    const ok = await call(fm, 'post', `/api/finance/periods/${apr}/close`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.lock_date).toBe(`${FY}-04-30`);
    expect(await lockDate()).toBe(`${FY}-04-30`);

    const late = await call(owner, 'put', `/api/finance/periods/${apr}/checklist`, { item_id: 'rec_ar', done: false });
    expect(late.status).toBe(409);
  });

  it('a closed month blocks posting although the year is open', async () => {
    await expect(assertPeriodOpen(pool, co.companyId, `${FY}-04-15`)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await expect(assertPeriodOpen(pool, co.companyId, `${FY}-05-15`)).resolves.toBeUndefined();
  });

  it('Finance Settings cannot move the lock date', async () => {
    const r = await call(owner, 'post', '/api/settings/finance', { lock_date: '2099-12-31', require_narration: false });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect(await lockDate()).toBe(`${FY}-04-30`);
  });

  it('a financial-year period is closed only by Year-End Close', async () => {
    const fy = await periodId(`${FY}-04-01`, `${FY + 1}-03-31`);
    const r = await call(fm, 'post', `/api/finance/periods/${fy}/close`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('USE_YEAR_END_CLOSE');
  });

  it('reopen needs the role and a reason, and pulls the lock date back', async () => {
    const apr = await periodId(`${FY}-04-01`, `${FY}-04-30`);
    expect((await call(clerk, 'post', `/api/finance/periods/${apr}/reopen`, { reason: 'wrong accrual' })).status).toBe(403);
    expect((await call(fm, 'post', `/api/finance/periods/${apr}/reopen`, {})).status).toBe(422);
    const ok = await call(fm, 'post', `/api/finance/periods/${apr}/reopen`, { reason: 'wrong accrual' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.reopen_reason).toBe('wrong accrual');
    expect(await lockDate()).toBe('');
  });

  it('Year-End Close needs the year checklist, then closes every period of the year', async () => {
    const early = await call(owner, 'post', '/api/accounting/year-end-close', { financial_year: `${FY}-31` });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('CHECKLIST_INCOMPLETE');

    const fy = await periodId(`${FY}-04-01`, `${FY + 1}-03-31`);
    await tickAll(fy, CRITICAL_YEAR_ITEMS);
    const ok = await call(owner, 'post', '/api/accounting/year-end-close', { financial_year: `${FY}-31` });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const { rows } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open FROM accounting_periods WHERE company_id = $1`, [co.companyId]);
    expect(rows[0].open).toBe(0);
    expect(await lockDate()).toBe(`${FY + 1}-03-31`);

    // a month inside the closed year cannot be reopened on its own
    const may = await periodId(`${FY}-05-01`, `${FY}-05-31`);
    const r = await call(fm, 'post', `/api/finance/periods/${may}/reopen`, { reason: 'late bill' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('OUTER_PERIOD_CLOSED');
  });
});

describe('Standard chart accounts', () => {
  it('only the Super Admin can change a shared account', async () => {
    const cash = await acc('1001');
    const { rows: [a] } = await pool.query(`SELECT * FROM chart_of_accounts WHERE id = $1`, [cash]);
    const denied = await call(fm, 'put', `/api/finance/accounts/${cash}`, { name: a.name, description: a.description, sub_type: 'bank' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('SHARED_TEMPLATE_ACCOUNT');
  });
});
