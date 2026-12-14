/**
 * HR salary calculator (Recruitment → Offer & Onboarding → Salary Calculator, 9 Dec 26):
 *   · one monthly figure (gross / Basic / take-home) gives the owner's sheet split —
 *     Basic 50% of gross, HRA 50% of Basic, the rest the allowance; EL 1.3 days of
 *     gross ÷ 30; bonus 8.33% of Basic;
 *   · Basic never below the chosen minimum wage;
 *   · a take-home figure is met exactly;
 *   · the hike against the last salary;
 *   · the percentages are company settings only HR manager / payroll admin / admin change;
 *   · someone without recruitment or payroll access cannot use it.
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
const { default: offerRoutes }    = await import('../modules/payroll/offerCalculator.routes.js');
const { computeCtc }              = await import('../modules/payroll/salaryProposals.service.js');
const { computePayroll }          = await import('../modules/payroll/payrollEngine.js');
const { default: structureRoutes } = await import('../modules/payroll/salaryStructure.routes.js');

const app = buildApp(['/api/offer-calculator', verifyToken, requireCompanyScope, offerRoutes], ['/api/salary-structures', structureRoutes]);
const PREFIX = 'ZZOFC';
let co;
const call = (c, method, path) => request(app)[method](path).set('Authorization', `Bearer ${c.token()}`);
const sweep = async (id) => {
  await pool.query(`DELETE FROM company_settings WHERE company_id = $1 AND module = 'salary_offer'`, [id]).catch(() => {});
  await pool.query(`DELETE FROM payroll_statutory_rules WHERE company_id = $1`, [id]).catch(() => {});
  await pool.query(`DELETE FROM permissions WHERE user_id IN (SELECT id FROM users WHERE company_id = $1)`, [id]).catch(() => {});
  await pool.query(`DELETE FROM salary_structures WHERE company_id = $1`, [id]).catch(() => {});
};

beforeAll(async () => {
  for (const id of await leftoverCompanies(pool, PREFIX)) { await sweep(id); await dropIsolatedCompany(pool, id); }
  co = await createIsolatedCompany(pool, PREFIX);
}, 60000);
afterAll(async () => { if (co) { await sweep(co.companyId); await dropIsolatedCompany(pool, co.companyId); } });

describe('Salary calculator', () => {
  it('splits a gross as the sheet does and adds EL and bonus', async () => {
    const r = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 60120 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m = r.body.monthly;
    expect([m.basic, m.hra, m.balance, m.gross]).toEqual([30060, 15030, 15030, 60120]);
    expect(m.el).toBe(2605);
    expect(m.bonus).toBe(2504);
    expect(m.take_home).toBe(m.gross - m.employee_pf - m.employee_esi - m.pt);
    // Per year = the contract's own annual figures (what payroll stores); per month = that ÷ 12.
    const a = r.body.annual;
    expect(a.ctc).toBe(a.gross + a.employer_pf + a.employer_esi + a.employer_lwf + a.gratuity + a.el + a.bonus);
    expect(m.ctc).toBe(Math.round(a.ctc / 12));
  });

  it('holds Basic at the minimum wage and meets a take-home exactly', async () => {
    const w = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 25000, skill: 'Skilled' });
    expect(w.body.monthly.basic).toBe(18570);
    expect(w.body.monthly.hra).toBe(6430);
    expect(w.body.monthly.balance).toBe(0);
    const t = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'take_home', amount: 40000 });
    expect(t.body.monthly.take_home).toBeGreaterThanOrEqual(40000);
    expect(t.body.monthly.take_home).toBeLessThan(40010);
  });

  it('works out the hike against the last salary', async () => {
    const r = await call(co, 'post', '/api/offer-calculator/compute')
      .send({ from: 'basic', amount: 30060, current_fixed_annual: 550000, current_variable_annual: 100000, current_take_home_monthly: 40000 });
    const h = r.body.hike;
    expect(h.current_total_annual).toBe(650000);
    expect(h.fixed_pct).toBe(Math.round(((h.new_fixed_annual - 550000) / 550000) * 1000) / 10);
    expect(h.take_home_pct).toBe(Math.round(((r.body.monthly.take_home - 40000) / 40000) * 1000) / 10);
  });

  it('a salesperson gets variable pay and a target from the commission rules', async () => {
    const none = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 60120, is_sales: true });
    expect(none.body.sales.rule_set).toBe(false);
    const rule = { method: 'variable_pay', salary_basis: 'gross', pay_month: 4, slabs: [], min_pct: 60, cap_pct: null, target_times_ctc: 40,
      variable_bands: [{ from_ctc: 0, to_ctc: 600000, pct: 5 }, { from_ctc: 600000, to_ctc: null, pct: 15 }] };
    await pool.query(`INSERT INTO payroll_statutory_rules (company_id, rule_key, effective_from, value, source_reference)
                      VALUES ($1, 'incentive.sales', '2020-04-01', $2::jsonb, 'test')`, [co.companyId, JSON.stringify(rule)]);
    const r = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 60120, is_sales: true });
    const sl = r.body.sales;
    expect(sl.rule_set).toBe(true);
    expect(sl.fixed_for_variable).toBe(60120 * 12);
    expect(sl.variable_pct).toBe(15);
    expect(sl.variable_annual).toBe(Math.round(60120 * 12 * 0.15));
    expect(sl.suggested_target).toBe(Math.round((40 * (60120 * 12 + sl.variable_annual)) / 0.6));
    expect(sl.pays.find((p) => p.pct === 59).amount).toBe(0);
    expect(r.body.hike.new_total_annual).toBe(r.body.annual.ctc + sl.variable_annual);
  });

  it('settings: admin changes them, they apply, bad values are refused', async () => {
    const bad = await call(co, 'put', '/api/offer-calculator/settings').send({ settings: { basic_pct_of_gross: 0 } });
    expect(bad.status).toBe(400);
    const ok = await call(co, 'put', '/api/offer-calculator/settings').send({ settings: { basic_pct_of_gross: 40, include_bonus: false } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const r = await call(co, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 50000 });
    expect(r.body.monthly.basic).toBe(20000);
    expect(r.body.monthly.bonus).toBe(0);
  });

  it('a recruiter can use it but not change the settings; others cannot use it', async () => {
    const rec = await addUser(pool, co, { label: 'recruiter', roleCode: 'employee' });
    await pool.query(`INSERT INTO permissions (user_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
                      VALUES ($1, 'recruitment', true, true, true, false, false, false)
                      ON CONFLICT (user_id, module) DO UPDATE SET can_view = true`, [rec.userId]);
    expect((await call(rec, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 30000 })).status).toBe(200);
    expect((await call(rec, 'get', '/api/offer-calculator/settings')).body.can_edit).toBe(false);
    expect((await call(rec, 'put', '/api/offer-calculator/settings').send({ settings: { bonus_pct: 5 } })).status).toBe(403);
    const plain = await addUser(pool, co, { label: 'plain', roleCode: 'employee' });
    expect((await call(plain, 'post', '/api/offer-calculator/compute').send({ from: 'gross', amount: 30000 })).status).toBe(403);
  });

  it('payroll uses the SAME split: a salary entered in payroll equals the calculator, and payroll pays it', async () => {
    // Saving the settings keeps the company structure "Salary Calculator split" in step and makes it the default.
    expect((await call(co, 'put', '/api/offer-calculator/settings').send({ settings: { basic_pct_of_gross: 50, include_bonus: true } })).status).toBe(200);
    const { rows: [st] } = await pool.query(
      `SELECT id, is_default, components FROM salary_structures WHERE company_id = $1 AND name = 'Salary Calculator split'`, [co.companyId]);
    expect(st?.is_default).toBe(true);
    for (const [from, key, amount, skill] of [['take_home', 'take_home_monthly', 40000, null], ['gross', 'gross_monthly', 25000, 'Skilled'], ['basic', 'basic_monthly', 30060, null]]) {
      const offer = (await call(co, 'post', '/api/offer-calculator/compute').send({ from, amount, skill })).body;
      const pay = await computeCtc({ company_id: co.companyId, effective_from: offer.as_of, [key]: amount, skill });
      expect(pay.structure.id).toBe(st.id);
      expect(pay.breakdown.monthly.components, from).toEqual(offer.payroll_components);
      expect(pay.breakdown.annual.ctc, from).toBe(offer.annual.ctc);
      expect(pay.basic_monthly).toBe(offer.monthly.basic);
      // Payroll pays the stored amounts: gross and Basic match the offer.
      const [y, mo] = offer.as_of.split('-').map(Number);
      const slip = computePayroll({ id: 0, basic_salary: pay.basic_monthly, breakdown: pay.breakdown, state: null },
        { month: mo, year: y, structureComponents: [], lop_days: 0, tds_auto_calculate: false, recoveries: [] });
      expect(slip.gross).toBe(offer.monthly.gross);
      expect(slip.basic).toBe(offer.monthly.basic);
    }
    // An annual CTC entered in payroll lands within the CTC.
    const byCtc = await computeCtc({ company_id: co.companyId, effective_from: '2026-12-01', annual_ctc: 600000 });
    expect(byCtc.breakdown.annual.ctc).toBeLessThanOrEqual(600000);
    expect(byCtc.breakdown.annual.ctc).toBeGreaterThan(599000);
    // The split is changed only in the calculator settings.
    const put = await call(co, 'put', `/api/salary-structures/${st.id}`).send({ components: st.components });
    expect(put.status).toBe(409);
  });
});
