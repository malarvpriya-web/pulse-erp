/**
 * Finance Dashboard fixes of 30 Nov 26, against the real database (test DB only).
 *
 *  —  a supplier bill with no linked supplier party still counts in AP and the
 *     Payables ageing (an inner join to parties used to drop it).
 *  —  /finance/dashboard/charts follows the ?from/?to window the page picks,
 *     and its expense breakdown is ledger accounts that add up to the
 *     dashboard's Expenses figure for the same window.
 *  —  /finance/dashboard counts journals waiting for a checker as approvals,
 *     and says where the cash figure came from.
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
const { default: financeRoutes }    = await import('../modules/finance/routes/finance.routes.js');
const { default: accountingRoutes } = await import('../modules/finance/accounting.routes.js');

const app = buildApp(
  ['/api/finance', verifyToken, requireCompanyScope, financeRoutes],
  ['/api/accounting', verifyToken, requireCompanyScope, accountingRoutes],
);

const PREFIX = 'ZZFD30';
let co, owner, maker;
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);
const acc = async (where) => (await pool.query(
  `SELECT id FROM chart_of_accounts WHERE ${where} AND is_active ORDER BY company_id NULLS FIRST, code LIMIT 1`)).rows[0].id;
const today = new Date().toISOString().slice(0, 10);
const monthStart = `${today.slice(0, 7)}-01`;

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM audit_logs WHERE company_id = $1 AND reference_type = 'journal_entry'`);
  await q(`DELETE FROM journal_lines WHERE entry_id IN (SELECT id FROM journal_entries WHERE company_id = $1)`);
  await q(`DELETE FROM journal_entries WHERE company_id = $1`);
  await q(`DELETE FROM bills WHERE company_id = $1`);
  await q(`DELETE FROM cost_centers WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co    = await createIsolatedCompany(pool, PREFIX);
  await paymentApprovalOff(pool, co.companyId);   // Daily Payment Request gate is tested in its own suite
  owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
  maker = await addUser(pool, co, { label: 'maker', roleCode: 'finance' });
});

afterAll(async () => {
  if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); }
});

describe('AP keeps bills that have no supplier party', () => {
  // 2 Dec 26 (Payables): only an APPROVED bill is a payable — it is the one in
  // the ledger. The supplier-less bill is approved here; a pending bill counts
  // as awaiting approval but not in AP.
  it('an overdue bill without supplier_id is in accounts payable and the 90+ bucket', async () => {
    await pool.query(
      `INSERT INTO bills (bill_number, company_id, party_name, total_amount, paid_amount, balance,
                          bill_date, due_date, status, approval_status)
       VALUES ($1, $2, NULL, 12000, 0, 12000, CURRENT_DATE - 200, CURRENT_DATE - 180, 'approved', 'approved'),
              ($3, $2, NULL, 5000, 0, 5000, CURRENT_DATE - 200, CURRENT_DATE - 180, 'pending', 'Pending')`,
      [`${PREFIX}-B1`, co.companyId, `${PREFIX}-B2`]);
    const res = await call(owner, 'get', '/api/finance/dashboard');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.accounts_payable).toBe(12000);
    expect(res.body.apAging.find(b => b.bucket === '90+ days').amount).toBe(12000);
    expect(res.body.pending_bill_approvals).toBe(1);
  });
  it('the supplier outstanding report names it "Supplier not set"', async () => {
    const res = await call(owner, 'get', '/api/finance/reports/supplier-outstanding');
    expect(res.status).toBe(200);
    expect(res.body.rows.map(r => r.supplier_name)).toContain('Supplier not set');
  });
});

describe('dashboard and charts follow the chosen window', () => {
  it('a posted expense this month shows in the breakdown and matches Expenses', async () => {
    const [exp, cash] = [await acc(`LOWER(account_type) = 'expense' AND COALESCE(LOWER(sub_type),'') NOT IN ('cogs','depreciation','finance','tax')`), await acc(`code = '1001'`)];
    const je = await call(owner, 'post', '/api/accounting/journal-entries').send({
      entry_date: today, description: `${PREFIX} expense`, department: 'General',   // a manual journal names its department (2 Dec 26)
      lines: [{ account_id: exp, debit: 700, credit: 0 }, { account_id: cash, debit: 0, credit: 700 }],
    });
    expect(je.status, JSON.stringify(je.body)).toBe(201);
    const posted = await call(owner, 'post', `/api/accounting/journal-entries/${je.body.id}/post`);
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);

    const dash = await call(owner, 'get', `/api/finance/dashboard?fyStart=${monthStart}&fyEnd=${today}`);
    const charts = await call(owner, 'get', `/api/finance/dashboard/charts?from=${monthStart}&to=${today}`);
    expect(charts.status, JSON.stringify(charts.body)).toBe(200);
    expect(dash.body.monthly_expenses).toBe(700);
    const breakdownTotal = charts.body.expenseBreakdown.reduce((s, r) => s + r.value, 0);
    expect(breakdownTotal).toBe(700);
    expect(charts.body.breakdown_window).toEqual({ from: monthStart, to: today });
    // A one-month window still charts six months, ending this month.
    expect(charts.body.revenueExpenses).toHaveLength(6);
    expect(charts.body.cashFlow).toHaveLength(6);
  });
  it('a window entirely before the expense leaves the breakdown empty', async () => {
    const res = await call(owner, 'get', '/api/finance/dashboard/charts?from=2020-01-01&to=2020-01-31');
    expect(res.status).toBe(200);
    expect(res.body.expenseBreakdown).toEqual([]);
  });
  it('a future window is clamped to today', async () => {
    const res = await call(owner, 'get', `/api/finance/dashboard/charts?from=${monthStart}&to=2099-12-31`);
    expect(res.status).toBe(200);
    expect(res.body.breakdown_window.to).toBe(today);
  });
});

describe('approvals and cash source', () => {
  it('a draft journal waiting for a checker is a pending approval', async () => {
    const [exp, cash] = [await acc(`LOWER(account_type) = 'expense'`), await acc(`code = '1001'`)];
    const je = await call(maker, 'post', '/api/accounting/journal-entries').send({
      entry_date: today, description: `${PREFIX} draft`, department: 'General',
      lines: [{ account_id: exp, debit: 5, credit: 0 }, { account_id: cash, debit: 0, credit: 5 }],
    });
    expect(je.status, JSON.stringify(je.body)).toBe(201);
    const res = await call(owner, 'get', '/api/finance/dashboard');
    expect(res.body.pending_journal_posts).toBe(1);
    expect(res.body.pending_approvals).toBe(res.body.pending_bill_approvals + 1);
  });
  // 2 Dec 26 (Finance review): cash is THE BOOKS. This company has no bank
  // account, but its journals above moved 1001 Cash & Bank, so the dashboard
  // shows that ledger balance — the same figure as the Balance Sheet — instead
  // of "none". "none" now means no bank account AND no cash posting at all.
  it('with no bank account but cash postings, cash comes from the ledger', async () => {
    const res = await call(owner, 'get', '/api/finance/dashboard');
    expect(res.body.active_bank_accounts).toBe(0);
    expect(res.body.cash_source).toBe('ledger');
    const { rows: [l] } = await pool.query(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float AS bal FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id JOIN chart_of_accounts c ON c.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND je.deleted_at IS NULL AND je.entry_date <= CURRENT_DATE
          AND (c.code = '1001' OR LOWER(COALESCE(c.sub_type, '')) IN ('cash', 'bank'))`, [co.companyId]);
    expect(res.body.cash_balance).toBeCloseTo(l.bal, 2);
  });
});

describe('cost centres reach the ledger, and the dashboard filters on them (1 Dec 26)', () => {
  let ccId, expAcc, cashAcc;
  beforeAll(async () => {
    ccId = (await pool.query(
      `INSERT INTO cost_centers (company_id, code, name, department) VALUES ($1, $2, $3, 'Assembly') RETURNING id`,
      [co.companyId, `${PREFIX}-CC1`, `${PREFIX} Line One`])).rows[0].id;
    expAcc  = await acc(`LOWER(account_type) = 'expense' AND COALESCE(LOWER(sub_type),'') NOT IN ('cogs','depreciation','finance','tax')`);
    cashAcc = await acc(`code = '1001'`);
  });
  const voucher = (lines) => call(owner, 'post', '/api/accounting/journal-entries').send({
    entry_date: today, description: `${PREFIX} cc voucher`, lines,
  });

  it('a voucher line saves cost_center_id, and a typed code is matched to the centre', async () => {
    const byId = await voucher([
      { account_id: expAcc, debit: 300, credit: 0, cost_center_id: ccId },
      { account_id: cashAcc, debit: 0, credit: 300 },
    ]);
    expect(byId.status, JSON.stringify(byId.body)).toBe(201);
    expect((await call(owner, 'post', `/api/accounting/journal-entries/${byId.body.id}/post`)).status).toBe(200);
    const byText = await voucher([
      { account_id: expAcc, debit: 50, credit: 0, cost_centre: `${PREFIX}-CC1` },
      { account_id: cashAcc, debit: 0, credit: 50 },
    ]);
    expect(byText.status, JSON.stringify(byText.body)).toBe(201);
    expect((await call(owner, 'post', `/api/accounting/journal-entries/${byText.body.id}/post`)).status).toBe(200);
    const { rows } = await pool.query(
      `SELECT jl.cost_center_id, jl.cost_centre FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND jl.debit IN (300, 50) ORDER BY jl.debit DESC`, [co.companyId]);
    expect(rows.map(r => r.cost_center_id)).toEqual([ccId, ccId]);
    expect(rows[0].cost_centre).toBe(`${PREFIX} Line One`);
  });

  it("another company's cost centre is refused with 422", async () => {
    const res = await voucher([
      { account_id: expAcc, debit: 1, credit: 0, cost_center_id: 999999999 },
      { account_id: cashAcc, debit: 0, credit: 1 },
    ]);
    expect(res.status).toBe(422);
  });

  it('cost centre and department filters narrow expenses; unfiltered keeps everything', async () => {
    const q = `fyStart=${monthStart}&fyEnd=${today}`;
    const all  = await call(owner, 'get', `/api/finance/dashboard?${q}`);
    const byCc = await call(owner, 'get', `/api/finance/dashboard?${q}&cost_center_id=${ccId}`);
    const byDept = await call(owner, 'get', `/api/finance/dashboard?${q}&department=assembly`);
    const noDept = await call(owner, 'get', `/api/finance/dashboard?${q}&department=Nowhere`);
    expect(all.body.monthly_expenses).toBe(1050);
    expect(byCc.body.monthly_expenses).toBe(350);
    expect(byCc.body.dims_applied).toBe(true);
    expect(byDept.body.monthly_expenses).toBe(350);
    expect(noDept.body.monthly_expenses).toBe(0);
    // Balances are company-wide whatever the filter.
    expect(byCc.body.accounts_payable).toBe(all.body.accounts_payable);
    const charts = await call(owner, 'get', `/api/finance/dashboard/charts?from=${monthStart}&to=${today}&cost_center_id=${ccId}`);
    expect(charts.body.expenseBreakdown.reduce((t, r) => t + r.value, 0)).toBe(350);
  });

  it('the filter options list the cost centre and its department', async () => {
    const res = await call(owner, 'get', '/api/finance/dashboard/filters');
    expect(res.status).toBe(200);
    expect(res.body.cost_centers.map(c => c.id)).toContain(ccId);
    expect(res.body.departments).toContain('Assembly');
  });
});

describe('insights and open items (1 Dec 26)', () => {
  it('compares with the window the page asks for, and lists close blockers', async () => {
    const res = await call(owner, 'get',
      `/api/finance/dashboard/insights?from=${monthStart}&to=${today}&prev_from=2020-01-01&prev_to=2020-01-31`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.previous).toMatchObject({ from: '2020-01-01', to: '2020-01-31', revenue: 0, expenses: 0 });
    expect(res.body.close.draft_journals).toBe(1);   // the maker's unposted draft
    expect(res.body.banks).toEqual([]);
  });
  it('without a comparison window it uses the months just before', async () => {
    const res = await call(owner, 'get', `/api/finance/dashboard/insights?from=${monthStart}&to=${today}`);
    const d = new Date(`${monthStart}T00:00:00`); d.setMonth(d.getMonth() - 1);
    expect(res.body.previous.from.slice(0, 7)).toBe(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  });
  it('open AP items include the bill with no supplier, in the 90+ bucket', async () => {
    const res = await call(owner, 'get', '/api/finance/dashboard/open-items?side=ap');
    expect(res.status).toBe(200);
    const bill = res.body.items.find(i => i.number === `${PREFIX}-B1`);
    expect(bill).toMatchObject({ party: 'Supplier not set', bucket: '90+ days', balance: 12000 });
    expect(bill.days_overdue).toBeGreaterThan(90);
  });
});
