/**
 * ledgerFigures.service.js — the ONE place monthly P&L figures come from
 * (27 Nov 26, finance audit). Dashboards used to add up invoice totals
 * (which include GST) while the reports read the ledger, so the same
 * "revenue" showed two numbers. Everything that shows revenue, cost or profit
 * by month should read monthlyPnl().
 *
 * Source per month:
 *   - the posted ledger (journal_lines of posted, not-deleted entries), when
 *     the month has any P&L line;
 *   - otherwise finance_history_monthly (figures the owner typed in for months
 *     before Pulse's books began);
 *   - otherwise zero, marked source 'none'.
 *
 * Classification (chart_of_accounts.account_type / sub_type / code; case-
 * insensitive because the live chart mixes 'Expense' and 'expense'):
 *   revenue        Revenue, sub_type not 'other'          credit − debit
 *   other_income   Revenue, sub_type 'other'              credit − debit
 *   cost_of_goods  code 5001 or sub_type 'cogs'           debit − credit
 *   depreciation   sub_type 'depreciation' or 5005/5040   debit − credit
 *   finance_cost   sub_type 'finance'                     debit − credit
 *   tax            sub_type 'tax'                         debit − credit
 *   operating_expense  every other Expense                debit − credit
 */
import pool from '../db.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const CLASS_SQL = `
  CASE
    WHEN LOWER(coa.account_type) = 'revenue' AND LOWER(COALESCE(coa.sub_type,'')) = 'other' THEN 'other_income'
    WHEN LOWER(coa.account_type) = 'revenue' THEN 'revenue'
    WHEN LOWER(coa.account_type) = 'expense' AND (coa.code = '5001' OR LOWER(COALESCE(coa.sub_type,'')) = 'cogs') THEN 'cost_of_goods'
    WHEN LOWER(coa.account_type) = 'expense' AND (LOWER(COALESCE(coa.sub_type,'')) = 'depreciation' OR coa.code IN ('5005','5040')) THEN 'depreciation'
    WHEN LOWER(coa.account_type) = 'expense' AND LOWER(COALESCE(coa.sub_type,'')) = 'finance' THEN 'finance_cost'
    WHEN LOWER(coa.account_type) = 'expense' AND LOWER(COALESCE(coa.sub_type,'')) = 'tax' THEN 'tax'
    WHEN LOWER(coa.account_type) = 'expense' THEN 'operating_expense'
  END`;

export const HEADS = ['revenue', 'other_income', 'cost_of_goods', 'operating_expense', 'depreciation', 'finance_cost', 'tax'];

/** Financial year (Apr–Mar) helpers. `fyLabel(2026)` → '2026-27'. */
export const fyLabel = (startYear) => `${startYear}-${String(startYear + 1).slice(-2)}`;
export const fyStartYearOf = (d = new Date()) => (d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1);
export const monthsOfFy = (startYear) =>
  Array.from({ length: 12 }, (_, i) => {
    const m = (3 + i) % 12, y = startYear + (i >= 9 ? 1 : 0);
    return `${y}-${String(m + 1).padStart(2, '0')}-01`;
  });

function derive(row) {
  const gross_profit = row.revenue - row.cost_of_goods;
  const ebitda = gross_profit - row.operating_expense + row.other_income;
  const ebit = ebitda - row.depreciation;
  const net_profit = ebit - row.finance_cost - row.tax;
  return { ...row, gross_profit: r2(gross_profit), ebitda: r2(ebitda), ebit: r2(ebit), net_profit: r2(net_profit) };
}

/**
 * Monthly P&L for [fromMonth, toMonth] inclusive (ISO 'YYYY-MM-01').
 * Returns one row per month, oldest first, every head present.
 */
/**
 * Optional ledger-line filter (30 Nov 26, Finance Dashboard filters).
 *   costCenterIds - journal_lines.cost_center_id in this list (a department is
 *                   resolved to its cost centres by the caller)
 *   projectId     - journal_lines.project_id
 * Null/empty = no filter. Returns SQL using params $first and $first+1.
 */
export function dimsSql(dims, first) {
  const a = '$' + first, b = '$' + (first + 1);
  return {
    sql: ` AND (${a}::int[] IS NULL OR jl.cost_center_id = ANY(${a}::int[]))
           AND (${b}::int IS NULL OR jl.project_id = ${b}::int)`,
    params: [dims?.costCenterIds?.length ? dims.costCenterIds.map(Number) : null, dims?.projectId ? Number(dims.projectId) : null],
  };
}
export const hasDims = (dims) => !!(dims?.costCenterIds?.length || dims?.projectId);

/**
 * ?cost_center_id / ?department / ?project_id → ledger dims (null = no filter).
 * Shared by the Finance Dashboard and Financial Reports (1 Dec 26). A
 * department is resolved to its cost centres; one with none matches nothing.
 */
export async function resolveLedgerDims(query, companyId, executor = pool) {
  const ccId = parseInt(query?.cost_center_id, 10);
  const projectId = parseInt(query?.project_id, 10);
  const department = String(query?.department || '').trim();
  let costCenterIds = null;
  if (Number.isInteger(ccId)) costCenterIds = [ccId];
  else if (department) {
    const { rows } = await executor.query(
      `SELECT id FROM cost_centers WHERE LOWER(TRIM(department)) = LOWER($1)
         AND ($2::int IS NULL OR company_id = $2::int)`, [department, companyId ?? null]);
    costCenterIds = rows.length ? rows.map(r => r.id) : [-1];
  }
  const dims = { costCenterIds, projectId: Number.isInteger(projectId) ? projectId : null };
  return (dims.costCenterIds || dims.projectId) ? dims : null;
}

export async function monthlyPnl({ companyId, fromMonth, toMonth, dims = null, executor = pool }) {
  const d = dimsSql(dims, 4);
  const { rows: ledger } = await executor.query(`
    SELECT to_char(date_trunc('month', je.entry_date), 'YYYY-MM-01') AS month, ${CLASS_SQL} AS head,
           SUM(CASE WHEN LOWER(coa.account_type) = 'revenue' THEN jl.credit - jl.debit ELSE jl.debit - jl.credit END)::float AS amount
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.status = 'posted' AND je.deleted_at IS NULL
       AND LOWER(coa.account_type) IN ('revenue','expense')
       AND je.entry_date >= $2::date AND je.entry_date < ($3::date + INTERVAL '1 month')
       AND ($1::int IS NULL OR je.company_id = $1)${d.sql}
     GROUP BY 1, 2`, [companyId, fromMonth, toMonth, ...d.params]);

  // Typed-in history is company-level, so it cannot answer a filtered question.
  const { rows: typed } = hasDims(dims) ? { rows: [] } : await executor.query(`
    SELECT to_char(month, 'YYYY-MM-01') AS month, revenue::float, cost_of_goods::float, operating_expense::float,
           other_income::float, finance_cost::float, depreciation::float, tax::float
      FROM finance_history_monthly
     WHERE month BETWEEN $2::date AND $3::date AND ($1::int IS NULL OR company_id = $1)`,
    [companyId, fromMonth, toMonth]).catch(() => ({ rows: [] }));

  const byMonth = new Map();
  for (const l of ledger) {
    if (!l.head) continue;
    const m = byMonth.get(l.month) || Object.fromEntries(HEADS.map(h => [h, 0]));
    m[l.head] += l.amount;
    byMonth.set(l.month, m);
  }
  const typedBy = new Map(typed.map(t => [t.month, t]));

  const out = [];
  const [fy, fm] = fromMonth.split('-').map(Number);
  const [ty, tm] = toMonth.split('-').map(Number);
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? (y++, m = 1) : m++) {
    const key = `${y}-${String(m).padStart(2, '0')}-01`;
    let src = 'none', vals = Object.fromEntries(HEADS.map(h => [h, 0]));
    if (byMonth.has(key)) { src = 'ledger'; vals = byMonth.get(key); }
    else if (typedBy.has(key)) { src = 'manual'; const t = typedBy.get(key); vals = Object.fromEntries(HEADS.map(h => [h, t[h] || 0])); }
    out.push(derive({ month: key, source: src, ...Object.fromEntries(HEADS.map(h => [h, r2(vals[h])])) }));
  }
  return out;
}

/** Sum monthly rows into one total (same heads + derived). */
export function sumRows(rows) {
  const t = Object.fromEntries(HEADS.map(h => [h, 0]));
  for (const r of rows) for (const h of HEADS) t[h] += r[h];
  return derive(Object.fromEntries(Object.entries(t).map(([k, v]) => [k, r2(v)])));
}

/** Operating expense by department (cost centre's department), for a date range. */
export async function opexByDepartment({ companyId, from, to, executor = pool }) {
  const { rows } = await executor.query(`
    SELECT COALESCE(NULLIF(TRIM(cc.department), ''), NULLIF(TRIM(jl.cost_centre), ''), 'Not tagged') AS department,
           SUM(jl.debit - jl.credit)::float AS amount
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
     WHERE je.status = 'posted' AND je.deleted_at IS NULL
       AND (${CLASS_SQL}) IN ('operating_expense','cost_of_goods','depreciation')
       AND je.entry_date BETWEEN $2::date AND $3::date
       AND ($1::int IS NULL OR je.company_id = $1)
     GROUP BY 1 ORDER BY 2 DESC`, [companyId, from, to]);
  return rows.map(r => ({ department: r.department, amount: r2(r.amount) }));
}

/**
 * Expense by ledger account for a date range — the same posted lines the
 * dashboard's expense total is built from, so the breakdown always adds up to it.
 */
export async function expenseByAccount({ companyId, from, to, limit = 8, dims = null, executor = pool }) {
  const d = dimsSql(dims, 4);
  const { rows } = await executor.query(`
    SELECT COALESCE(NULLIF(TRIM(coa.name), ''), coa.code, 'Other') AS name,
           SUM(jl.debit - jl.credit)::float AS amount
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.status = 'posted' AND je.deleted_at IS NULL
       AND (${CLASS_SQL}) IN ('cost_of_goods','operating_expense','depreciation','finance_cost')
       AND je.entry_date BETWEEN $2::date AND $3::date
       AND ($1::int IS NULL OR je.company_id = $1)${d.sql}
     GROUP BY 1
    HAVING SUM(jl.debit - jl.credit) > 0
     ORDER BY 2 DESC`, [companyId, from, to, ...d.params]);
  const all = rows.map(r => ({ name: r.name, value: r2(r.amount) }));
  if (all.length <= limit) return all;
  const top = all.slice(0, limit - 1);
  const rest = all.slice(limit - 1).reduce((s, r) => s + r.value, 0);
  return [...top, { name: 'Other accounts', value: r2(rest) }];
}

/** Revenue and cost per project from the ledger (journal_lines.project_id). */
export async function projectReturns({ companyId, from, to, executor = pool }) {
  const { rows } = await executor.query(`
    SELECT jl.project_id,
           COALESCE(p.project_name, p.project_code, 'Project #' || jl.project_id) AS project,
           SUM(CASE WHEN LOWER(coa.account_type) = 'revenue' THEN jl.credit - jl.debit ELSE 0 END)::float AS revenue,
           SUM(CASE WHEN LOWER(coa.account_type) = 'expense' THEN jl.debit - jl.credit ELSE 0 END)::float AS cost
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      LEFT JOIN projects p ON p.id = jl.project_id
     WHERE jl.project_id IS NOT NULL AND je.status = 'posted' AND je.deleted_at IS NULL
       AND je.entry_date BETWEEN $2::date AND $3::date
       AND ($1::int IS NULL OR je.company_id = $1)
     GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`, [companyId, from, to]).catch(() => ({ rows: [] }));
  return rows.map(r => ({
    project_id: r.project_id, project: r.project, revenue: r2(r.revenue), cost: r2(r.cost),
    profit: r2(r.revenue - r.cost), roi_pct: r.cost > 0 ? r2(((r.revenue - r.cost) / r.cost) * 100) : null,
  }));
}

export default { monthlyPnl, dimsSql, hasDims, sumRows, opexByDepartment, expenseByAccount, projectReturns, HEADS, fyLabel, fyStartYearOf, monthsOfFy };
