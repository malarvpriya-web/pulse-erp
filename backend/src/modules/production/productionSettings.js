// backend/src/modules/production/productionSettings.js
//
// THE reader for Production → Settings. The settings page saves through
// POST /settings/production into company_settings (module = 'production').
// Before 12 Dec 26 the release gate read module_settings instead — a table that
// holds no production row — so "Allow partial material issue" was always off
// whatever the page said, and seven other switches were read by nothing at all.
// Every production path now reads through here.

import pool from '../../config/db.js';

export const PRODUCTION_SETTING_DEFAULTS = Object.freeze({
  default_work_centre: '',          // pre-selected work centre for new routing steps
  shift_hours_per_day: 8,           // default capacity_hours_per_day for a new work centre
  allow_partial_issue: false,       // release with material short
  qc_checkpoint_required: false,    // an order completes only after a passed inspection/test
  delay_warning_days: 3,
  delay_critical_days: 7,
  buffer_time_minutes: 0,           // gap the scheduler leaves between an order's operations
});

/** Settings for one company, defaults filled in. Never throws: a read failure means defaults. */
export async function getProductionSettings(db, companyId) {
  const q = db || pool;
  let saved = {};
  if (companyId != null) {
    try {
      const { rows } = await q.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'production' LIMIT 1`,
        [companyId]);
      saved = rows[0]?.settings || {};
    } catch { saved = {}; }
  }
  const out = { ...PRODUCTION_SETTING_DEFAULTS };
  for (const k of Object.keys(out)) {
    if (saved[k] === undefined || saved[k] === null || saved[k] === '') continue;
    const d = PRODUCTION_SETTING_DEFAULTS[k];
    if (typeof d === 'boolean') out[k] = saved[k] === true || saved[k] === 'true';
    else if (typeof d === 'number') { const n = Number(saved[k]); if (Number.isFinite(n) && n >= 0) out[k] = n; }
    else out[k] = saved[k];
  }
  return out;
}
