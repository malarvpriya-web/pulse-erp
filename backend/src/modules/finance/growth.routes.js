/**
 * growth.routes.js — Finance Dashboard → Growth & Performance (27 Nov 26).
 *
 * Owner: "last year ROI … how much percentage growth I achieved, how much I was
 * expecting, at which rate I'm growing, how is my operations cost increasing."
 *
 *   GET  /finance/growth?fy=2026-27        everything on the tab, calculated
 *   GET  /finance/growth/inputs?fy=…       the owner's typed inputs for a year
 *   PUT  /finance/growth/inputs            save targets / last-year figures
 *
 * Figures come from ledgerFigures.service (posted ledger, else typed history).
 * Only Super Admin and finance managers see this tab or change its inputs:
 * company-level growth and profit are not for every finance login.
 */
import express from 'express';
import pool from './db.js';
import { hasRole } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { computeBalanceSheet } from './services/balanceSheet.service.js';
import {
  monthlyPnl, sumRows, opexByDepartment, projectReturns, HEADS, fyLabel, fyStartYearOf, monthsOfFy,
} from './services/ledgerFigures.service.js';
import { budgetPositions } from './services/budgetFigures.service.js';

const router = express.Router();
const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const pct = (now, before) => (before && before !== 0 ? r2(((now - before) / Math.abs(before)) * 100) : null);

const VIEW_ROLES = ['super_admin', 'superadmin', 'finance_manager', 'cfo'];
const EDIT_ROLES = ['super_admin', 'superadmin', 'finance_manager', 'cfo'];
const gate = (roles) => (req, res, next) => (hasRole(req, roles)
  ? next()
  : res.status(403).json({ error: 'Growth & Performance is for the owner and finance managers.', code: 'GROWTH_FORBIDDEN' }));

const parseFy = (q) => (q && /^\d{4}-\d{2}$/.test(q) ? Number(q.slice(0, 4)) : fyStartYearOf());

router.get('/', gate(VIEW_ROLES), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const s = parseFy(req.query.fy);
    const liveS = fyStartYearOf();
    const now = new Date();
    // Months of the selected year that have happened (all 12 for a past year).
    const elapsed = s < liveS ? 12 : s > liveS ? 0 : ((now.getMonth() - 3 + 12) % 12) + 1;

    // Five financial years of monthly figures in one read: s-4 … s.
    const all = await monthlyPnl({ companyId, fromMonth: `${s - 4}-04-01`, toMonth: `${s + 1}-03-01` });
    const yearRows = (start) => all.filter(r => monthsOfFy(start).includes(r.month));
    const cur = yearRows(s), prev = yearRows(s - 1);

    const ytd = sumRows(cur.slice(0, elapsed));
    const prevSame = sumRows(prev.slice(0, elapsed));
    const prevFull = sumRows(prev);

    // Year totals for CAGR — only years with at least one month of data.
    const years = [];
    for (let y = s - 4; y < s; y++) {
      const rows = yearRows(y);
      if (rows.some(r => r.source !== 'none')) years.push({ financial_year: fyLabel(y), ...sumRows(rows), months_with_data: rows.filter(r => r.source !== 'none').length });
    }
    const fullYears = years.filter(y => y.months_with_data === 12 && y.revenue > 0);
    const cagr = fullYears.length >= 2
      ? r2((Math.pow(fullYears.at(-1).revenue / fullYears[0].revenue, 1 / (fullYears.length - 1)) - 1) * 100)
      : null;

    // Rolling 12 months to the latest elapsed month vs the 12 before.
    const idxNow = all.findIndex(r => r.month === (cur[Math.max(elapsed - 1, 0)] || {}).month);
    const last12 = idxNow >= 11 ? sumRows(all.slice(idxNow - 11, idxNow + 1)) : null;
    const prior12 = idxNow >= 23 ? sumRows(all.slice(idxNow - 23, idxNow - 11)) : null;

    // Targets for the year.
    const { rows: [target] } = await pool.query(
      `SELECT revenue_target::float, gross_profit_target::float, net_profit_target::float, opex_budget::float, notes
         FROM finance_targets WHERE company_id IS NOT DISTINCT FROM $1 AND financial_year = $2`, [companyId, fyLabel(s)]);
    const runRate = elapsed > 0 ? (ytd.revenue / elapsed) * 12 : null;
    const expected = target?.revenue_target != null ? {
      revenue_target: target.revenue_target,
      expected_growth_pct: pct(target.revenue_target, prevFull.revenue),
      achieved_so_far_pct: r2(target.revenue_target ? (ytd.revenue / target.revenue_target) * 100 : null),
      should_be_at_pct: r2((elapsed / 12) * 100),
      projected_revenue: r2(runRate),
      projected_growth_pct: pct(runRate, prevFull.revenue),
      net_profit_target: target.net_profit_target,
    } : null;

    // Spending budget = the approved department budgets in Budget Management
    // (1 Dec 26). This tab used to keep its own typed "operating cost budget",
    // a second number that nothing tied to the budgets page.
    const bp = await budgetPositions({ companyId, financialYear: fyLabel(s) });
    const budget = bp.totals.budget > 0 ? {
      total: bp.totals.budget, actual: bp.totals.actual, committed: bp.totals.committed,
      used_pct: bp.totals.used_pct, budgets: bp.budgets.length, source: 'Budget Management',
    } : null;

    // Operating cost.
    const fyStart = `${s}-04-01`;
    const lastDay = (iso) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0); return d.toISOString().slice(0, 10); };
    const ytdEnd = elapsed > 0 ? lastDay(cur[elapsed - 1].month) : fyStart;
    const prevEnd = elapsed > 0 ? lastDay(prev[elapsed - 1].month) : `${s - 1}-04-01`;
    const [deptNow, deptBefore, projects] = await Promise.all([
      opexByDepartment({ companyId, from: fyStart, to: ytdEnd }),
      opexByDepartment({ companyId, from: `${s - 1}-04-01`, to: prevEnd }),
      projectReturns({ companyId, from: fyStart, to: ytdEnd }),
    ]);
    const beforeBy = new Map(deptBefore.map(d => [d.department, d.amount]));
    const departments = deptNow.map(d => ({ ...d, last_year: beforeBy.get(d.department) ?? 0, growth_pct: pct(d.amount, beforeBy.get(d.department)) }));
    for (const d of deptBefore) if (!deptNow.some(x => x.department === d.department)) departments.push({ department: d.department, amount: 0, last_year: d.amount, growth_pct: -100 });

    // Returns: last completed year and this year so far.
    const capital = async (startYear, rowsTotal, label) => {
      const asOf = startYear === liveS ? now.toISOString().slice(0, 10) : `${startYear + 1}-03-31`;
      let bs = null, source = 'none';
      const { rows: [typed] } = await pool.query(
        `SELECT total_assets::float, current_liabilities::float, total_equity::float FROM finance_history_yearly
          WHERE company_id IS NOT DISTINCT FROM $1 AND financial_year = $2`, [companyId, fyLabel(startYear)]);
      const ledgerYear = yearRows(startYear).some(r => r.source === 'ledger');
      if (ledgerYear) {
        try {
          const b = await computeBalanceSheet(pool, { asOfDate: asOf, companyId });
          bs = { total_assets: b.total_assets, current_liabilities: b.total_current_liabilities, total_equity: b.total_equity };
          source = 'ledger';
        } catch { /* fall through to typed */ }
      }
      if (!bs && typed) { bs = typed; source = 'manual'; }
      const ce = bs ? (bs.total_assets || 0) - (bs.current_liabilities || 0) : null;
      return {
        label, financial_year: fyLabel(startYear), balance_sheet_source: source,
        ebit: rowsTotal.ebit, net_profit: rowsTotal.net_profit, capital_employed: r2(ce),
        total_assets: bs ? r2(bs.total_assets) : null, total_equity: bs ? r2(bs.total_equity) : null,
        // A return on a zero or negative base means nothing (the books for that
        // year are incomplete): leave it blank and say why.
        roce_pct: ce > 0 ? r2((rowsTotal.ebit / ce) * 100) : null,
        roe_pct: bs?.total_equity > 0 ? r2((rowsTotal.net_profit / bs.total_equity) * 100) : null,
        roa_pct: bs?.total_assets > 0 ? r2((rowsTotal.net_profit / bs.total_assets) * 100) : null,
        note: !bs ? 'No balance sheet for this year: enter its year-end totals under Your inputs.'
          : (ce <= 0 || !(bs.total_equity > 0) || !(bs.total_assets > 0))
            ? 'The balance sheet for this year is incomplete (zero or negative capital), so returns cannot be worked out. Enter opening balances or the year-end totals.'
            : null,
      };
    };
    const returns = [await capital(s - 1, prevFull, 'Last year'), await capital(s, ytd, 'This year so far')];

    const coverage = { ledger: 0, manual: 0, none: 0 };
    for (const r of [...prev, ...cur.slice(0, elapsed)]) coverage[r.source] += 1;

    res.json({
      financial_year: fyLabel(s), previous_year: fyLabel(s - 1), months_elapsed: elapsed,
      this_year_to_date: ytd, last_year_same_period: prevSame, last_year_full: prevFull,
      growth: Object.fromEntries(['revenue', 'gross_profit', 'net_profit', 'operating_expense'].map(k => [k, pct(ytd[k], prevSame[k])])),
      growth_rate: {
        rolling_12m_revenue: last12?.revenue ?? null, prior_12m_revenue: prior12?.revenue ?? null,
        rolling_12m_growth_pct: last12 && prior12 ? pct(last12.revenue, prior12.revenue) : null,
        cagr_pct: cagr, cagr_years: fullYears.map(y => y.financial_year),
      },
      expected,
      budget,
      operating_cost: {
        opex_pct_of_revenue: r2(ytd.revenue ? (ytd.operating_expense / ytd.revenue) * 100 : null),
        opex_pct_of_revenue_last_year: r2(prevSame.revenue ? (prevSame.operating_expense / prevSame.revenue) * 100 : null),
        opex_growth_pct: pct(ytd.operating_expense, prevSame.operating_expense),
        revenue_growth_pct: pct(ytd.revenue, prevSame.revenue),
        departments,
      },
      returns,
      projects,
      monthly: cur.map((r, i) => ({ ...r, last_year: prev[i] ? { revenue: prev[i].revenue, operating_expense: prev[i].operating_expense, net_profit: prev[i].net_profit, source: prev[i].source } : null })),
      years,
      data_coverage: { ...coverage, note: coverage.none ? 'Months with no ledger entries and no typed figures count as zero. Enter last year\'s figures under "Your inputs".' : null },
    });
  } catch (e) {
    console.error('[GET /finance/growth]', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/inputs', gate(VIEW_ROLES), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const s = parseFy(req.query.fy);
    const [t, m, y] = await Promise.all([
      pool.query(`SELECT * FROM finance_targets WHERE company_id IS NOT DISTINCT FROM $1 AND financial_year = $2`, [companyId, fyLabel(s)]),
      pool.query(`SELECT to_char(month,'YYYY-MM-01') AS month, ${HEADS.join(', ')}, source FROM finance_history_monthly
                   WHERE company_id IS NOT DISTINCT FROM $1 AND month BETWEEN $2::date AND $3::date ORDER BY month`,
        [companyId, `${s}-04-01`, `${s + 1}-03-01`]),
      pool.query(`SELECT * FROM finance_history_yearly WHERE company_id IS NOT DISTINCT FROM $1 AND financial_year = $2`, [companyId, fyLabel(s)]),
    ]);
    res.json({ financial_year: fyLabel(s), months: monthsOfFy(s), target: t.rows[0] || null, history: m.rows, yearly: y.rows[0] || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const numOrNull = (v) => (v === '' || v == null ? null : (Number.isFinite(Number(v)) ? Number(v) : NaN));

router.put('/inputs', gate(EDIT_ROLES), async (req, res) => {
  const companyId = companyOf(req);
  if (companyId == null) return res.status(400).json({ error: 'Choose a company first.' });
  const { financial_year, target, history, yearly } = req.body || {};
  if (!/^\d{4}-\d{2}$/.test(financial_year || '')) return res.status(422).json({ error: 'financial_year must look like 2025-26.' });
  const s = Number(financial_year.slice(0, 4));
  const months = new Set(monthsOfFy(s));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (target) {
      const v = ['revenue_target', 'gross_profit_target', 'net_profit_target', 'opex_budget'].map(k => numOrNull(target[k]));
      if (v.some(Number.isNaN)) throw Object.assign(new Error('Targets must be numbers.'), { status: 422 });
      await client.query(`
        INSERT INTO finance_targets (company_id, financial_year, revenue_target, gross_profit_target, net_profit_target, opex_budget, notes, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
        ON CONFLICT (company_id, financial_year) DO UPDATE SET revenue_target=EXCLUDED.revenue_target,
          gross_profit_target=EXCLUDED.gross_profit_target, net_profit_target=EXCLUDED.net_profit_target,
          opex_budget=EXCLUDED.opex_budget, notes=EXCLUDED.notes, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
        [companyId, financial_year, ...v, target.notes || null, (req.user?.userId ?? req.user?.id ?? null)]);
    }
    for (const row of Array.isArray(history) ? history : []) {
      if (!months.has(row.month)) throw Object.assign(new Error(`Month ${row.month} is not in FY ${financial_year}.`), { status: 422 });
      const v = HEADS.map(h => numOrNull(row[h]) ?? 0);
      if (v.some(Number.isNaN)) throw Object.assign(new Error(`Figures for ${row.month} must be numbers.`), { status: 422 });
      if (v.every(x => x === 0)) {
        await client.query(`DELETE FROM finance_history_monthly WHERE company_id = $1 AND month = $2::date`, [companyId, row.month]);
        continue;
      }
      await client.query(`
        INSERT INTO finance_history_monthly (company_id, month, ${HEADS.join(', ')}, updated_by, updated_at)
        VALUES ($1, $2::date, ${HEADS.map((_, i) => `$${i + 3}`).join(', ')}, $${HEADS.length + 3}, NOW())
        ON CONFLICT (company_id, month) DO UPDATE SET ${HEADS.map(h => `${h}=EXCLUDED.${h}`).join(', ')},
          updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [companyId, row.month, ...v, (req.user?.userId ?? req.user?.id ?? null)]);
    }
    if (yearly) {
      const v = ['total_assets', 'current_liabilities', 'total_equity'].map(k => numOrNull(yearly[k]));
      if (v.some(Number.isNaN)) throw Object.assign(new Error('Balance-sheet totals must be numbers.'), { status: 422 });
      await client.query(`
        INSERT INTO finance_history_yearly (company_id, financial_year, total_assets, current_liabilities, total_equity, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,NOW())
        ON CONFLICT (company_id, financial_year) DO UPDATE SET total_assets=EXCLUDED.total_assets,
          current_liabilities=EXCLUDED.current_liabilities, total_equity=EXCLUDED.total_equity,
          updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
        [companyId, financial_year, ...v, (req.user?.userId ?? req.user?.id ?? null)]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

export default router;
