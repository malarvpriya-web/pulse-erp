/**
 * budgetPool.service.js — the year's spending plan (owner decision 3 Dec 26,
 * "option 1": budget everything from planned sales; profit funds growth).
 *
 *   planned sales      the year's expected sales (super admin; default = last
 *                      year's sales from the books)
 *   target profit %    what the company wants to keep (default 15 %)
 *   spending limit     planned sales × (100 − target profit %) — what all the
 *                      departments together may spend: salaries, materials,
 *                      rent, travel, everything
 *   department share   % of planned sales per department (editable); its
 *                      budgets are submitted / approved only up to
 *                      planned sales × share − last year's overspend
 *                      (checkAllocation). Shares may add up to at most
 *                      100 − target profit %.
 *   growth fund        last year's net profit × growth share % — money for new
 *                      machines, expansion, training; shown on its own, it does
 *                      not limit department budgets
 *
 * e.g. planned sales ₹3 Cr, target profit 15 % → spending limit ₹2.55 Cr;
 * Production 45 % → ₹1.35 Cr. Last year's profit ₹50 L × 30 % → growth fund ₹15 L.
 *
 * Settings: company_settings module 'budget_pool' = { years: { '2026-2027':
 *   { pct (growth share), profit_override, planned_revenue, target_profit_pct,
 *     departments: { Production: 45, … }, updated_by, updated_at } } }
 * While a year has NO department shares, budgets are not limited per
 * department — setting the split is what switches the check on.
 */
import pool from '../db.js';
import { monthlyPnl, sumRows } from './ledgerFigures.service.js';
import { parseFy } from './budgetFigures.service.js';

export const DEFAULT_PCT = 30;               // growth fund: share of last year's profit
export const DEFAULT_TARGET_PROFIT_PCT = 15; // profit kept out of the spending limit
const MODULE = 'budget_pool';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const key = (d) => String(d || '').trim().toLowerCase();

async function readSettings(companyId, db = pool) {
  const { rows: [s] } = await db.query(
    `SELECT settings FROM company_settings WHERE company_id = $1 AND module = $2 LIMIT 1`, [companyId, MODULE]);
  return s?.settings && typeof s.settings === 'object' ? s.settings : { years: {} };
}

/** Budgets of the year per department: approved (counts) and proposed (draft / submitted). */
async function budgetsByDept(companyId, fyLabel, db) {
  const { rows } = await db.query(
    `SELECT LOWER(TRIM(department)) AS dept,
            COALESCE(SUM(total_amount) FILTER (WHERE LOWER(status) IN ('approved', 'closed')), 0)::float AS approved,
            COALESCE(SUM(total_amount) FILTER (WHERE LOWER(status) IN ('draft', 'submitted')), 0)::float AS proposed
       FROM budgets WHERE deleted_at IS NULL AND superseded_by IS NULL AND financial_year = $2
        AND ($1::int IS NULL OR company_id = $1::int)
      GROUP BY 1`, [companyId ?? null, fyLabel]);
  return new Map(rows.map(r => [r.dept, r]));
}

/** Overspend recorded at last year end, deducted from this year's allocations. */
async function deductionsByDept(companyId, fyLabel, db) {
  const { rows } = await db.query(
    `SELECT LOWER(TRIM(department)) AS dept, SUM(amount)::float AS amount
       FROM budget_carry_forwards
      WHERE kind = 'overspend' AND cancelled_at IS NULL AND to_financial_year = $2
        AND ($1::int IS NULL OR company_id = $1::int)
      GROUP BY 1`, [companyId ?? null, fyLabel]).catch(() => ({ rows: [] }));
  return new Map(rows.map(r => [r.dept, r.amount]));
}

/** The year's plan ('2026-2027'): spending limit, department shares, growth fund. */
export async function getBudgetPool(companyId, fyInput, db = pool) {
  const fy = parseFy(fyInput);
  if (!fy) throw Object.assign(new Error('Choose a financial year'), { status: 400 });
  const prev = parseFy(fy.startYear - 1);
  const settings = await readSettings(companyId, db);
  const cfg = settings.years?.[fy.label] || {};
  const pct = cfg.pct != null ? Number(cfg.pct) : DEFAULT_PCT;
  const targetProfitPct = cfg.target_profit_pct != null ? Number(cfg.target_profit_pct) : DEFAULT_TARGET_PROFIT_PCT;

  const months = await monthlyPnl({ companyId, fromMonth: `${prev.from.slice(0, 7)}-01`, toMonth: `${prev.to.slice(0, 7)}-01`, executor: db });
  const last = sumRows(months);
  const ledgerProfit = r2(last.net_profit);
  const lastRevenue = r2(last.revenue + last.other_income);
  const monthsWithFigures = months.filter(m => m.source && m.source !== 'none').length;
  const override = cfg.profit_override != null && cfg.profit_override !== '' ? Number(cfg.profit_override) : null;
  const profit = override != null ? override : ledgerProfit;
  const growthFund = r2(Math.max(0, profit) * pct / 100);
  const planned = cfg.planned_revenue != null && cfg.planned_revenue !== '' ? Number(cfg.planned_revenue) : lastRevenue;
  const spendingLimit = r2(Math.max(0, planned) * (100 - targetProfitPct) / 100);

  const [byDept, deductions, { rows: masters }] = await Promise.all([
    budgetsByDept(companyId, fy.label, db), deductionsByDept(companyId, fy.label, db),
    db.query(`SELECT TRIM(name) AS name FROM master_departments WHERE is_active = true AND TRIM(COALESCE(name, '')) <> '' ORDER BY name`),
  ]);
  const deptPct = cfg.departments && typeof cfg.departments === 'object' ? cfg.departments : {};
  const pctOf = new Map(Object.entries(deptPct).map(([d, v]) => [key(d), Number(v) || 0]));
  const names = new Map();
  for (const m of masters) names.set(key(m.name), m.name);
  for (const d of Object.keys(deptPct)) if (!names.has(key(d))) names.set(key(d), d);
  for (const k of byDept.keys()) if (!names.has(k)) names.set(k, k);

  const departments = [...names.entries()].map(([k, name]) => {
    const dp = pctOf.get(k) || 0;
    const allocation = r2(Math.max(0, planned) * dp / 100);
    const deduction = r2(deductions.get(k) || 0);
    const allowed = r2(Math.max(0, allocation - deduction));
    const b = byDept.get(k) || { approved: 0, proposed: 0 };
    return {
      department: name, pct: dp, allocation, overspend_deduction: deduction, allowed,
      approved: r2(b.approved), proposed: r2(b.proposed), left: r2(allowed - b.approved),
      over: b.approved > allowed + 0.005 && pctOf.size > 0,
    };
  }).sort((a, b) => (b.pct - a.pct) || (b.approved - a.approved) || a.department.localeCompare(b.department));

  const sumPct = r2([...pctOf.values()].reduce((t, v) => t + v, 0));
  const approved = r2(departments.reduce((t, d) => t + d.approved, 0));
  const proposed = r2(departments.reduce((t, d) => t + d.proposed, 0));
  return {
    financial_year: fy.label,
    profit_year: prev.label,
    // the plan
    planned_revenue: r2(planned), planned_revenue_source: cfg.planned_revenue != null && cfg.planned_revenue !== '' ? 'entered' : 'last_year',
    last_year_revenue: lastRevenue,
    target_profit_pct: targetProfitPct, target_profit: r2(Math.max(0, planned) * targetProfitPct / 100),
    spending_limit: spendingLimit,
    approved, proposed,
    left: r2(spendingLimit - approved),
    over_limit: approved > spendingLimit + 0.005,
    department_pct_total: sumPct,
    department_pct_max: r2(100 - targetProfitPct),
    unassigned_pct: r2(100 - targetProfitPct - sumPct),
    split_set: pctOf.size > 0,
    departments,
    // the growth fund
    pct, pct_is_default: cfg.pct == null,
    ledger_profit: ledgerProfit,
    ledger_months_with_figures: monthsWithFigures,
    profit_override: override,
    profit_used: r2(profit),
    profit_source: override != null ? 'entered' : 'ledger',
    growth_fund: growthFund,
    updated_at: cfg.updated_at || null,
  };
}

/** Super admin: planned sales, target profit %, department shares, growth share %, optional profit. */
export async function setBudgetPool(companyId, { financial_year, pct, profit_override, planned_revenue, target_profit_pct, departments }, userId, db = pool) {
  const fy = parseFy(financial_year);
  if (!fy) throw Object.assign(new Error('Choose a financial year'), { status: 400 });
  const settings = await readSettings(companyId, db);
  settings.years = settings.years || {};
  const cur = settings.years[fy.label] || {};
  const num = (v, label, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw Object.assign(new Error(`${label} must be between ${lo} and ${hi}`), { status: 422 });
    return r2(n);
  };
  const p = pct === undefined ? (cur.pct ?? DEFAULT_PCT) : num(pct, 'The growth fund share (%)', 0, 100);
  const tp = target_profit_pct === undefined ? (cur.target_profit_pct ?? DEFAULT_TARGET_PROFIT_PCT) : num(target_profit_pct, 'The target profit (%)', 0, 90);
  const optional = (v, prevVal, label) => {
    if (v === undefined) return prevVal ?? null;
    if (v === null || String(v).trim() === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) throw Object.assign(new Error(`${label} must be a number, or empty`), { status: 422 });
    return r2(n);
  };
  const ov = optional(profit_override, cur.profit_override, "Last year's profit");
  const pr = optional(planned_revenue, cur.planned_revenue, 'Planned sales');
  if (pr != null && pr < 0) throw Object.assign(new Error('Planned sales cannot be negative'), { status: 422 });
  let depts = cur.departments || {};
  if (departments !== undefined) {
    if (departments === null || typeof departments !== 'object' || Array.isArray(departments)) throw Object.assign(new Error('Department shares must be a list of department → %'), { status: 422 });
    depts = {};
    for (const [d, v] of Object.entries(departments)) {
      const name = String(d).trim();
      if (!name || v === '' || v == null) continue;
      const n = num(v, `${name}: the share (%)`, 0, 100);
      if (n > 0) depts[name] = n;
    }
  }
  const sum = Object.values(depts).reduce((t, v) => t + v, 0);
  if (sum > 100 - tp + 0.005) {
    throw Object.assign(new Error(`The department shares add up to ${r2(sum)} % of planned sales; with a target profit of ${tp} % they can be at most ${r2(100 - tp)} %.`), { status: 422 });
  }
  settings.years[fy.label] = { pct: p, profit_override: ov, planned_revenue: pr, target_profit_pct: tp, departments: depts, updated_by: userId ?? null, updated_at: new Date().toISOString() };
  await db.query(
    `INSERT INTO company_settings (company_id, module, settings, updated_at) VALUES ($1, $2, $3::jsonb, NOW())
     ON CONFLICT (company_id, module) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
    [companyId, MODULE, JSON.stringify(settings)]);
  return getBudgetPool(companyId, fy.label, db);
}

/**
 * Would this budget keep its department within its allocation? Used when a
 * budget is submitted and approved. Counts the department's other live budgets
 * of the year (approved + submitted, not superseded), leaving out the budget
 * itself and the one it revises. Returns null when fine, else a message.
 * No department percentages set for the year → no limit.
 */
export async function checkAllocation(companyId, budget, db = pool) {
  const p = await getBudgetPool(companyId, budget.financial_year, db);
  if (!p.split_set) return null;
  const d = p.departments.find(x => key(x.department) === key(budget.department));
  const allowed = d ? d.allowed : 0;
  const { rows: [o] } = await db.query(
    `SELECT COALESCE(SUM(total_amount), 0)::float AS used FROM budgets
      WHERE deleted_at IS NULL AND superseded_by IS NULL AND financial_year = $2
        AND LOWER(TRIM(department)) = LOWER(TRIM($3)) AND LOWER(status) IN ('approved', 'closed', 'submitted')
        AND id <> $4 AND ($5::int IS NULL OR id <> $5) AND ($1::int IS NULL OR company_id = $1::int)`,
    [companyId ?? null, budget.financial_year, budget.department, budget.id ?? 0, budget.revision_of ?? null]);
  const total = r2(o.used + Number(budget.total_amount || 0));
  if (total <= allowed + 0.005) return null;
  const fmt = (n) => `₹${r2(n).toLocaleString('en-IN')}`;
  if (!d || !d.pct) return `${budget.department} has no share of planned sales for FY ${p.financial_year}. The super admin sets each department's share in Budgets → Spending plan.`;
  return `${budget.department} may have ${fmt(allowed)} for FY ${p.financial_year} (${d.pct} % of planned sales${d.overspend_deduction ? `, less ${fmt(d.overspend_deduction)} overspent last year` : ''}). With this budget it would have ${fmt(total)}. Reduce the amount, or ask the super admin to raise the department's share.`;
}

export default { getBudgetPool, setBudgetPool, checkAllocation, DEFAULT_PCT, DEFAULT_TARGET_PROFIT_PCT };
