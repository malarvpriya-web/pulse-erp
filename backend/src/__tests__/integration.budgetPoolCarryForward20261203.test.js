/**
 * Budget profit pool and year-end carry-forward (3 Dec 26), real database (test DB only).
 *
 *  — the pool is last year's profit × the share %; only the super admin sets it;
 *    approved budgets count against it, drafts are shown as "proposed".
 *  — at year end unused money lapses; the super admin may carry an ongoing
 *    project (up to the unused amount) into next year, where it shows as
 *    carried_in and is added to what the department may spend. Finance
 *    managers can look but not approve. A cancelled carry-forward disappears.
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

const { default: pool }        = await import('../config/db.js');
const { verifyToken }          = await import('../middlewares/auth.middleware.js');
const { requireCompanyScope }  = await import('../shared/scope.js');
const { buildApp }             = await import('./helpers/testApp.js');
const { createIsolatedCompany, dropIsolatedCompany, leftoverCompanies, addUser } = await import('./helpers/isolatedCompany.js');
const { default: budgetRoutes } = await import('../modules/finance/budget.routes.js');

const app = buildApp(['/api/budgets', verifyToken, requireCompanyScope, budgetRoutes]);
const PREFIX = 'ZZBP03';
const FY = '2030-2031', NEXT = '2031-2032';
let co, owner, fm, budgetId;
const call = (who, method, path) => request(app)[method](path).set('Authorization', `Bearer ${who.token()}`);

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM budget_carry_forwards WHERE company_id = $1`);
  await q(`DELETE FROM budget_line_items WHERE budget_id IN (SELECT id FROM budgets WHERE company_id = $1)`);
  await q(`DELETE FROM budgets WHERE company_id = $1`);
  await q(`DELETE FROM company_settings WHERE company_id = $1`);
  await q(`DELETE FROM audit_logs WHERE company_id = $1`);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  owner = await addUser(pool, co, { label: 'owner', roleCode: 'super_admin' });
  fm    = await addUser(pool, co, { label: 'fm', roleCode: 'finance_manager' });
  const { rows: [b] } = await pool.query(
    `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id, approved_at)
     VALUES ('ZZ Assembly FY 30-31', $1, 'ZZ Assembly', 'annual', 100000, 'approved', $2, NOW()) RETURNING id`, [FY, co.companyId]);
  budgetId = b.id;
  await pool.query(
    `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id)
     VALUES ('ZZ Draft', $1, 'ZZ Other', 'annual', 5000, 'draft', $2)`, [FY, co.companyId]);
});

afterAll(async () => { if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); } });

describe('spending plan and growth fund (option 1, 3 Dec 26)', () => {
  it('only the super admin sets it; spending limit = planned sales − target profit; growth fund = profit × share', async () => {
    expect((await call(fm, 'put', '/api/budgets/pool').send({ financial_year: FY, pct: 50 })).status).toBe(403);
    const bad = await call(owner, 'put', '/api/budgets/pool').send({ financial_year: FY, pct: 150 });
    expect(bad.status).toBe(422);
    const ok = await call(owner, 'put', '/api/budgets/pool').send({ financial_year: FY, pct: 25, profit_override: 1000000, planned_revenue: 2000000, target_profit_pct: 20 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      planned_revenue: 2000000, planned_revenue_source: 'entered', target_profit_pct: 20, target_profit: 400000,
      spending_limit: 1600000, approved: 100000, proposed: 5000, left: 1500000, department_pct_max: 80,
      pct: 25, profit_used: 1000000, profit_source: 'entered', growth_fund: 250000,
    });
    const read = await call(fm, 'get', `/api/budgets/pool?financial_year=${FY}`);
    expect(read.status).toBe(200);
    expect(read.body.can_edit).toBe(false);
    expect(read.body.spending_limit).toBe(1600000);
  });
});

describe('year end and carry forward', () => {
  it('shows the unused amount; a finance manager cannot carry anything', async () => {
    const y = await call(fm, 'get', `/api/budgets/${budgetId}/year-end`);
    expect(y.status, JSON.stringify(y.body)).toBe(200);
    expect(y.body).toMatchObject({ unused: 100000, project_room: 100000, next_financial_year: NEXT, can_approve: false });
    const r = await call(fm, 'post', `/api/budgets/${budgetId}/carry-forward`).send({ items: [{ kind: 'project', description: 'Line upgrade', amount: 10 }] });
    expect(r.status).toBe(403);
  });

  it('the super admin carries a project; more than the unused amount is refused', async () => {
    const ok = await call(owner, 'post', `/api/budgets/${budgetId}/carry-forward`).send({ items: [{ kind: 'project', description: 'Line upgrade', amount: 40000 }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.project_room).toBe(60000);
    expect(ok.body.carried).toHaveLength(1);
    const tooMuch = await call(owner, 'post', `/api/budgets/${budgetId}/carry-forward`).send({ items: [{ kind: 'project', description: 'More', amount: 70000 }] });
    expect(tooMuch.status).toBe(422);
  });

  it("next year's budget shows it as carried forward and adds it to what is available", async () => {
    await pool.query(
      `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id, approved_at)
       VALUES ('ZZ Assembly FY 31-32', $1, 'ZZ Assembly', 'annual', 50000, 'approved', $2, NOW())`, [NEXT, co.companyId]);
    const r = await call(fm, 'get', `/api/budgets?financial_year=${NEXT}`);
    expect(r.status).toBe(200);
    const b = r.body.budgets.find(x => x.department === 'ZZ Assembly');
    expect(b.carried_in).toBe(40000);
    expect(b.available).toBe(90000);
    expect(b.carried_items[0]).toMatchObject({ kind: 'project', description: 'Line upgrade' });
  });

  it('a cancelled carry-forward no longer counts', async () => {
    const y = await call(owner, 'get', `/api/budgets/${budgetId}/year-end`);
    const id = y.body.carried[0].id;
    expect((await call(fm, 'delete', `/api/budgets/carry-forward/${id}`)).status).toBe(403);
    expect((await call(owner, 'delete', `/api/budgets/carry-forward/${id}`)).status).toBe(200);
    const r = await call(fm, 'get', `/api/budgets?financial_year=${NEXT}`);
    expect(r.body.budgets.find(x => x.department === 'ZZ Assembly').carried_in).toBe(0);
  });
});

describe('each department gets its share of planned sales, and stays within it', () => {
  it('department shares cannot add up to more than 100 − target profit %', async () => {
    const r = await call(owner, 'put', '/api/budgets/pool').send({ financial_year: FY, departments: { 'ZZ Assembly': 60, 'ZZ Other': 30 } });
    expect(r.status).toBe(422);   // 90 % > 80 %
  });

  it('5 % of ₹10,00,000 planned sales is ₹50,000 for the department', async () => {
    const r = await call(owner, 'put', '/api/budgets/pool').send({ financial_year: FY, planned_revenue: 1000000, departments: { 'ZZ Assembly': 5 } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.split_set).toBe(true);
    const d = r.body.departments.find(x => x.department === 'ZZ Assembly');
    expect(d).toMatchObject({ pct: 5, allocation: 50000, allowed: 50000, approved: 100000, left: -50000, over: true });
    expect(r.body.unassigned_pct).toBe(75);   // 80 % may be shared out, 5 % is
  });

  it('a budget above the department share cannot be submitted', async () => {
    const { rows: [nb] } = await pool.query(
      `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id)
       VALUES ('ZZ Assembly top-up', $1, 'ZZ Assembly', 'annual', 1000, 'draft', $2) RETURNING id`, [FY, co.companyId]);
    const r = await call(fm, 'post', `/api/budgets/${nb.id}/submit`);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('OVER_ALLOCATION');
    // A department with no share at all is refused too, with its own message.
    const other = await pool.query(`SELECT id FROM budgets WHERE company_id = $1 AND department = 'ZZ Other'`, [co.companyId]);
    const o = await call(fm, 'post', `/api/budgets/${other.rows[0].id}/submit`);
    expect(o.status).toBe(422);
    expect(o.body.error).toMatch(/no share of planned sales/);
  });

  it('an overspend can only be taken off when there is one', async () => {
    const r = await call(owner, 'post', `/api/budgets/${budgetId}/carry-forward`).send({ items: [{ kind: 'overspend', amount: 100 }] });
    expect(r.status).toBe(422);
  });
});
