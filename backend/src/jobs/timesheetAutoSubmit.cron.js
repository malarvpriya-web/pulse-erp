import cron from 'node-cron';
import pool from '../config/db.js';
import { runJob } from './jobRun.js';
import { todayIST } from '../modules/payroll/payroll.service.js';
import { autoSubmitWeek, autoApproveStale, timesheetSettings } from '../modules/timesheets/autoTimesheet.service.js';
import { recalculateProjectCost } from '../modules/projects/services/projectCostRollup.service.js';

/**
 * timesheetAutoSubmit — every Monday 10:00 IST (2026-11-11).
 *
 * Submits LAST week's timesheet for everyone on an active project who did not
 * submit it: their own drafts as they are, otherwise the week pre-filled from
 * attendance (see autoTimesheet.service.js). Submitted, approved and sent-back
 * weeks are left alone. The employee and their reporting manager are told.
 *
 * Both steps follow Timesheet Settings (2026-11-25): "Auto-submit" can be
 * switched off per company, and "Auto-approve after N days" (0 = off) is
 * applied by the daily job below.
 */
async function companiesOnProjects() {
  const { rows } = await pool.query(
    `SELECT DISTINCT p.company_id FROM project_members pm JOIN projects p ON p.id = pm.project_id
      WHERE p.company_id IS NOT NULL AND p.deleted_at IS NULL AND p.status = 'active'`);
  return rows.map(r => r.company_id);
}

export function runTimesheetAutoSubmitNow({ today = todayIST() } = {}) {
  return runJob('timesheetAutoSubmit', async () => {
    const { rows: [w] } = await pool.query(
      `SELECT to_char(date_trunc('week', $1::date) - interval '7 days', 'YYYY-MM-DD') AS last_week`, [today]);
    const totals = { week: w.last_week, companies: 0, switched_off: 0, employees: 0, submitted: 0, prefilled: 0, skipped: 0, empty: 0, failed: 0 };
    for (const company_id of await companiesOnProjects()) {
      try {
        if (!(await timesheetSettings(company_id)).auto_submit) { totals.switched_off++; continue; }
        const r = await autoSubmitWeek(company_id, w.last_week);
        totals.companies++;
        for (const k of ['employees', 'submitted', 'prefilled', 'skipped', 'empty', 'failed']) totals[k] += r[k];
      } catch (e) {
        totals.failed++;
        console.error(`[job:timesheetAutoSubmit] company ${company_id}: ${e.message}`);
      }
    }
    return totals;
  });
}

export function runTimesheetAutoApproveNow() {
  return runJob('timesheetAutoApprove', async () => {
    const totals = { companies: 0, approved: 0, failed: 0 };
    const { rows } = await pool.query(
      `SELECT DISTINCT company_id FROM timesheet_entries
        WHERE status = 'submitted' AND deleted_at IS NULL AND company_id IS NOT NULL`);
    for (const { company_id } of rows) {
      try {
        const { auto_approve_after_days: days } = await timesheetSettings(company_id);
        if (!days) continue;
        const r = await autoApproveStale(company_id, days);
        totals.companies++; totals.approved += r.approved;
        for (const pid of r.projectIds) await recalculateProjectCost(pid).catch(() => {});
      } catch (e) {
        totals.failed++;
        console.error(`[job:timesheetAutoApprove] company ${company_id}: ${e.message}`);
      }
    }
    return totals;
  });
}

export function startTimesheetAutoSubmitCron() {
  cron.schedule('0 10 * * 1', () => { runTimesheetAutoSubmitNow(); }, { timezone: 'Asia/Kolkata' });
  cron.schedule('30 10 * * *', () => { runTimesheetAutoApproveNow(); }, { timezone: 'Asia/Kolkata' });
  console.log('🗓️ Timesheet cron started (auto-submit Mondays 10:00 IST; auto-approve check daily 10:30 IST)');
}
