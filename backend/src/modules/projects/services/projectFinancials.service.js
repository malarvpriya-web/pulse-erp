/**
 * projectFinancials.service.js — THE project money figure (14 Dec 26).
 *
 * Every Projects screen that shows cost, revenue or profit reads the same
 * stored row: project_cost_summary, written only by recalculateProjectCost()
 * (projectCostRollup.service.js). Before this, Costing/EVM, the cost engine and
 * Margin Analysis each re-added different parts of that row (or of other
 * tables), so one project showed three different profits.
 *
 * Definitions (owner-approved 14 Dec 26):
 *   contract value = projects.budget_amount (fallback projects.budget)
 *   revenue        = contract value + active/completed AMC value   (pcs.total_revenue)
 *   billed         = completed billing milestones                  (pcs.revenue)
 *   cost           = the 9 rolled-up sources + manual cost lines   (pcs.total_cost)
 *   profit         = revenue − cost                                (pcs.profit)
 *   margin %       = profit / revenue × 100                        (pcs.margin_pct)
 *
 * The SQL helpers below give every query the same column names, so a screen
 * cannot quietly compute its own version again.
 */
import pool from '../../shared/db.js';
import { recalculateProjectCost } from './projectCostRollup.service.js';

/** A project that counts: not soft-deleted. Use with alias `p`. */
export const LIVE_PROJECT = 'p.deleted_at IS NULL';

/** Contract value of project alias `p`. */
export const CONTRACT_VALUE_SQL = 'COALESCE(p.budget_amount, p.budget, 0)';

/**
 * Select-list for the money columns, for a query joining
 * `projects p LEFT JOIN project_cost_summary pcs ON pcs.project_id = p.id`.
 */
export const FIN_COLUMNS_SQL = `
  ${CONTRACT_VALUE_SQL}                                                   AS contract_value,
  COALESCE(pcs.total_revenue, ${CONTRACT_VALUE_SQL})                      AS revenue,
  COALESCE(pcs.revenue, 0)                                                AS billed,
  COALESCE(pcs.amc_revenue, 0)                                            AS amc_revenue,
  COALESCE(pcs.total_cost, 0)                                             AS total_cost,
  COALESCE(pcs.profit, COALESCE(pcs.total_revenue, ${CONTRACT_VALUE_SQL}) - COALESCE(pcs.total_cost, 0)) AS profit,
  COALESCE(pcs.margin_pct, 0)                                             AS margin_pct,
  COALESCE(pcs.material_cost, 0)                                          AS material_cost,
  COALESCE(pcs.labour_cost, 0)                                            AS labour_cost,
  COALESCE(pcs.travel_cost, 0)                                            AS travel_cost,
  COALESCE(pcs.manufacturing_cost, 0)                                     AS manufacturing_cost,
  COALESCE(pcs.procurement_overhead, 0)                                   AS procurement_cost,
  COALESCE(pcs.quality_cost, 0)                                           AS quality_cost,
  COALESCE(pcs.installation_cost, 0)                                      AS installation_cost,
  COALESCE(pcs.commissioning_cost, 0)                                     AS commissioning_cost,
  COALESCE(pcs.service_cost, 0)                                           AS service_cost,
  COALESCE(pcs.other_cost, 0)                                             AS other_cost,
  pcs.last_calculated_at`;

const NUMERIC_KEYS = [
  'contract_value', 'revenue', 'billed', 'amc_revenue', 'total_cost', 'profit', 'margin_pct',
  'material_cost', 'labour_cost', 'travel_cost', 'manufacturing_cost', 'procurement_cost',
  'quality_cost', 'installation_cost', 'commissioning_cost', 'service_cost', 'other_cost',
];

/** pg returns NUMERIC as strings — turn the money columns into numbers. */
export function numberFin(row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of NUMERIC_KEYS) if (k in out) out[k] = Number(out[k] || 0);
  return out;
}

/** The cost breakdown object every screen shows, from a FIN_COLUMNS_SQL row. */
export function costBreakdown(row) {
  const r = numberFin(row) || {};
  return {
    material: r.material_cost || 0,
    labour: r.labour_cost || 0,
    travel: r.travel_cost || 0,
    manufacturing: r.manufacturing_cost || 0,
    procurement: r.procurement_cost || 0,
    quality: r.quality_cost || 0,
    installation: r.installation_cost || 0,
    commissioning: r.commissioning_cost || 0,
    service: r.service_cost || 0,
    other: r.other_cost || 0,
  };
}

const STALE_MINUTES = 30;
const MAX_REFRESH_PER_CALL = 40;

/**
 * Recalculate live projects whose stored figure is missing or older than
 * STALE_MINUTES, so dashboards never show a stale or seeded number. Capped per
 * call; the nightly cron (jobs/projectCostRefresh.cron.js) covers the rest.
 */
export async function refreshStaleProjectCosts(companyId, { maxAgeMinutes = STALE_MINUTES } = {}) {
  const { rows } = await pool.query(
    `SELECT p.id
       FROM projects p
       LEFT JOIN project_cost_summary pcs ON pcs.project_id = p.id
      WHERE ${LIVE_PROJECT}
        AND ($1::int IS NULL OR p.company_id = $1)
        AND (pcs.last_calculated_at IS NULL OR pcs.last_calculated_at < NOW() - ($2::int * INTERVAL '1 minute'))
      ORDER BY pcs.last_calculated_at NULLS FIRST
      LIMIT ${MAX_REFRESH_PER_CALL}`,
    [companyId ?? null, maxAgeMinutes]
  );
  for (const { id } of rows) {
    await recalculateProjectCost(id).catch((e) => console.warn('[projectFinancials] recalc failed', id, e.message));
  }
  return rows.length;
}
