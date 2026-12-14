/**
 * /project-profitability — portfolio and per-project profit views.
 *
 * 14 Dec 26 (Projects FIX-ALL): every figure here is the stored rollup read
 * through projectFinancials.service.js — the same numbers Costing, EVM, the
 * cost-engine dashboard and the CEO Command Center show. This router used to
 * compute its own cost (from project_cost_lines, a `timesheets` table that does
 * not exist and partial column sums) and treat contract value as profit on the
 * dashboard, so it disagreed with every other screen. Deleted projects never
 * count.
 *
 * project_cost_lines (the "Margin Analysis" cost-line register) is retired:
 * manual costs are entered in Financials → Transactions
 * (project_cost_transactions), which the rollup adds as other_cost.
 */
import express from 'express';
import pool from '../../../config/db.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import { companyOf } from '../../../shared/scope.js';
import {
  FIN_COLUMNS_SQL, LIVE_PROJECT, numberFin, costBreakdown, refreshStaleProjectCosts,
} from '../services/projectFinancials.service.js';
import { recalculateProjectCost } from '../services/projectCostRollup.service.js';

const router = express.Router();
const cid = req => companyOf(req);

const BASE_FROM = `FROM projects p LEFT JOIN project_cost_summary pcs ON pcs.project_id = p.id`;
const scopeWhere = `WHERE ${LIVE_PROJECT} AND ($1::int IS NULL OR p.company_id = $1)`;

const costLinesRetired = (_req, res) => res.status(410).json({
  error: 'Cost lines moved to Projects → Financials → Transactions',
  code: 'COST_LINES_MOVED_TO_TRANSACTIONS',
});

// The old register stays readable (empty for new work) so nothing that still
// links here breaks; writes are refused with a pointer to the new home.
router.get('/cost-lines', requirePermission('projects', 'view'), (_req, res) => res.json([]));
router.post('/cost-lines', requirePermission('projects', 'add'), costLinesRetired);
router.put('/cost-lines/:id', requirePermission('projects', 'edit'), costLinesRetired);
router.delete('/cost-lines/:id', requirePermission('projects', 'delete'), costLinesRetired);

// ── GET /project-profitability/summary/:project_id ────────────────────────────
router.get('/summary/:project_id', requirePermission('projects', 'view'), async (req, res) => {
  try {
    const pid = req.params.project_id;
    const own = await pool.query(
      `SELECT 1 FROM projects p ${scopeWhere} AND p.id = $2`, [cid(req), pid]
    );
    if (!own.rows.length) return res.status(404).json({ error: 'Project not found' });
    await recalculateProjectCost(pid).catch(() => {});
    const { rows: [r] } = await pool.query(
      `SELECT p.id AS project_id, p.project_name, p.project_code, p.project_number,
              COALESCE(p.customer_name, p.client_name) AS customer_name, ${FIN_COLUMNS_SQL}
         ${BASE_FROM} WHERE p.id = $1`, [pid]
    );
    const f = numberFin(r);
    res.json({
      ...f,
      cost_breakdown: costBreakdown(r),
      actual_profit: f.profit,
      gross_margin_pct: f.margin_pct,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profitability/all ───────────────────────────────────────────
router.get('/all', requirePermission('projects', 'view'), async (req, res) => {
  try {
    await refreshStaleProjectCosts(cid(req));
    const { rows } = await pool.query(
      `SELECT p.id, p.project_code, p.project_name, p.project_number, p.status,
              COALESCE(p.customer_name, p.client_name) AS customer_name, ${FIN_COLUMNS_SQL}
         ${BASE_FROM} ${scopeWhere}
        ORDER BY revenue DESC LIMIT 200`, [cid(req)]
    );
    res.json(rows.map(r => ({ ...numberFin(r), actual_profit: Number(r.profit || 0) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profitability/top-customers ──────────────────────────────────
router.get('/top-customers', requirePermission('projects', 'view'), async (req, res) => {
  try {
    await refreshStaleProjectCosts(cid(req));
    const { rows } = await pool.query(
      `SELECT COALESCE(p.customer_name, p.client_name, '—') AS customer_name,
              COUNT(*)::int AS project_count,
              COALESCE(SUM(COALESCE(pcs.total_revenue, p.budget_amount, p.budget, 0)),0) AS total_revenue,
              COALESCE(SUM(pcs.profit),0) AS total_profit
         ${BASE_FROM} ${scopeWhere}
        GROUP BY 1 ORDER BY total_revenue DESC LIMIT 10`, [cid(req)]
    );
    res.json(rows.map(r => {
      const rev = Number(r.total_revenue || 0), pr = Number(r.total_profit || 0);
      return { ...r, total_revenue: rev, total_profit: pr, avg_margin: rev > 0 ? +(pr / rev * 100).toFixed(2) : 0 };
    }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profitability/dashboard-kpis ────────────────────────────────
router.get('/dashboard-kpis', requirePermission('projects', 'view'), async (req, res) => {
  try {
    await refreshStaleProjectCosts(cid(req));
    const [overview, statusBreakdown] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total_projects,
                COALESCE(SUM(COALESCE(pcs.total_revenue, p.budget_amount, p.budget, 0)),0) AS total_revenue,
                COALESCE(SUM(COALESCE(pcs.total_cost,0)),0) AS total_cost,
                COALESCE(SUM(COALESCE(pcs.profit,0)),0) AS total_profit,
                COUNT(*) FILTER (WHERE COALESCE(pcs.profit,0) < 0)::int AS loss_making_count,
                COUNT(*) FILTER (WHERE p.status = 'active')::int AS active_count
           ${BASE_FROM} ${scopeWhere}`, [cid(req)]
      ),
      pool.query(
        `SELECT p.status, COUNT(*)::int AS count,
                COALESCE(SUM(COALESCE(pcs.total_revenue, p.budget_amount, p.budget, 0)),0) AS revenue
           ${BASE_FROM} ${scopeWhere} GROUP BY p.status`, [cid(req)]
      ),
    ]);
    const o = overview.rows[0];
    const rev = Number(o.total_revenue || 0), profit = Number(o.total_profit || 0);
    const breakdown = await pool.query(
      `SELECT SUM(COALESCE(pcs.material_cost,0)) material, SUM(COALESCE(pcs.labour_cost,0)) labour,
              SUM(COALESCE(pcs.travel_cost,0)) travel, SUM(COALESCE(pcs.manufacturing_cost,0)) manufacturing,
              SUM(COALESCE(pcs.procurement_overhead,0)) procurement, SUM(COALESCE(pcs.quality_cost,0)) quality,
              SUM(COALESCE(pcs.installation_cost,0)) installation, SUM(COALESCE(pcs.commissioning_cost,0)) commissioning,
              SUM(COALESCE(pcs.service_cost,0)) service, SUM(COALESCE(pcs.other_cost,0)) other
         ${BASE_FROM} ${scopeWhere}`, [cid(req)]
    );
    const b = breakdown.rows[0] || {};
    res.json({
      total_projects:    o.total_projects,
      total_revenue:     rev,
      total_cost:        Number(o.total_cost || 0),
      actual_profit:     profit,
      avg_margin_pct:    rev > 0 ? (profit / rev * 100).toFixed(2) : '0.00',
      loss_making_count: o.loss_making_count,
      active_count:      o.active_count,
      cost_type_breakdown: Object.entries(b)
        .map(([cost_type, total]) => ({ cost_type, total: Number(total || 0) }))
        .filter(x => x.total > 0)
        .sort((a, z) => z.total - a.total),
      status_breakdown: statusBreakdown.rows.map(r => ({ status: r.status, count: r.count, revenue: Number(r.revenue || 0) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profitability/budget-vs-actual ──────────────────────────────
router.get('/budget-vs-actual', requirePermission('projects', 'view'), async (req, res) => {
  try {
    await refreshStaleProjectCosts(cid(req));
    const { rows } = await pool.query(
      `SELECT p.id, p.project_name, p.project_number, p.customer_name, p.status,
              COALESCE(p.baseline_budget, p.budget_amount, p.budget, 0) AS budget_cost, ${FIN_COLUMNS_SQL}
         ${BASE_FROM} ${scopeWhere}
        ORDER BY contract_value DESC LIMIT 50`, [cid(req)]
    );
    res.json(rows.map(r => {
      const f = numberFin(r); const budget = Number(r.budget_cost || 0);
      return {
        ...f,
        budget_revenue: f.contract_value,
        budget_cost: budget,
        actual_cost: f.total_cost,
        actual_profit: f.profit,
        variance: budget - f.total_cost,
        variance_pct: budget > 0 ? (((budget - f.total_cost) / budget) * 100).toFixed(1) : 0,
      };
    }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profitability/loss-makers ───────────────────────────────────
router.get('/loss-makers', requirePermission('projects', 'view'), async (req, res) => {
  try {
    await refreshStaleProjectCosts(cid(req));
    const { rows } = await pool.query(
      `SELECT p.id, p.project_name, p.project_number, p.customer_name, p.status, ${FIN_COLUMNS_SQL}
         ${BASE_FROM} ${scopeWhere}
          AND COALESCE(pcs.profit, 0) < 0
        ORDER BY profit ASC LIMIT 10`, [cid(req)]
    );
    res.json(rows.map(r => ({ ...numberFin(r), actual_profit: Number(r.profit || 0) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
