/**
 * Finance review of 2 Dec 26, against the real database (test DB only).
 *
 *  — Finance settings are their own permission (finance_settings): the finance
 *    manager and the accounts executive can read them but not change them; the
 *    super admin can, and grants it from "Who can do what in Finance".
 *  — /finance/access: everyone in Finance reads the matrix, only the super admin
 *    changes it, and the super admin row cannot be changed.
 *  — A manual journal with an income / expense line must name its department;
 *    posting tags the line with that department's cost centre (created on first
 *    use), and documents with no department fall back to "General".
 *  — The Executive tab's cash / receivables / payables are the Balance Sheet's.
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
const { default: accountingRoutes }  = await import('../modules/finance/accounting.routes.js');
const { default: settingsRoutes }    = await import('../modules/admin/settings-status.routes.js');
const { default: accessRoutes }      = await import('../modules/finance/financeAccess.routes.js');
const { default: dashboardRoutes }   = await import('../modules/dashboard/dashboard.routes.js');
const { computeBalanceSheet }        = await import('../modules/finance/services/balanceSheet.service.js');

const app = buildApp(
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
  ['/api/settings', verifyToken, settingsRoutes],
  ['/api/finance/access', verifyToken, requireCompanyScope, accessRoutes],
  ['/api/dashboard', verifyToken, requireCompanyScope, dashboardRoutes],
);

const PREFIX = 'ZZFR02';
let co, owner, fm, exec;
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const acc = async (code) => (await pool.query(
  `SELECT id FROM chart_of_accounts WHERE code = $1 AND is_active ORDER BY company_id NULLS FIRST LIMIT 1`, [code])).rows[0].id;
const today = new Date().toISOString().slice(0, 10);

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE company_id = $1`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM cost_centers WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co    = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);
  owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
  fm    = await addUser(pool, co, { label: 'fm', roleCode: 'finance_manager' });
  exec  = await addUser(pool, co, { label: 'exec', roleCode: 'accounts_exec' });
});

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('Finance settings belong to the super admin', () => {
  it('the finance team can read them but not change them; the super admin can', async () => {
    for (const who of [fm, exec]) {
      expect((await call(who, 'get', '/api/settings/finance')).status).toBe(200);
      expect((await call(who, 'post', '/api/settings/finance').send({ require_narration: true })).status).toBe(403);
      expect((await call(who, 'post', '/api/settings/tax_compliance').send({ tds_payment_due_day: 7 })).status).toBe(403);
    }
    expect((await call(owner, 'post', '/api/settings/finance').send({ require_narration: false })).status).toBe(200);
  });
});

describe('Who can do what in Finance', () => {
  it('Finance reads the matrix; only the super admin changes it; the super admin row is fixed', async () => {
    const r = await call(fm, 'get', '/api/finance/access');
    expect(r.status).toBe(200);
    expect(r.body.can_manage).toBe(false);
    expect(r.body.modules.map(m => m.key)).toEqual(['finance', 'finance_settings']);
    const execRow = r.body.roles.find(x => x.code === 'accounts_exec');
    expect(execRow.perms.finance).toMatchObject({ view: true, add: true, edit: true, delete: true, approve: false });
    expect(execRow.perms.finance_settings).toMatchObject({ view: true, edit: false });

    expect((await call(fm, 'put', '/api/finance/access').send({ role_code: 'accounts_exec', module: 'finance_settings', perms: { view: true, edit: true } })).status).toBe(403);
    expect((await call(owner, 'put', '/api/finance/access').send({ role_code: 'super_admin', module: 'finance', perms: { view: false } })).status).toBe(409);
    // A no-op write by the owner (same values) is accepted and echoes the row.
    const ok = await call(owner, 'put', '/api/finance/access').send({ role_code: 'accounts_exec', module: 'finance_settings', perms: { view: true } });
    expect(ok.status).toBe(200);
    expect(ok.body.perms).toMatchObject({ view: true, edit: false, delete: false });
  });
});

describe('every income / expense line carries a department', () => {
  let expense, accrual;
  beforeAll(async () => { expense = await acc('5023'); accrual = await acc('2040'); });
  const lines = (amt) => [
    { account_id: expense, debit: amt, credit: 0, narration: 'stationery' },
    { account_id: accrual, debit: 0, credit: amt, narration: 'owed' },
  ];

  it('a manual journal with an expense line and no department is refused', async () => {
    const r = await call(exec, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: `${PREFIX} none`, lines: lines(10) });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('DEPARTMENT_REQUIRED');
  });

  it('naming a department creates its cost centre once and tags the posted line', async () => {
    const a = await call(exec, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: `${PREFIX} it`, department: 'ZZ Review Dept', lines: lines(25) });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.cost_center_id).toBeTruthy();
    const b = await call(exec, 'post', '/api/accounting/journal-entries').send({ entry_date: today, description: `${PREFIX} it 2`, department: 'zz review dept', lines: lines(5) });
    expect(b.body.cost_center_id).toBe(a.body.cost_center_id);   // same department → same cost centre
    expect((await call(fm, 'post', `/api/accounting/journal-entries/${a.body.id}/post`)).status).toBe(200);
    const { rows } = await pool.query(
      `SELECT jl.cost_center_id, c.account_type FROM journal_lines jl JOIN chart_of_accounts c ON c.id = jl.account_id WHERE jl.entry_id = $1 ORDER BY jl.debit DESC`, [a.body.id]);
    expect(rows[0].cost_center_id).toBe(a.body.cost_center_id);  // the expense line
    expect(rows[1].cost_center_id).toBeNull();                    // the balance-sheet line is never tagged
    const { rows: [cc] } = await pool.query(`SELECT code, department FROM cost_centers WHERE id = $1`, [a.body.cost_center_id]);
    expect(cc).toMatchObject({ code: 'DEPT-ZZREVIEWDEPT', department: 'ZZ Review Dept' });
  });

  it('a posting with no department of its own falls back to General', async () => {
    const { rows: [je] } = await pool.query(
      `INSERT INTO journal_entries (entry_number, entry_date, entry_type, description, status, company_id)
       VALUES ($1, $2, 'Journal', $3, 'draft', $4) RETURNING id`, [`${PREFIX}-${Date.now()}`, today, `${PREFIX} auto`, co.companyId]);
    await pool.query(`INSERT INTO journal_lines (entry_id, account_id, debit, credit, company_id) VALUES ($1, $2, 7, 0, $3), ($1, $4, 0, 7, $3)`,
      [je.id, expense, co.companyId, accrual]);
    const { default: journalRepo } = await import('../modules/finance/repositories/journal.repository.js');
    const client = await pool.connect();
    try { await journalRepo.postEntry(client, je.id); } finally { client.release(); }
    const { rows: [l] } = await pool.query(
      `SELECT cc.code FROM journal_lines jl JOIN cost_centers cc ON cc.id = jl.cost_center_id WHERE jl.entry_id = $1`, [je.id]);
    expect(l.code).toBe('DEPT-GENERAL');
  });
});

describe('the Executive tab reads the books', () => {
  it('cash, receivables and payables equal the Balance Sheet', async () => {
    const r = await call(owner, 'get', '/api/dashboard/cfo');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const bs = await computeBalanceSheet(pool, { asOfDate: today, companyId: co.companyId });
    const sum = (rows, pred) => rows.filter(pred).reduce((t, a) => t + (Number(a.balance) || 0), 0);
    expect(r.body.kpis.cashBalance).toBeCloseTo(sum(bs.current_assets, a => ['cash', 'bank'].includes(String(a.sub_type || '').toLowerCase()) || a.code === '1001'), 2);
    expect(r.body.kpis.ar).toBeCloseTo(sum(bs.current_assets, a => a.code === '1010'), 2);
    expect(r.body.kpis.ap).toBeCloseTo(sum(bs.current_liabilities, a => a.code === '2001'), 2);
  });
});
