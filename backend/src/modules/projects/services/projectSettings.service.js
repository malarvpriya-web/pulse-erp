/**
 * Projects settings — the ONE store (company_settings, module 'projects'),
 * written by Projects → Settings through POST /settings/projects.
 *
 * 14 Dec 26: the page offered 25 keys and only 2 were read anywhere. The keys
 * below are the ones code now acts on; everything else moved to the module
 * that really owns it (numbering → document numbering, timesheet rules →
 * Timesheet Settings, FAT/SAT gates → Quality, AMC/warranty → Operations,
 * invoicing/GST → Finance). GET/PUT /projects/settings read and write this
 * same row (the old module_settings copy is no longer used).
 */
import pool from '../../shared/db.js';

export const PROJECT_SETTING_DEFAULTS = Object.freeze({
  default_billing_type: 'fixed',          // New Project form default
  default_cost_rate_inr: 500,             // labour cost fallback ₹/hour (cost rollup)
  default_task_statuses: 'todo,in_progress,review,done', // Task Board columns
  risk_score_high_threshold: 9,           // risk score (1–16) at/above = High
  risk_score_medium_threshold: 4,         // at/above = Medium, below = Low
  utilization_target_pct: 80,             // Resource Management target line
  over_allocation_warning: true,          // refuse > 100 % allocation unless confirmed
});

export const PROJECT_SETTING_KEYS = Object.keys(PROJECT_SETTING_DEFAULTS);

/** Settings for a company, defaults filled in. Never throws. */
export async function getProjectSettings(companyId) {
  try {
    const { rows } = await pool.query(
      `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'projects' LIMIT 1`,
      [companyId ?? 0]
    );
    const saved = rows[0]?.settings || {};
    const out = { ...PROJECT_SETTING_DEFAULTS };
    for (const k of PROJECT_SETTING_KEYS) if (saved[k] !== undefined && saved[k] !== '') out[k] = saved[k];
    out.default_cost_rate_inr = Number(out.default_cost_rate_inr) || PROJECT_SETTING_DEFAULTS.default_cost_rate_inr;
    out.risk_score_high_threshold = Number(out.risk_score_high_threshold) || 9;
    out.risk_score_medium_threshold = Number(out.risk_score_medium_threshold) || 4;
    out.utilization_target_pct = Number(out.utilization_target_pct) || 80;
    out.over_allocation_warning = out.over_allocation_warning !== false && out.over_allocation_warning !== 'false';
    return out;
  } catch {
    return { ...PROJECT_SETTING_DEFAULTS };
  }
}

/** Keep only the live keys of a settings body. */
export function pickProjectSettings(body = {}) {
  const out = {};
  for (const k of PROJECT_SETTING_KEYS) if (body[k] !== undefined) out[k] = body[k];
  return out;
}
