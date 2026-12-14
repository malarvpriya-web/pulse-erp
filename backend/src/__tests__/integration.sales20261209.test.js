/**
 * Sales fix-all (09 Dec 26).
 *
 *   · a quotation's status cannot be set by hand to a workflow status, and
 *     rejecting needs a reason (kept on the quotation);
 *   · one order cannot be read across companies; lines change only on a draft;
 *     a confirmed order changes only its delivery date / notes / campaign;
 *   · a quotation approval accepts only approve / reject, once, never one's own,
 *     and refusing needs a reason;
 *   · the "next number" preview does not use up a number;
 *   · a cancelled order takes its commission back;
 *   · the Targets headline is the company target when one is set (no double count);
 *   · subscriptions can be edited and resumed without a new bill;
 *   · commission = the yearly incentive on target achieved (owner): Sales shows
 *     the same report Payroll pays from; confirming an order no longer writes a
 *     per-order commission entry; the old plans / payouts take no new writes.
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
const { default: salesRoutes }    = await import('../modules/sales/routes/sales.routes.js');
const { default: pricingRoutes }  = await import('../modules/sales/routes/pricing.routes.js');
const { default: commissionRoutes } = await import('../modules/sales/routes/commission.routes.js');

const app = buildApp(
  ['/api/sales', verifyToken, requireCompanyScope, salesRoutes],
  ['/api/pricing', verifyToken, requireCompanyScope, pricingRoutes],
  ['/api/commissions', verifyToken, requireCompanyScope, commissionRoutes],
);

const PREFIX = 'ZZSAL';
let co; let other;
const call = (c, method, path) => request(app)[method](path).set('Authorization', `Bearer ${c.token()}`);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const tag = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

async function sweep(companyId) {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM commission_entries WHERE company_id = $1`);
  await q(`DELETE FROM payroll_statutory_rules WHERE company_id = $1`);
  await q(`DELETE FROM permissions WHERE user_id IN (SELECT id FROM users WHERE company_id = $1)`);
  await q(`DELETE FROM discount_approvals WHERE company_id = $1`);
  await q(`DELETE FROM quotation_items WHERE quotation_id IN (SELECT id FROM quotations WHERE company_id = $1)`);
  await q(`DELETE FROM sales_order_items WHERE order_id IN (SELECT id FROM sales_orders WHERE company_id = $1)`);
  await q(`DELETE FROM sales_orders WHERE company_id = $1`);
  await q(`DELETE FROM quotations WHERE company_id = $1`);
  await q(`DELETE FROM sales_targets WHERE company_id = $1`);
  await q(`DELETE FROM subscriptions WHERE company_id = $1`);
  await q(`DELETE FROM parties WHERE company_id = $1`);
}

async function party(c) {
  return one(`INSERT INTO parties (party_code, party_type, name, company_id, is_active)
              VALUES ($1, 'Customer', $2, $3, true) RETURNING id, name`, [`ZZC-${tag()}`, `ZZ Cust ${tag()}`, c.companyId]);
}
async function order(c, status = 'draft') {
  const p = await party(c);
  return one(`INSERT INTO sales_orders (order_number, company_id, customer_id, customer_name, order_date, order_status, created_by, subtotal, tax_amount, total_amount)
              VALUES ($1, $2, $3, $4, CURRENT_DATE, $5, $6, 1000, 180, 1180) RETURNING *`,
    [`ZZSO-${tag()}`, c.companyId, p.id, p.name, status, c.adminId]);
}
async function quotation(c, status = 'draft') {
  const p = await party(c);
  return one(`INSERT INTO quotations (quotation_number, company_id, customer_id, customer_name, quotation_date, status, created_by, total_amount)
              VALUES ($1, $2, $3, $4, CURRENT_DATE, $5, $6, 1000) RETURNING *`,
    [`ZZQT-${tag()}`, c.companyId, p.id, p.name, status, c.adminId]);
}

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
  other = await createIsolatedCompany(pool, PREFIX);
}, 60000);

afterAll(async () => {
  for (const c of [co, other]) if (c) { await sweep(c.companyId); await dropIsolatedCompany(pool, c.companyId); }
});

describe('Quotation status by hand', () => {
  it('refuses a workflow status and a reasonless reject; keeps the reason', async () => {
    const q = await quotation(co, 'sent');
    expect((await call(co, 'put', `/api/sales/quotations/${q.id}`).send({ status: 'converted' })).status).toBe(400);
    expect((await call(co, 'put', `/api/sales/quotations/${q.id}`).send({ status: 'rejected' })).status).toBe(400);
    const r = await call(co, 'put', `/api/sales/quotations/${q.id}`).send({ status: 'rejected', reject_reason: 'Price too high' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await one(`SELECT status, reject_reason FROM quotations WHERE id = $1`, [q.id]))).toEqual({ status: 'rejected', reject_reason: 'Price too high' });
    // A rejected one is closed: a revision changes it, not a status edit.
    expect((await call(co, 'put', `/api/sales/quotations/${q.id}`).send({ status: 'sent' })).status).toBe(409);
  });
});

describe('Sales orders', () => {
  it('one order cannot be read from another company', async () => {
    const o = await order(co);
    expect((await call(other, 'get', `/api/sales/orders/${o.id}`)).status).toBe(404);
    expect((await call(co, 'get', `/api/sales/orders/${o.id}`)).status).toBe(200);
  });

  it('a draft replaces its lines; a confirmed order cannot', async () => {
    const d = await order(co, 'draft');
    const r = await call(co, 'put', `/api/sales/orders/${d.id}/items`)
      .send({ items: [{ item_description: 'Site visit', quantity: 2, rate: 500, tax_percentage: 18 }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(Number((await one(`SELECT subtotal FROM sales_orders WHERE id = $1`, [d.id])).subtotal)).toBe(1000);
    const c = await order(co, 'confirmed');
    expect((await call(co, 'put', `/api/sales/orders/${c.id}/items`).send({ items: [{ item_description: 'x', quantity: 1, rate: 1 }] })).status).toBe(409);
  });

  it('a confirmed order changes its delivery date but not its total or customer', async () => {
    const c = await order(co, 'confirmed');
    expect((await call(co, 'put', `/api/sales/orders/${c.id}`).send({ total_amount: 1 })).status).toBe(409);
    expect((await call(co, 'put', `/api/sales/orders/${c.id}`).send({ order_status: 'draft' })).status).toBe(409);
    const ok = await call(co, 'put', `/api/sales/orders/${c.id}`).send({ delivery_date: '2027-01-15', notes: 'ZZ' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('cancelling takes the commission back', async () => {
    const c = await order(co, 'confirmed');
    await pool.query(`INSERT INTO commission_entries (company_id, order_id, sale_amount, commission_rate, commission_amount, status)
                      VALUES ($1, $2, 1000, 5, 50, 'pending')`, [co.companyId, c.id]);
    const r = await call(co, 'patch', `/api/sales/orders/${c.id}/cancel`).send({ reason: 'ZZ customer withdrew' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await one(`SELECT status FROM commission_entries WHERE order_id = $1`, [c.id])).status).toBe('clawback');
  });
});

describe('Quotation approvals', () => {
  it('approve / reject only, once, never one\'s own, and refusing needs a reason', async () => {
    const q = await quotation(co);
    const mine = await one(`INSERT INTO discount_approvals (company_id, quotation_id, kind, review_value, status, requested_by, requested_by_user_id)
                            VALUES ($1, $2, 'value', 1000, 'pending', 'me', $3) RETURNING id`, [co.companyId, q.id, co.adminId]);
    expect((await call(co, 'put', `/api/pricing/discount-approvals/${mine.id}`).send({ status: 'approved' })).status).toBe(403);

    const req = await one(`INSERT INTO discount_approvals (company_id, quotation_id, kind, review_value, status, requested_by)
                           VALUES ($1, $2, 'value', 1000, 'pending', 'someone') RETURNING id`, [co.companyId, q.id]);
    expect((await call(co, 'put', `/api/pricing/discount-approvals/${req.id}`).send({ status: 'maybe' })).status).toBe(400);
    expect((await call(co, 'put', `/api/pricing/discount-approvals/${req.id}`).send({ status: 'rejected' })).status).toBe(400);
    const ok = await call(co, 'put', `/api/pricing/discount-approvals/${req.id}`).send({ status: 'approved', reason: 'fine' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.decided_by_user_id).toBe(co.adminId);
    expect((await call(co, 'put', `/api/pricing/discount-approvals/${req.id}`).send({ status: 'approved' })).status).toBe(409);
  });
});

describe('Numbers', () => {
  it('the preview does not use a number up', async () => {
    const a = await call(co, 'get', '/api/sales/orders/next-number');
    const b = await call(co, 'get', '/api/sales/orders/next-number');
    expect(a.status).toBe(200);
    expect(b.body.number).toBe(a.body.number);
  });
});

describe('Targets headline', () => {
  it('is the company target when one is set, not company + personal', async () => {
    const fy = 2031;
    await pool.query(`INSERT INTO sales_targets (company_id, owner_id, period_type, period_year, period_value, target_amount, target_type)
                      VALUES ($1, NULL, 'annual', $2, $2, 500000, 'bu')`, [co.companyId, fy]);
    const emp = await one(`SELECT id FROM employees ORDER BY id LIMIT 1`);
    await pool.query(`INSERT INTO sales_targets (company_id, owner_id, period_type, period_year, period_value, target_amount, target_type)
                      VALUES ($1, $2, 'annual', $3, $3, 150000, 'individual')`, [co.companyId, emp.id, fy]);
    const r = await call(co, 'get', '/api/sales/targets/stats').query({ period_type: 'annual', period_year: fy });
    expect(r.status).toBe(200);
    expect(Number(r.body.total_target)).toBe(500000);
    expect(r.body.headline_is_company_target).toBe(true);
  });
});

describe('Subscriptions', () => {
  it('edit, then pause and resume without a bill', async () => {
    const p = await party(co);
    const s = await one(`INSERT INTO subscriptions (company_id, customer_id, customer_name, plan_name, amount, billing_cycle, status, start_date, next_billing_date, auto_renew)
                         VALUES ($1, $2, $3, 'ZZ plan', 1000, 'monthly', 'active', CURRENT_DATE, CURRENT_DATE + 30, false) RETURNING id`, [co.companyId, p.id, p.name]);
    const e = await call(co, 'put', `/api/sales/subscriptions/${s.id}`).send({ amount: 1200, plan_name: 'ZZ plan 2' });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(Number(e.body.amount)).toBe(1200);
    expect((await call(co, 'patch', `/api/sales/subscriptions/${s.id}/resume`)).status).toBe(409);
    expect((await call(co, 'patch', `/api/sales/subscriptions/${s.id}/pause`)).status).toBe(200);
    const r = await call(co, 'patch', `/api/sales/subscriptions/${s.id}/resume`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('active');
  });
});

describe('Commission on target achieved', () => {
  it('Sales → Commission lists the yearly target holders with their achievement', async () => {
    const fy = 2032;
    const emp = await one(`INSERT INTO employees (office_id, first_name, last_name, company_id, status) VALUES ($1, 'ZZ', 'Seller', $2, 'Active') RETURNING id`,
      [`EMP9${String(Date.now()).slice(-7)}`, co.companyId]);
    await pool.query(`INSERT INTO sales_targets (company_id, owner_id, period_type, period_year, period_value, target_amount, target_type)
                      VALUES ($1, $2, 'annual', $3, $3, 100000, 'individual')`, [co.companyId, emp.id, fy]);
    const r = await call(co, 'get', '/api/sales/commission').query({ fy });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.sees_all).toBe(true);
    expect(r.body.rows.map(x => x.employee_id)).toContain(emp.id);
    await pool.query(`DELETE FROM sales_targets WHERE owner_id = $1`, [emp.id]);
    await pool.query(`DELETE FROM employees WHERE id = $1`, [emp.id]);
  });

  it('confirming an order writes no per-order commission entry', async () => {
    const d = await order(co, 'draft');
    await call(co, 'put', `/api/sales/orders/${d.id}/items`).send({ items: [{ item_description: 'x', quantity: 1, rate: 100 }] });
    await call(co, 'patch', `/api/sales/orders/${d.id}/confirm`);
    expect((await pool.query(`SELECT 1 FROM commission_entries WHERE order_id = $1`, [d.id])).rowCount).toBe(0);
  });

  const VARIABLE_RULE = {
    method: 'variable_pay', salary_basis: 'ctc', pay_month: 4, slabs: [], min_pct: 60, cap_pct: null, target_times_ctc: 40,
    variable_bands: [{ from_ctc: 0, to_ctc: 300000, pct: 0 }, { from_ctc: 300000, to_ctc: 600000, pct: 5 }, { from_ctc: 600000, to_ctc: 900000, pct: 7.5 },
      { from_ctc: 900000, to_ctc: 1200000, pct: 10 }, { from_ctc: 1200000, to_ctc: null, pct: 15 }],
  };

  it('a sales manager / admin saves the commission rules in Sales; the report uses them', async () => {
    const bad = await call(co, 'put', '/api/sales/commission/rules').send({ value: { ...VARIABLE_RULE, variable_bands: [{ from_ctc: 0, to_ctc: 500000, pct: 5 }, { from_ctc: 400000, to_ctc: null, pct: 10 }] } });
    expect(bad.status).toBe(400);
    const r = await call(co, 'put', '/api/sales/commission/rules').send({ value: VARIABLE_RULE });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const g = await call(co, 'get', '/api/sales/commission/rules');
    expect(g.body.can_edit).toBe(true);
    expect(g.body.rule.method).toBe('variable_pay');
    const rep = await call(co, 'get', '/api/sales/commission').query({ fy: 2031 });
    expect(rep.body.method).toBe('variable_pay');
    expect(rep.body.rule_set).toBe(true);
    // Saving again the same day corrects that version, never a second row.
    await call(co, 'put', '/api/sales/commission/rules').send({ value: { ...VARIABLE_RULE, min_pct: 50 } });
    expect((await pool.query(`SELECT 1 FROM payroll_statutory_rules WHERE company_id = $1 AND rule_key = 'incentive.sales'`, [co.companyId])).rowCount).toBe(1);
  });

  it('a salesperson cannot change the commission rules', async () => {
    const seller = await addUser(pool, co, { label: 'seller', roleCode: 'employee' });
    await pool.query(`INSERT INTO permissions (user_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
                      VALUES ($1, 'sales', true, true, true, false, false, false)
                      ON CONFLICT (user_id, module) DO UPDATE SET can_view = true, can_edit = true, can_approve = false`, [seller.userId]);
    const r = await call(seller, 'put', '/api/sales/commission/rules').send({ value: VARIABLE_RULE });
    expect(r.status).toBe(403);
    expect((await call(seller, 'get', '/api/sales/commission/rules')).body.can_edit).toBe(false);
  });

  it('the old per-order plans take no new writes', async () => {
    const r = await call(co, 'post', '/api/commissions/plans').send({ name: 'ZZ plan', plan_type: 'percentage', base_rate_pct: 5 });
    expect(r.status).toBe(410);
    expect(r.body.code).toBe('COMMISSION_ON_TARGET');
    expect((await call(co, 'get', '/api/commissions/plans')).status).toBe(200);
  });
});
