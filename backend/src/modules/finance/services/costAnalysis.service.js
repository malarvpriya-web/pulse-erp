/**
 * costAnalysis.service.js — spending analysed the way a CFO reads it
 * (3 Dec 26, owner: "everything analysed — this year against last year, by
 * department, fixed and variable, travel against sales").
 *
 * One source: the posted ledger (journal_lines of posted, not-deleted entries).
 *   group      chart_of_accounts.cost_group (salaries / production /
 *              administration / selling / finance / depreciation / tax); an
 *              unclassified Expense account is classified by the same rules as
 *              migration 20261203000003.
 *   behaviour  chart_of_accounts.cost_behaviour (fixed / variable).
 *   department the line's cost centre → its department (untagged → "Not tagged").
 *   travel     Expense lines whose account name says travel / conveyance, plus
 *              the selling-group lines of the "Travel" accounts.
 *   sales      Revenue lines (credit − debit) by the same department tag.
 * Headcount is today's active employees per department; cost per head is the
 * department's salary cost ÷ its headcount.
 */
import pool from '../db.js';
import { parseFy } from './budgetFigures.service.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (a, b) => (b ? r2(((a - b) / Math.abs(b)) * 100) : null);
export const GROUPS = ['salaries', 'production', 'administration', 'selling', 'finance', 'depreciation', 'tax'];
export const GROUP_LABEL = {
  salaries: 'Salaries & staff', production: 'Production (direct)', administration: 'Administration (rent, repairs, utilities, office)',
  selling: 'Selling, travel & marketing', finance: 'Finance cost (interest, bank)', depreciation: 'Depreciation', tax: 'Tax',
};

// Shared with breakEven.service.js, so fixed / variable is one reading everywhere.
export const GROUP_SQL = `COALESCE(coa.cost_group, CASE
  WHEN LOWER(COALESCE(coa.sub_type, '')) = 'depreciation' OR coa.code IN ('5005', '5040') THEN 'depreciation'
  WHEN LOWER(COALESCE(coa.sub_type, '')) = 'tax' THEN 'tax'
  WHEN LOWER(COALESCE(coa.sub_type, '')) = 'finance' THEN 'finance'
  WHEN LOWER(COALESCE(coa.sub_type, '')) = 'staff' THEN 'salaries'
  WHEN LOWER(COALESCE(coa.sub_type, '')) = 'cogs' THEN 'production'
  WHEN coa.name ~* '(travel|conveyance|marketing|advertis|commission)' THEN 'selling'
  ELSE 'administration' END)`;
export const BEHAVIOUR_SQL =`COALESCE(coa.cost_behaviour, CASE WHEN ${GROUP_SQL} IN ('salaries', 'depreciation') THEN 'fixed' ELSE 'variable' END)`;

/** Ledger lines of one FY, summed by month × kind × group × behaviour × department × project × travel. */
async function ledgerCube(companyId, fy, db) {
  const { rows } = await db.query(
    `SELECT to_char(je.entry_date, 'YYYY-MM') AS month,
            LOWER(coa.account_type) AS kind,
            CASE WHEN LOWER(coa.account_type) = 'expense' THEN ${GROUP_SQL} END AS grp,
            CASE WHEN LOWER(coa.account_type) = 'expense' THEN ${BEHAVIOUR_SQL} END AS behaviour,
            COALESCE(NULLIF(TRIM(cc.department), ''), 'Not tagged') AS department,
            jl.project_id,
            (LOWER(coa.account_type) = 'expense' AND coa.name ~* '(travel|conveyance|tour|lodging|boarding)') AS is_travel,
            SUM(CASE WHEN LOWER(coa.account_type) = 'revenue' THEN jl.credit - jl.debit ELSE jl.debit - jl.credit END)::float AS amount
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
      WHERE je.status = 'posted' AND je.deleted_at IS NULL
        AND je.entry_date BETWEEN $2::date AND $3::date
        AND LOWER(coa.account_type) IN ('expense', 'revenue')
        AND ($1::int IS NULL OR je.company_id = $1::int)
      GROUP BY 1, 2, 3, 4, 5, 6, 7`, [companyId ?? null, fy.from, fy.to]);
  return rows;
}

function summarise(rows) {
  const s = { revenue: 0, expense: 0, groups: Object.fromEntries(GROUPS.map(g => [g, 0])), fixed: 0, variable: 0, travel: 0, depts: new Map(), projects: new Map(), months: new Map() };
  for (const r of rows) {
    const d = s.depts.get(r.department) || { revenue: 0, expense: 0, travel: 0, groups: Object.fromEntries(GROUPS.map(g => [g, 0])) };
    if (r.kind === 'revenue') { s.revenue += r.amount; d.revenue += r.amount; }
    else {
      s.expense += r.amount; d.expense += r.amount;
      s.groups[r.grp] = (s.groups[r.grp] || 0) + r.amount; d.groups[r.grp] = (d.groups[r.grp] || 0) + r.amount;
      if (r.behaviour === 'fixed') s.fixed += r.amount; else s.variable += r.amount;
      if (r.is_travel) { s.travel += r.amount; d.travel += r.amount; }
      const m = s.months.get(r.month) || Object.fromEntries(GROUPS.map(g => [g, 0]));
      m[r.grp] = (m[r.grp] || 0) + r.amount; s.months.set(r.month, m);
      if (r.project_id != null) {
        const p = s.projects.get(r.project_id) || { expense: 0, travel: 0 };
        p.expense += r.amount; if (r.is_travel) p.travel += r.amount; s.projects.set(r.project_id, p);
      }
    }
    if (r.kind === 'revenue' && r.project_id != null) {
      const p = s.projects.get(r.project_id) || { expense: 0, travel: 0, revenue: 0 };
      p.revenue = (p.revenue || 0) + r.amount; s.projects.set(r.project_id, p);
    }
    s.depts.set(r.department, d);
  }
  return s;
}

/** Travel claims and orders per employee for the FY: who travels, who sells. */
async function travelVsSalesByEmployee(companyId, fy, db) {
  const { rows } = await db.query(
    `WITH claims AS (
       SELECT c.employee_id, SUM(COALESCE(c.amount, 0) + COALESCE(c.gst_amount, 0))::float AS travel, COUNT(*)::int AS claims
         FROM expense_claims c
        WHERE c.deleted_at IS NULL AND LOWER(COALESCE(c.status, '')) NOT IN ('draft', 'rejected', 'cancelled', 'withdrawn', 'sent back')
          AND COALESCE(c.claim_date, c.created_at::date) BETWEEN $2::date AND $3::date
          AND ($1::int IS NULL OR c.company_id = $1::int)
        GROUP BY 1),
     orders AS (
       SELECT u.employee_id, SUM(COALESCE(so.subtotal, so.total_amount, 0))::float AS sales, COUNT(*)::int AS orders
         FROM sales_orders so JOIN users u ON u.id = so.created_by
        WHERE so.deleted_at IS NULL AND LOWER(COALESCE(so.order_status, '')) NOT IN ('cancelled', 'draft')
          AND so.order_date BETWEEN $2::date AND $3::date
          AND ($1::int IS NULL OR so.company_id = $1::int)
        GROUP BY 1)
     SELECT e.id AS employee_id, TRIM(CONCAT(e.first_name, ' ', COALESCE(e.last_name, ''))) AS name,
            COALESCE(NULLIF(TRIM(e.department), ''), 'Not set') AS department,
            COALESCE(cl.travel, 0) AS travel, COALESCE(cl.claims, 0) AS claims,
            COALESCE(o.sales, 0) AS sales, COALESCE(o.orders, 0) AS orders
       FROM employees e
       LEFT JOIN claims cl ON cl.employee_id = e.id
       LEFT JOIN orders o ON o.employee_id = e.id
      WHERE (cl.employee_id IS NOT NULL OR o.employee_id IS NOT NULL)
      ORDER BY COALESCE(cl.travel, 0) DESC, COALESCE(o.sales, 0) DESC
      LIMIT 50`, [companyId ?? null, fy.from, fy.to]).catch(() => ({ rows: [] }));
  return rows.map(r => ({ ...r, travel: r2(r.travel), sales: r2(r.sales), travel_pct_of_sales: r.sales > 0 ? r2(r.travel / r.sales * 100) : null }));
}

export async function costAnalysis({ companyId, financialYear, db = pool }) {
  const fy = parseFy(financialYear);
  if (!fy) throw Object.assign(new Error('Choose a financial year'), { status: 400 });
  const prev = parseFy(fy.startYear - 1);
  // Like for like: while the year is still running, last year is cut at the
  // same day, so "this year so far" is compared with the same months last
  // year, not with a full year.
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = ymd(new Date());
  const running = today >= fy.from && today < fy.to;
  const cutPrev = running ? `${Number(today.slice(0, 4)) - 1}${today.slice(4) === "-02-29" ? "-02-28" : today.slice(4)}` : prev.to;   // no 29 Feb last year
  const thisRange = { ...fy, to: running ? today : fy.to };
  const prevRange = { ...prev, to: cutPrev };
  const [thisRows, lastRows, people, projects, empTravel] = await Promise.all([
    ledgerCube(companyId, thisRange, db), ledgerCube(companyId, prevRange, db),
    db.query(`SELECT COALESCE(NULLIF(TRIM(department), ''), 'Not set') AS department, COUNT(*)::int AS n
                FROM employees WHERE deleted_at IS NULL AND LOWER(COALESCE(status, '')) IN ('active', 'confirmed', 'probation', 'notice period', 'on notice')
                 AND ($1::int IS NULL OR company_id = $1::int) GROUP BY 1`, [companyId ?? null]).catch(() => ({ rows: [] })),
    db.query(`SELECT id, COALESCE(project_code || ' — ', '') || project_name AS name FROM projects WHERE ($1::int IS NULL OR company_id = $1::int)`, [companyId ?? null]).catch(() => ({ rows: [] })),
    travelVsSalesByEmployee(companyId, fy, db),
  ]);
  const t = summarise(thisRows), l = summarise(lastRows);
  const head = new Map(people.rows.map(r => [r.department.toLowerCase(), r.n]));
  const projName = new Map(projects.rows.map(r => [r.id, r.name]));

  const deptNames = new Set([...t.depts.keys(), ...l.depts.keys()]);
  const departments = [...deptNames].map(name => {
    const a = t.depts.get(name) || { revenue: 0, expense: 0, travel: 0, groups: {} };
    const b = l.depts.get(name) || { revenue: 0, expense: 0, travel: 0, groups: {} };
    const hc = head.get(name.toLowerCase()) || 0;
    const sal = a.groups.salaries || 0;
    return {
      department: name, headcount: hc,
      expense: r2(a.expense), expense_last: r2(b.expense), expense_change_pct: pct(a.expense, b.expense),
      revenue: r2(a.revenue), revenue_last: r2(b.revenue),
      salaries: r2(sal), salaries_last: r2(b.groups.salaries || 0), cost_per_head: hc ? r2(sal / hc) : null,
      travel: r2(a.travel), travel_last: r2(b.travel), travel_pct_of_sales: a.revenue > 0 ? r2(a.travel / a.revenue * 100) : null,
      groups: Object.fromEntries(GROUPS.map(g => [g, r2(a.groups[g] || 0)])),
    };
  }).sort((x, y) => y.expense - x.expense);

  return {
    financial_year: fy.label, previous_year: prev.label,
    compared: running ? { this_from: fy.from, this_to: today, last_from: prev.from, last_to: cutPrev, like_for_like: true }
                      : { this_from: fy.from, this_to: fy.to, last_from: prev.from, last_to: prev.to, like_for_like: false },
    summary: {
      revenue: r2(t.revenue), revenue_last: r2(l.revenue), revenue_change_pct: pct(t.revenue, l.revenue),
      expense: r2(t.expense), expense_last: r2(l.expense), expense_change_pct: pct(t.expense, l.expense),
      profit: r2(t.revenue - t.expense), profit_last: r2(l.revenue - l.expense), profit_change_pct: pct(t.revenue - t.expense, l.revenue - l.expense),
      fixed: r2(t.fixed), fixed_last: r2(l.fixed), variable: r2(t.variable), variable_last: r2(l.variable),
      travel: r2(t.travel), travel_last: r2(l.travel), travel_pct_of_sales: t.revenue > 0 ? r2(t.travel / t.revenue * 100) : null,
      headcount: people.rows.reduce((s, r) => s + r.n, 0),
    },
    groups: GROUPS.map(g => ({
      group: g, label: GROUP_LABEL[g], amount: r2(t.groups[g]), last: r2(l.groups[g]), change_pct: pct(t.groups[g], l.groups[g]),
      pct_of_revenue: t.revenue > 0 ? r2(t.groups[g] / t.revenue * 100) : null,
    })),
    months: fy.months.map(m => ({ month: m, ...Object.fromEntries(GROUPS.map(g => [g, r2(t.months.get(m)?.[g] || 0)])) })),
    departments,
    projects: [...t.projects.entries()].map(([id, p]) => ({ project_id: id, project: projName.get(id) || `Project #${id}`, expense: r2(p.expense), travel: r2(p.travel), revenue: r2(p.revenue || 0) }))
      .sort((a, b) => b.expense - a.expense),
    employees: empTravel,
  };
}

export default { costAnalysis, GROUPS, GROUP_LABEL };
