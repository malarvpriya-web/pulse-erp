/**
 * budgetFigures.service.js — the ONE place budget-vs-actual figures come from
 * (1 Dec 26, Budget Management rebuild).
 *
 * Before this, "actual spend" was whatever had been typed into budget_actuals
 * (nothing ever wrote to it automatically), each page added drafts in or left
 * them out on its own, and a revision was counted next to the budget it
 * replaced. Now:
 *
 *   Budget     one per department per financial year ('2026-2027'), optionally
 *              split into line items (an expense account + Q1..Q4 amounts).
 *   Counted    only APPROVED and CLOSED budgets count anywhere (this page's
 *              totals, Finance Dashboard, Manager Dashboard, Growth, PR/PO
 *              checks). Draft / submitted / rejected / superseded never do.
 *   Actual     the posted ledger — journal_lines of posted, not-deleted entries
 *              on Expense accounts (debit − credit), dated inside the FY, whose
 *              cost centre belongs to the budget's department
 *              (cost_centers.department). The same rule Financial Reports and
 *              the Finance Dashboard use (resolveLedgerDims), so a department's
 *              spend is one number everywhere.
 *   Committed  purchase orders that are approved / sent / partly received but
 *              not yet billed: PO value before GST, less bills already raised
 *              against it. GST is recoverable, so it is not expense.
 *   Available  budget − actual − committed.
 *   Unallocated  expense posted with no cost centre (or a cost centre with no
 *              department) — real spend no budget can see. Shown so Finance
 *              knows to tag it.
 *
 * Dates are built from local (Asia/Kolkata) parts, never toISOString(), which
 * turns local midnight 1 Apr into "31 Mar" (see project_utc_today_ist_midnight_trap).
 */
import pool from '../db.js';

export const COUNTED_STATUSES = ['approved', 'closed'];
export const ALL_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'closed', 'superseded'];
// PO states whose value is promised to a supplier but not yet billed.
const OPEN_PO_STATUSES = ['approved', 'sent', 'acknowledged', 'issued', 'partial', 'partially_received', 'received'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
export const ymdLocal = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** '2026-2027' | '2026-27' | 2026 → { label:'2026-2027', startYear, from, to, months[] } or null. */
export function parseFy(input) {
  const s = String(input ?? '').trim();
  let start = null;
  let m = /^(\d{4})-(\d{4})$/.exec(s);
  if (m && Number(m[2]) === Number(m[1]) + 1) start = Number(m[1]);
  if (start == null) { m = /^(\d{4})-(\d{2})$/.exec(s); if (m && (Number(m[1]) + 1) % 100 === Number(m[2])) start = Number(m[1]); }
  if (start == null && /^\d{4}$/.test(s)) start = Number(s);
  if (start == null) return null;
  const months = Array.from({ length: 12 }, (_, i) => {
    const mm = ((3 + i) % 12) + 1, yy = start + (i >= 9 ? 1 : 0);
    return `${yy}-${pad(mm)}`;
  });
  return { label: `${start}-${start + 1}`, startYear: start, from: `${start}-04-01`, to: `${start + 1}-03-31`, months };
}

export const currentFy = (d = new Date()) => parseFy(d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1);

/** How many months of the FY have started by `asOf` (0..12; the current month counts). */
export function monthsElapsed(fy, asOf = new Date()) {
  const key = `${asOf.getFullYear()}-${pad(asOf.getMonth() + 1)}`;
  if (key < fy.months[0]) return 0;
  if (key > fy.months[11]) return 12;
  return fy.months.indexOf(key) + 1;
}

/** Share of a budget that should have been used by now. Lines phase it by quarter. */
export function budgetToDate(total, lines, elapsed) {
  if (elapsed <= 0) return 0;
  if (elapsed >= 12) return r2(total);
  if (!lines?.length) return r2(total * elapsed / 12);
  const fullQ = Math.floor(elapsed / 3), partM = elapsed % 3;
  let sum = 0;
  for (const l of lines) {
    const q = [l.q1_amount, l.q2_amount, l.q3_amount, l.q4_amount].map(Number).map(v => v || 0);
    for (let i = 0; i < fullQ; i++) sum += q[i];
    if (partM && fullQ < 4) sum += q[fullQ] * partM / 3;
  }
  return r2(sum);
}

/** Department → cost-centre ids (case-insensitive), for one company. */
async function costCentreMap(companyId, db) {
  const { rows } = await db.query(
    `SELECT id, LOWER(TRIM(department)) AS dept FROM cost_centers
      WHERE department IS NOT NULL AND TRIM(department) <> ''
        AND ($1::int IS NULL OR company_id = $1::int)`, [companyId ?? null]);
  const byDept = new Map(), deptOfCc = new Map();
  for (const r of rows) {
    if (!byDept.has(r.dept)) byDept.set(r.dept, []);
    byDept.get(r.dept).push(r.id);
    deptOfCc.set(r.id, r.dept);
  }
  return { byDept, deptOfCc };
}

/** Posted expense for the FY by cost centre × account × month. */
async function ledgerExpense(companyId, fy, db) {
  const { rows } = await db.query(`
    SELECT jl.cost_center_id AS cc, jl.account_id::text AS account_id, coa.code AS account_code,
           to_char(je.entry_date, 'YYYY-MM') AS month,
           SUM(jl.debit - jl.credit)::float AS amount
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.status = 'posted' AND je.deleted_at IS NULL
       AND LOWER(coa.account_type) = 'expense'
       AND je.entry_date BETWEEN $2::date AND $3::date
       AND ($1::int IS NULL OR je.company_id = $1::int)
     GROUP BY 1, 2, 3, 4`, [companyId ?? null, fy.from, fy.to]);
  return rows;
}

/** Open PO value not yet billed, by department (lower-case). */
async function committedByDept(companyId, fy, db) {
  const { rows } = await db.query(`
    SELECT LOWER(TRIM(COALESCE(NULLIF(cc.department, ''), NULLIF(pr.department, ''), NULLIF(re.department, ''), NULLIF(ce.department, '')))) AS dept,
           po.id, po.po_number,
           GREATEST(COALESCE(po.subtotal, po.total_amount - COALESCE(po.tax_amount, 0), 0)
                    - COALESCE((SELECT SUM(COALESCE(b.subtotal, b.amount, 0)) FROM bills b
                                 WHERE b.po_id = po.id AND b.deleted_at IS NULL
                                   AND LOWER(COALESCE(b.status, '')) NOT IN ('cancelled', 'void', 'rejected')), 0), 0)::float AS open_amount
      FROM purchase_orders po
      LEFT JOIN cost_centers cc ON cc.id = po.cost_center_id
      LEFT JOIN purchase_requests pr ON pr.id = po.pr_id
      LEFT JOIN employees re ON re.id = pr.requested_by_employee_id
      LEFT JOIN users cu ON cu.id = po.created_by
      LEFT JOIN employees ce ON ce.id = cu.employee_id
     WHERE po.deleted_at IS NULL
       AND LOWER(COALESCE(po.status, '')) = ANY($4::text[])
       AND COALESCE(po.order_date, po.created_at::date) BETWEEN $2::date AND $3::date
       AND ($1::int IS NULL OR po.company_id = $1::int)`,
    [companyId ?? null, fy.from, fy.to, OPEN_PO_STATUSES]).catch(() => ({ rows: [] }));
  const out = new Map();
  for (const r of rows) {
    if (!r.dept || !(r.open_amount > 0)) continue;
    const cur = out.get(r.dept) || { amount: 0, pos: [] };
    cur.amount += r.open_amount;
    cur.pos.push({ id: r.id, po_number: r.po_number, open_amount: r2(r.open_amount) });
    out.set(r.dept, cur);
  }
  return out;
}

/**
 * Carried forward INTO this FY, by department (3 Dec 26): approved year-end
 * carry-forwards (open orders / ongoing projects) from last year's budgets.
 * Added to what a department may spend this year, shown apart from the fresh
 * budget. Table missing (migration not run) → nothing carried.
 */
export async function carriedInByDept(companyId, fyLabel, db = pool) {
  const { rows } = await db.query(
    `SELECT cf.id, LOWER(TRIM(cf.department)) AS dept, cf.kind, cf.po_id, po.po_number, cf.description,
            cf.amount::float AS amount, cf.from_financial_year, cf.from_budget_id
       FROM budget_carry_forwards cf LEFT JOIN purchase_orders po ON po.id = cf.po_id
      WHERE cf.cancelled_at IS NULL AND cf.to_financial_year = $2 AND cf.kind <> 'overspend'   -- an overspend reduces next year's allocation, it is not money to spend
        AND ($1::int IS NULL OR cf.company_id = $1::int)
      ORDER BY cf.id`, [companyId ?? null, fyLabel]).catch(() => ({ rows: [] }));
  const out = new Map();
  for (const r of rows) {
    const cur = out.get(r.dept) || { amount: 0, items: [] };
    cur.amount += r.amount;
    cur.items.push({ id: r.id, kind: r.kind, po_id: r.po_id, po_number: r.po_number, description: r.description, amount: r2(r.amount), from_financial_year: r.from_financial_year, from_budget_id: r.from_budget_id });
    out.set(r.dept, cur);
  }
  return out;
}

/**
 * Budget positions for one company and FY.
 *   statuses   which budgets to return (default: counted only)
 *   department optional filter (exact, case-insensitive)
 * Returns { fy, as_of, elapsed_months, budgets[], totals, unallocated, unbudgeted[] }.
 */
export async function budgetPositions({ companyId, financialYear, department = null, statuses = COUNTED_STATUSES, asOf = new Date(), db = pool } = {}) {
  const fy = parseFy(financialYear) || currentFy(asOf);
  const elapsed = monthsElapsed(fy, asOf);
  const deptKey = department ? String(department).trim().toLowerCase() : null;

  const { rows: budgets } = await db.query(`
    SELECT b.*, COALESCE(NULLIF(TRIM(CONCAT(ce.first_name, ' ', COALESCE(ce.last_name, ''))), ''), cu.email) AS created_by_name,
           COALESCE(NULLIF(TRIM(CONCAT(ae.first_name, ' ', COALESCE(ae.last_name, ''))), ''), au.email) AS approved_by_name
      FROM budgets b
      LEFT JOIN users cu ON cu.id = b.created_by LEFT JOIN employees ce ON ce.id = cu.employee_id
      LEFT JOIN users au ON au.id = b.approved_by LEFT JOIN employees ae ON ae.id = au.employee_id
     WHERE b.deleted_at IS NULL AND b.financial_year = $2
       AND ($1::int IS NULL OR b.company_id = $1::int)
       AND LOWER(b.status) = ANY($3::text[])
       AND ($4::text IS NULL OR LOWER(TRIM(b.department)) = $4)
     ORDER BY b.department, b.revision_no DESC, b.id DESC`,
    [companyId ?? null, fy.label, statuses, deptKey]);

  const ids = budgets.map(b => b.id);
  const { rows: lines } = ids.length ? await db.query(`
    SELECT li.*, coa.name AS account_name, coa.code AS coa_code
      FROM budget_line_items li LEFT JOIN chart_of_accounts coa ON coa.id = li.account_id
     WHERE li.budget_id = ANY($1::int[]) ORDER BY li.id`, [ids]) : { rows: [] };

  const [{ byDept, deptOfCc }, ledger, committed, carried] = await Promise.all([
    costCentreMap(companyId, db), ledgerExpense(companyId, fy, db), committedByDept(companyId, fy, db),
    carriedInByDept(companyId, fy.label, db),
  ]);

  // Ledger by department.
  const spendByDept = new Map();   // dept → { total, months{}, byAccount{} }
  let unallocated = 0;
  for (const l of ledger) {
    const dept = l.cc != null ? deptOfCc.get(l.cc) : null;
    if (!dept) { unallocated += l.amount; continue; }
    const s = spendByDept.get(dept) || { total: 0, months: {}, byAccount: {} };
    s.total += l.amount;
    s.months[l.month] = (s.months[l.month] || 0) + l.amount;
    s.byAccount[l.account_id] = (s.byAccount[l.account_id] || 0) + l.amount;
    spendByDept.set(dept, s);
  }

  const out = budgets.map(b => {
    const dept = String(b.department || '').trim().toLowerCase();
    const spend = spendByDept.get(dept) || { total: 0, months: {}, byAccount: {} };
    const myLines = lines.filter(l => l.budget_id === b.id);
    const total = Number(b.total_amount) || 0;
    const actual = r2(spend.total);
    const comm = committed.get(dept);
    const committedAmt = r2(comm?.amount || 0);
    // Carried forward from last year is spendable on top of the fresh budget.
    const cin = carried.get(dept);
    const carriedIn = r2(cin?.amount || 0);
    const spendable = total + carriedIn;
    const used = actual + committedAmt;
    const lineRows = myLines.map(l => {
      const budgetAmt = Number(l.annual_amount) || 0;
      const act = r2(l.account_id ? spend.byAccount[l.account_id] || 0 : 0);
      return {
        ...l, account_name: l.account_name || l.account_code, budget_amount: r2(budgetAmt), actual: act,
        variance: r2(budgetAmt - act), used_pct: budgetAmt > 0 ? r2(act / budgetAmt * 100) : null,
      };
    });
    const onLines = lineRows.reduce((s, l) => s + l.actual, 0);
    const monthly = fy.months.map(m => ({ month: m, actual: r2(spend.months[m] || 0) }));
    // Quarterly limits (3 Dec 26): each quarter's budget is the line items'
    // Q1–Q4 amounts (else a quarter of the total); spend is the posted ledger of
    // the quarter's three months. A quarter over its limit is flagged.
    const qSum = (k) => myLines.reduce((t, l) => t + (Number(l[k]) || 0), 0);
    const hasQ = myLines.some(l => ['q1_amount', 'q2_amount', 'q3_amount', 'q4_amount'].some(k => Number(l[k]) > 0));
    const qElapsed = Math.ceil(elapsed / 3);
    const quarters = [0, 1, 2, 3].map(i => {
      const budgetQ = r2(hasQ ? qSum(`q${i + 1}_amount`) : total / 4);
      const actualQ = r2(fy.months.slice(i * 3, i * 3 + 3).reduce((t, m) => t + (spend.months[m] || 0), 0));
      return { quarter: `Q${i + 1}`, budget: budgetQ, actual: actualQ, left: r2(budgetQ - actualQ), over: actualQ > budgetQ + 0.005, current: i + 1 === qElapsed };
    });

    // Forecast: actual to date + average of the last 3 COMPLETE months × months left.
    const done = Math.max(0, elapsed - 1);
    const trendMonths = fy.months.slice(Math.max(0, done - 3), done);
    const trendAvg = trendMonths.length ? trendMonths.reduce((s, m) => s + (spend.months[m] || 0), 0) / trendMonths.length
      : (elapsed > 0 ? (spend.months[fy.months[elapsed - 1]] || 0) : 0);
    const monthsLeft = 12 - elapsed;
    const forecast = r2(actual + trendAvg * monthsLeft);
    const alertPct = Number(b.alert_pct) || 90;
    const usedPct = spendable > 0 ? r2(used / spendable * 100) : null;

    return {
      ...b,
      total_amount: r2(total),
      cost_centre_count: (byDept.get(dept) || []).length,
      budget_to_date: budgetToDate(total, myLines, elapsed),
      actual, committed: committedAmt, available: r2(spendable - used),
      carried_in: carriedIn, carried_items: cin?.items || [],
      used_pct: usedPct,
      health: spendable <= 0 ? 'none' : used > spendable ? 'over' : usedPct >= alertPct ? 'warning' : 'ok',
      other_accounts_actual: myLines.length ? r2(actual - onLines) : null,
      lines: lineRows,
      monthly,
      quarters,
      quarter_over: quarters.some(q => q.over),
      committed_pos: comm?.pos || [],
      forecast: { trend_avg: r2(trendAvg), months_left: monthsLeft, year_end: forecast, variance: r2(spendable - forecast - committedAmt) },
    };
  });

  const counted = out.filter(b => COUNTED_STATUSES.includes(String(b.status).toLowerCase()) && !b.superseded_by);
  const budgetedDepts = new Set(counted.map(b => String(b.department || '').trim().toLowerCase()));
  const unbudgeted = [...spendByDept.entries()]
    .filter(([d, s]) => !budgetedDepts.has(d) && Math.abs(s.total) > 0.005 && (!deptKey || d === deptKey))
    .map(([d, s]) => ({ department: d, actual: r2(s.total) }));

  const sum = (k) => r2(counted.reduce((s, b) => s + (Number(b[k]) || 0), 0));
  return {
    financial_year: fy.label, from: fy.from, to: fy.to, as_of: ymdLocal(asOf), elapsed_months: elapsed,
    budgets: out,
    totals: {
      budget: sum('total_amount'), budget_to_date: sum('budget_to_date'), actual: sum('actual'),
      committed: sum('committed'), available: sum('available'), carried_in: sum('carried_in'),
      forecast: r2(counted.reduce((s, b) => s + b.forecast.year_end, 0)),
      used_pct: sum('total_amount') > 0 ? r2((sum('actual') + sum('committed')) / sum('total_amount') * 100) : null,
      over_count: counted.filter(b => b.health === 'over').length,
      warning_count: counted.filter(b => b.health === 'warning').length,
    },
    unallocated: deptKey ? null : r2(unallocated),
    unbudgeted,
  };
}

/**
 * Budget check for a purchase request / order (warn only, never blocks —
 * owner 1 Dec 26). `amount` is the new spend before GST.
 */
export async function budgetCheck({ companyId, department, amount, date = new Date(), excludePoId = null, db = pool }) {
  const dept = String(department || '').trim();
  const amt = Number(amount) || 0;
  const d = date instanceof Date ? date : new Date(`${String(date).slice(0, 10)}T00:00:00`);
  const fy = currentFy(Number.isNaN(d.getTime()) ? new Date() : d);
  if (!dept) return { status: 'no_department', financial_year: fy.label, message: 'Pick a department to check this against its budget.' };
  const pos = await budgetPositions({ companyId, financialYear: fy.label, department: dept, asOf: Number.isNaN(d.getTime()) ? new Date() : d, db });
  const b = pos.budgets.find(x => !x.superseded_by);
  if (!b) return { status: 'no_budget', financial_year: fy.label, department: dept, message: `${dept} has no approved budget for FY ${fy.label}.` };
  let committed = b.committed;
  if (excludePoId) committed -= Number(b.committed_pos.find(p => String(p.id) === String(excludePoId))?.open_amount || 0);
  const available = r2(b.total_amount + Number(b.carried_in || 0) - b.actual - committed);
  const after = r2(available - amt);
  const fmt = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
  // The current quarter's limit (3 Dec 26): a warning of its own.
  const cq = (b.quarters || []).find(q => q.current);
  const quarterOver = cq ? r2(cq.left - amt) < 0 : false;
  return {
    status: after < 0 ? 'over' : quarterOver ? 'quarter_over' : 'ok',
    quarter: cq ? { ...cq, left_after: r2(cq.left - amt) } : null,
    financial_year: fy.label, department: b.department, budget_id: b.id, budget_name: b.name,
    budget: b.total_amount, actual: b.actual, committed: r2(committed), available, amount: r2(amt), available_after: after,
    message: after < 0
      ? `Over budget: ${b.department} has ${fmt(available)} left for FY ${fy.label}; this takes it ${fmt(-after)} over. You can still go ahead.`
      : quarterOver
        ? `Over this quarter's limit: ${b.department} has ${fmt(cq.left)} left for ${cq.quarter} (${fmt(available)} for the year). You can still go ahead.`
        : `Within budget: ${fmt(available)} left in ${b.department}'s FY ${fy.label} budget; ${fmt(after)} after this.`,
  };
}

export default { budgetPositions, budgetCheck, parseFy, currentFy, COUNTED_STATUSES };
