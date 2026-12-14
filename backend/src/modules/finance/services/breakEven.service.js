/**
 * breakEven.service.js — the ONE break-even figure (10 Dec 26, owner: "how much
 * we have to sell each month, in money and in quantity, to cover the operating
 * expenses — the no-profit, no-loss point — and how far above it we are").
 *
 * Source: the posted ledger, read exactly as Cost Analysis reads it
 * (costAnalysis.service.js GROUP_SQL / BEHAVIOUR_SQL):
 *   revenue   Revenue accounts, credit − debit
 *   fixed     Expense accounts tagged Fixed in Chart of Accounts (rent, salaries,
 *             depreciation …); untagged ones are worked out by the same rule
 *   variable  Expense accounts tagged Variable (material, travel, power …)
 *
 * Basis months: the FY's COMPLETED months with any posting (the running month
 * is shown, never averaged — a half month would drag every figure down). With
 * no completed month yet, the months posted so far are used.
 *
 *   contribution ratio  (revenue − variable) ÷ revenue — what each ₹100 of sales
 *                       leaves to pay fixed cost
 *   break-even sales    fixed per month ÷ contribution ratio
 *   cash break-even     (fixed − depreciation) per month ÷ contribution ratio —
 *                       depreciation is a cost but not money going out
 *   margin of safety    (average monthly sales − break-even) ÷ average sales
 *   operating leverage  contribution ÷ profit — profit moves this many % for
 *                       each 1% move in sales
 *
 * Quantity: sales order lines (orders in a counted status, value before GST and
 * after discount) give each item's average selling price and its share of
 * sales. Units to break even = break-even sales × share ÷ price; contribution
 * per unit = price × the company contribution ratio. The item's standard cost is
 * returned for reference only (it is a full cost — overheads already in fixed).
 *
 * Targets: Sales targets (sales_targets) spread over their months with Sales'
 * own period rules (salesTargets.repository.js PERIOD_START / PERIOD_MONTHS) —
 * company targets when any are set, otherwise the individual targets added up.
 */
import pool from '../db.js';
import { parseFy } from './budgetFigures.service.js';
import { GROUP_SQL, BEHAVIOUR_SQL } from './costAnalysis.service.js';
import { PERIOD_START, PERIOD_MONTHS } from '../../sales/repositories/salesTargets.repository.js';
import { sqlSalesOrderCounted } from '../../../shared/statusSets.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const daysIn = (key) => { const [y, m] = key.split('-').map(Number); return new Date(y, m, 0).getDate(); };

async function ledgerByMonth(companyId, fy, db) {
  const { rows } = await db.query(
    `SELECT to_char(je.entry_date, 'YYYY-MM') AS month,
            COALESCE(NULLIF(TRIM(cc.department), ''), 'Not tagged') AS department,
            SUM(CASE WHEN LOWER(coa.account_type) = 'revenue' THEN jl.credit - jl.debit ELSE 0 END)::float AS revenue,
            SUM(CASE WHEN LOWER(coa.account_type) = 'expense' AND ${BEHAVIOUR_SQL} = 'fixed'    THEN jl.debit - jl.credit ELSE 0 END)::float AS fixed,
            SUM(CASE WHEN LOWER(coa.account_type) = 'expense' AND ${BEHAVIOUR_SQL} <> 'fixed'   THEN jl.debit - jl.credit ELSE 0 END)::float AS variable,
            SUM(CASE WHEN LOWER(coa.account_type) = 'expense' AND ${GROUP_SQL} = 'depreciation' THEN jl.debit - jl.credit ELSE 0 END)::float AS depreciation
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
      WHERE je.status = 'posted' AND je.deleted_at IS NULL
        AND je.entry_date BETWEEN $2::date AND $3::date
        AND LOWER(coa.account_type) IN ('expense', 'revenue')
        AND ($1::int IS NULL OR je.company_id = $1::int)
      GROUP BY 1, 2`, [companyId ?? null, fy.from, fy.to]);
  return rows;
}

async function itemSales(companyId, fy, db) {
  const { rows } = await db.query(
    `SELECT soi.item_id,
            COALESCE(MAX(ii.item_name), MAX(soi.description), MAX(soi.item_code), 'Item') AS item,
            MAX(soi.item_code) AS item_code, MAX(soi.unit) AS unit,
            MAX(NULLIF(ii.standard_cost, 0))::float AS standard_cost,
            to_char(so.order_date, 'YYYY-MM') AS month,
            SUM(soi.quantity)::float AS qty,
            SUM(soi.quantity * soi.unit_price * (1 - COALESCE(soi.discount_pct, 0) / 100))::float AS value
       FROM sales_order_items soi
       JOIN sales_orders so ON so.id = soi.order_id
       LEFT JOIN inventory_items ii ON ii.id = soi.item_id
      WHERE so.deleted_at IS NULL AND ${sqlSalesOrderCounted('so.order_status')}
        AND so.order_date BETWEEN $2::date AND $3::date
        AND ($1::int IS NULL OR so.company_id = $1::int)
        AND soi.quantity > 0
      GROUP BY soi.item_id, COALESCE(soi.item_code, soi.description), to_char(so.order_date, 'YYYY-MM')`,
    [companyId ?? null, fy.from, fy.to]).catch(() => ({ rows: [] }));
  return rows;
}

/**
 * Targets month by month at three levels (same reading as Sales Targets):
 *   whole       company / BU / region targets (no person, no manager)
 *   team        a manager's team target (sales_targets.manager_id)
 *   individual  a salesperson's own target
 * A quarterly target is a third a month, a yearly one a twelfth. The figure set
 * against break-even is the whole-company target where one is set, otherwise
 * the salespeople's targets added up — never both, and never the team targets
 * (a team's target is made of its members' targets), so nothing counts twice.
 */
async function targetsByMonth(companyId, fy, db) {
  const { rows } = await db.query(
    `SELECT st.id, to_char(gs, 'YYYY-MM') AS month,
            CASE WHEN st.owner_id IS NOT NULL THEN 'individual'
                 WHEN st.manager_id IS NOT NULL AND st.target_type = 'regional' THEN 'region'
                 WHEN st.manager_id IS NOT NULL THEN 'team' ELSE 'whole' END AS level,
            CASE WHEN st.owner_id IS NOT NULL THEN TRIM(CONCAT(o.first_name, ' ', o.last_name))
                 WHEN st.manager_id IS NOT NULL AND st.target_type = 'regional'
                   THEN COALESCE(st.region || ' region — ', '') || TRIM(CONCAT(m.first_name, ' ', m.last_name))
                 WHEN st.manager_id IS NOT NULL THEN COALESCE(st.team_name, TRIM(CONCAT(m.first_name, ' ', m.last_name)) || '''s team')
                 ELSE COALESCE(st.business_unit, st.region, st.team_name, 'Company') END AS name,
            COALESCE(st.owner_id, st.manager_id) AS person_id,
            st.period_type,
            (st.target_amount / NULLIF(${PERIOD_MONTHS}, 0))::float AS amount
       FROM sales_targets st
       LEFT JOIN employees o ON o.id = st.owner_id
       LEFT JOIN employees m ON m.id = st.manager_id
       CROSS JOIN LATERAL generate_series((${PERIOD_START}), (${PERIOD_START}) + make_interval(months => ${PERIOD_MONTHS} - 1), interval '1 month') gs
      WHERE (${PERIOD_START}) IS NOT NULL AND st.target_amount > 0
        AND ($1::int IS NULL OR st.company_id = $1::int)
        AND (st.owner_id IS NULL OR LOWER(COALESCE(o.status, '')) IN ('active', 'probation', 'confirmed'))
        AND gs BETWEEN $2::date AND $3::date`, [companyId ?? null, fy.from, fy.to]).catch(() => ({ rows: [] }));

  const sum = (level) => { const mm = new Map(); for (const r of rows) if (r.level === level) mm.set(r.month, (mm.get(r.month) || 0) + r.amount); return mm; };
  const whole = sum('whole'), indiv = sum('individual');
  const team = new Map([...sum('team')]);
  for (const [k, v] of sum('region')) team.set(k, (team.get(k) || 0) + v);   // shown, never added to the total
  const source = whole.size ? 'company' : indiv.size ? 'individual' : null;

  // One line per target-holder, with its amount each month.
  const holders = new Map();
  for (const r of rows) {
    const k = `${r.level}:${r.person_id ?? r.name}`;
    const h = holders.get(k) || { level: r.level, name: r.name || '—', periods: new Set(), months: {} };
    h.periods.add(r.period_type); h.months[r.month] = r2((h.months[r.month] || 0) + r.amount);
    holders.set(k, h);
  }
  const order = { whole: 0, region: 1, team: 2, individual: 3 };
  const breakdown = [...holders.values()]
    .map(h => ({ ...h, periods: [...h.periods].join(' + '), year: r2(Object.values(h.months).reduce((s, v) => s + v, 0)) }))
    .sort((a, b) => order[a.level] - order[b.level] || b.year - a.year);
  return { source, months: source === 'company' ? whole : indiv, whole, team, indiv, breakdown };
}

/** Break-even of one set of totals over `n` months. */
function point({ revenue, fixed, variable, depreciation }, n) {
  const months = Math.max(1, n);
  const cm = revenue > 0 ? (revenue - variable) / revenue : null;
  const fixedPm = fixed / months;
  const bePm = cm > 0 ? fixedPm / cm : null;
  const avgRev = revenue / months;
  const contribution = revenue - variable;
  const profit = contribution - fixed;
  return {
    revenue_pm: r2(avgRev), fixed_pm: r2(fixedPm), variable_pm: r2(variable / months), depreciation_pm: r2(depreciation / months),
    contribution_pm: r2(contribution / months), profit_pm: r2(profit / months),
    variable_ratio: revenue > 0 ? r2(variable / revenue * 100) : null,
    cm_ratio: cm == null ? null : r2(cm * 100),
    break_even_pm: bePm == null ? null : r2(bePm),
    break_even_year: bePm == null ? null : r2(bePm * 12),
    cash_break_even_pm: cm > 0 ? r2(Math.max(0, fixedPm - depreciation / months) / cm) : null,
    margin_of_safety_pct: bePm != null && avgRev > 0 ? r2((avgRev - bePm) / avgRev * 100) : null,
    operating_leverage: profit > 0 ? r2(contribution / profit) : null,
    reachable: cm > 0,
  };
}

export async function breakEven({ companyId, financialYear, db = pool, today = new Date() }) {
  const fy = parseFy(financialYear);
  if (!fy) throw Object.assign(new Error('Choose a financial year'), { status: 400 });
  const nowKey = monthKey(today);

  const [ledger, items, targets] = await Promise.all([
    ledgerByMonth(companyId, fy, db), itemSales(companyId, fy, db), targetsByMonth(companyId, fy, db),
  ]);

  const zero = () => ({ revenue: 0, fixed: 0, variable: 0, depreciation: 0 });
  const add = (a, r) => { a.revenue += r.revenue; a.fixed += r.fixed; a.variable += r.variable; a.depreciation += r.depreciation; return a; };
  const byMonth = new Map(fy.months.map(m => [m, zero()]));
  for (const r of ledger) if (byMonth.has(r.month)) add(byMonth.get(r.month), r);

  const active = (m) => { const x = byMonth.get(m); return x.revenue || x.fixed || x.variable; };
  let basis = fy.months.filter(m => m < nowKey && active(m));
  const partialBasis = basis.length === 0;
  if (partialBasis) basis = fy.months.filter(m => m <= nowKey && active(m));
  const basisSet = new Set(basis);
  const tot = basis.reduce((a, m) => add(a, byMonth.get(m)), zero());
  const company = point(tot, basis.length);

  // Months: each against the break-even line; the running month as progress.
  const months = fy.months.map(m => {
    const x = byMonth.get(m);
    const target = targets.months.get(m) ?? null;
    const lvl = (mp) => (mp.has(m) ? r2(mp.get(m)) : null);
    const row = {
      month: m, revenue: r2(x.revenue), fixed: r2(x.fixed), variable: r2(x.variable),
      profit: r2(x.revenue - x.fixed - x.variable), target: target == null ? null : r2(target),
      target_company: lvl(targets.whole), target_teams: lvl(targets.team), target_people: lvl(targets.indiv),
      break_even: company.break_even_pm, in_basis: basisSet.has(m),
      status: m > nowKey ? 'future' : m === nowKey ? 'running' : !active(m) ? 'empty' : company.break_even_pm == null ? 'loss' : x.revenue >= company.break_even_pm ? 'above' : 'below',
    };
    if (m === nowKey) {
      const day = today.getDate(), dim = daysIn(m);
      row.days_gone = day; row.days_in_month = dim;
      row.pace_needed = company.break_even_pm == null ? null : r2(company.break_even_pm * day / dim);
      row.reached_pct = company.break_even_pm ? r2(x.revenue / company.break_even_pm * 100) : null;
      row.still_to_sell = company.break_even_pm == null ? null : r2(Math.max(0, company.break_even_pm - x.revenue));
    }
    return row;
  });

  // Products: price, share of sales, units needed, contribution per unit.
  const prod = new Map();
  for (const r of items) {
    const k = r.item_id ?? r.item_code ?? r.item;
    const p = prod.get(k) || { item_id: r.item_id, item: r.item, item_code: r.item_code, unit: r.unit || 'Nos', standard_cost: r.standard_cost, qty: 0, value: 0, qty_basis: 0 };
    p.qty += r.qty; p.value += r.value; if (basisSet.has(r.month)) p.qty_basis += r.qty;
    prod.set(k, p);
  }
  const salesValue = [...prod.values()].reduce((s, p) => s + p.value, 0);
  const vr = company.variable_ratio == null ? null : company.variable_ratio / 100;
  const products = [...prod.values()].map(p => {
    const price = p.qty ? p.value / p.qty : 0;
    const share = salesValue ? p.value / salesValue : 0;
    // One basis: the ledger's variable-cost ratio. An item's standard cost is
    // usually a full cost (overheads included, already in fixed), so it is shown
    // for reference only — using it would count fixed cost twice.
    const vcUnit = vr == null ? null : price * vr;
    const cmUnit = vcUnit == null ? null : price - vcUnit;
    const bePmValue = company.break_even_pm == null ? null : company.break_even_pm * share;
    return {
      item_id: p.item_id, item: p.item, item_code: p.item_code, unit: p.unit,
      qty: r2(p.qty), value: r2(p.value), share_pct: r2(share * 100), avg_price: r2(price),
      variable_cost_unit: vcUnit == null ? null : r2(vcUnit), standard_cost: p.standard_cost == null ? null : r2(p.standard_cost),
      contribution_unit: cmUnit == null ? null : r2(cmUnit),
      units_sold_pm: r2(p.qty_basis / Math.max(1, basis.length)),
      break_even_units_pm: bePmValue == null || !price ? null : Math.ceil(bePmValue / price),
      break_even_units_year: bePmValue == null || !price ? null : Math.ceil(bePmValue * 12 / price),
    };
  }).sort((a, b) => b.value - a.value);
  const totalQty = [...prod.values()].reduce((s, p) => s + p.qty, 0);
  const avgPrice = totalQty ? salesValue / totalQty : null;

  // Departments: sales are booked in Sales / Service while cost sits in
  // Production, Admin …, so a per-department break-even would mislead. Instead:
  // the sales each department's fixed cost needs, at the company's contribution
  // ratio — "Production's fixed cost takes ₹X of sales a month to carry".
  const depts = new Map();
  for (const r of ledger) if (basisSet.has(r.month)) add(depts.get(r.department) || depts.set(r.department, zero()).get(r.department), r);
  const n = Math.max(1, basis.length);
  const cmr = company.cm_ratio ? company.cm_ratio / 100 : null;
  const departments = [...depts.entries()].map(([department, t]) => ({
    department, revenue_pm: r2(t.revenue / n), fixed_pm: r2(t.fixed / n), variable_pm: r2(t.variable / n),
    sales_to_cover_pm: cmr ? r2(t.fixed / n / cmr) : null,
    share_of_break_even_pct: company.fixed_pm ? r2(t.fixed / n / company.fixed_pm * 100) : null,
  })).filter(d => d.fixed_pm || d.variable_pm || d.revenue_pm).sort((a, b) => b.fixed_pm - a.fixed_pm);

  const targetYear = targets.source ? r2([...targets.months.values()].reduce((s, v) => s + v, 0)) : null;

  return {
    financial_year: fy.label,
    basis: { months: basis, count: basis.length, partial: partialBasis, from: basis[0] || null, to: basis[basis.length - 1] || null },
    company,
    totals: { revenue: r2(tot.revenue), fixed: r2(tot.fixed), variable: r2(tot.variable), depreciation: r2(tot.depreciation) },
    months,
    products,
    units: { avg_price: avgPrice == null ? null : r2(avgPrice), break_even_units_pm: avgPrice && company.break_even_pm != null ? Math.ceil(company.break_even_pm / avgPrice) : null },
    departments,
    targets: {
      source: targets.source, year: targetYear,
      below_break_even: targetYear != null && company.break_even_year != null && targetYear < company.break_even_year,
      months_below: company.break_even_pm == null ? [] : [...targets.months.entries()].filter(([, v]) => v < company.break_even_pm).map(([k]) => k).sort(),
      breakdown: targets.breakdown,
    },
    notes: [
      'Fixed or variable comes from each expense account in Chart of Accounts (Edit account → Fixed or variable).',
      'Quantity uses sales order lines (price after discount, before GST); cost per unit uses the company variable-cost ratio.',
    ],
  };
}

/**
 * Daily alert (cron 09:50) to Finance approvers (the owner included):
 *   from the 15th — this month's sales are behind the pace break-even needs;
 *   on the 1st–7th — last month closed below break-even.
 * Each message goes once per month: the title carries the month, and a sent
 * title is not sent again.
 */
const label = (key) => new Date(`${key}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
const inr = (v) => `₹${(Number(v) / 1e5).toFixed(2)} L`;

export async function checkBreakEvenAlert(companyId, { db = pool, today = new Date() } = {}) {
  const { financeApprovers, notifyUsers } = await import('./budgetAlerts.service.js');
  const fyStart = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  const r = await breakEven({ companyId, financialYear: `${fyStart}-${fyStart + 1}`, db, today });
  if (r.company.break_even_pm == null) return null;
  const key = monthKey(today);
  const alerts = [];
  const cur = r.months.find(m => m.month === key);
  if (cur && today.getDate() >= 15 && cur.revenue < cur.pace_needed) {
    alerts.push({ title: `Sales behind break-even pace — ${label(key)}`,
      message: `${label(key)} so far: ${inr(cur.revenue)} sold, ${inr(cur.pace_needed)} needed by today to stay on track for the ${inr(r.company.break_even_pm)} break-even. ${inr(cur.still_to_sell)} still to sell this month.` });
  }
  if (today.getDate() <= 7) {
    const prevKey = monthKey(new Date(today.getFullYear(), today.getMonth() - 1, 1));
    // Last month may sit in the previous FY (April's check looks at March).
    const prev = r.months.find(m => m.month === prevKey)
      || (await breakEven({ companyId, financialYear: `${fyStart - 1}-${fyStart}`, db, today })).months.find(m => m.month === prevKey);
    if (prev && prev.status === 'below') {
      alerts.push({ title: `Below break-even in ${label(prevKey)}`,
        message: `${label(prevKey)} sales were ${inr(prev.revenue)} against a break-even of ${inr(prev.break_even)} — a loss of ${inr(-prev.profit)} for the month on the books.` });
    }
  }
  if (!alerts.length) return [];
  const users = await financeApprovers(companyId, db);
  const sent = [];
  for (const a of alerts) {
    const { rows } = await db.query(
      `SELECT 1 FROM notifications WHERE notification_type = 'break_even' AND title = $1 AND user_id = ANY($2::int[]) LIMIT 1`, [a.title, users]);
    if (rows.length) continue;
    await notifyUsers(users, { ...a, type: 'break_even' });
    sent.push(a.title);
  }
  return sent;
}

export async function checkAllBreakEvenAlerts(db = pool) {
  const { rows } = await db.query(`SELECT id FROM companies WHERE COALESCE(is_active, TRUE) = TRUE`).catch(() => ({ rows: [{ id: 1 }] }));
  for (const c of rows) await checkBreakEvenAlert(c.id, { db }).catch(err => console.error('[breakEvenAlert]', c.id, err.message));
}

export default { breakEven, checkBreakEvenAlert, checkAllBreakEvenAlerts };
