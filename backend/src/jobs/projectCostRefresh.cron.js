import cron from 'node-cron';
import pool from '../config/db.js';
import { recalculateProjectCost } from '../modules/projects/services/projectCostRollup.service.js';

/**
 * Nightly project cost refresh (14 Dec 26).
 *
 * project_cost_summary is THE project money figure (projectFinancials.service.js).
 * Screens refresh stale rows when they open, capped per request; this job
 * recalculates every live project once a night so costs booked elsewhere
 * (POs, timesheets, travel, production, service) are always reflected.
 */
async function refreshAllProjectCosts() {
  const { rows } = await pool.query(`SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY id`);
  let failed = 0;
  for (const { id } of rows) {
    await recalculateProjectCost(id).catch((e) => { failed += 1; console.warn('[projectCostRefresh]', id, e.message); });
  }
  return { projects: rows.length, failed };
}

export function startProjectCostRefreshCron() {
  // Daily at 02:20, outside working hours.
  cron.schedule('20 2 * * *', () => {
    refreshAllProjectCosts().catch(err => console.error('[projectCostRefreshCron] failed:', err.message));
  });
  console.log('🛠️  Project cost refresh cron started (daily 02:20)');
}

export { refreshAllProjectCosts as refreshAllProjectCostsNow };
