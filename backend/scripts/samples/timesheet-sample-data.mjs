/**
 * Timesheet sample data (Timesheet audit, 2026-11-25 — owner: keep 1–2
 * "(Sample)" rows on every page so it can be seen working).
 *
 * Before this the timesheet had NO entries at all and no live employee was on
 * any project, so every Timesheet page was empty and nothing could be tried.
 *
 * Adds (company 1), only for the three "(Sample)" employees EMP041–043
 * (reporting manager EMP002):
 *   Projects : "Line 2 Automation (Sample)"  PRJ-SAMPLE-01   active, PM EMP002
 *              "AMC Service Visits (Sample)" PRJ-SAMPLE-02   active, PM EMP002
 *   Team     : Karthik 60 % / 40 % on both (shows the automatic split),
 *              Priya 100 % on 01, Suresh 100 % on 02
 *   Weeks    : built by the real My Timesheet service from their attendance —
 *              3 weeks ago + 2 weeks ago approved by EMP002, last week submitted
 *              (waiting in EMP002's Approvals), Priya's last week sent back with
 *              a reason, this week a draft for Karthik.
 * Nothing touches real staff or payroll (timesheets never feed payroll).
 *
 * Usage (from backend/):
 *   node scripts/samples/timesheet-sample-data.mjs            add (idempotent)
 *   node scripts/samples/timesheet-sample-data.mjs --status   counts
 *   node scripts/samples/timesheet-sample-data.mjs --remove   delete all of it
 */
import pool from '../../src/config/db.js';
import { saveWeek } from '../../src/modules/timesheets/autoTimesheet.service.js';
import timesheetRepository from '../../src/modules/timesheets/repositories/timesheet.repository.js';
import { recalculateProjectCost } from '../../src/modules/projects/services/projectCostRollup.service.js';
import { todayIST } from '../../src/modules/payroll/payroll.service.js';

const CO = 1;
const CODES = ['PRJ-SAMPLE-01', 'PRJ-SAMPLE-02'];
const arg = process.argv[2] || '';

async function sampleProjects() {
  const { rows } = await pool.query(
    `SELECT id, project_code FROM projects WHERE company_id = $1 AND project_code = ANY($2) AND project_name ILIKE '%(Sample)%'`,
    [CO, CODES]);
  return rows;
}

async function status() {
  const p = await sampleProjects();
  const ids = p.map(x => x.id);
  const { rows: [m] } = await pool.query(`SELECT COUNT(*)::int n FROM project_members WHERE project_id = ANY($1::int[])`, [ids]);
  const { rows: e } = await pool.query(
    `SELECT status, COUNT(*)::int n FROM timesheet_entries WHERE project_id = ANY($1::int[]) AND deleted_at IS NULL GROUP BY 1`, [ids]);
  console.log({ projects: p.length, members: m.n, entries: Object.fromEntries(e.map(r => [r.status, r.n])) });
}

async function remove() {
  const ids = (await sampleProjects()).map(x => x.id);
  if (!ids.length) { console.log('No sample projects.'); return; }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = await client.query(`DELETE FROM timesheet_entries WHERE project_id = ANY($1::int[])`, [ids]);
    const b = await client.query(`DELETE FROM project_members WHERE project_id = ANY($1::int[])`, [ids]);
    // Cost rollup rows written by the approvals, if that table exists.
    await client.query(`DELETE FROM project_costs WHERE project_id = ANY($1::int[])`, [ids]).catch(() => {});
    const c = await client.query(`DELETE FROM projects WHERE id = ANY($1::int[])`, [ids]);
    await client.query('COMMIT');
    console.log(`Removed ${a.rowCount} entries, ${b.rowCount} members, ${c.rowCount} projects.`);
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

async function add() {
  if ((await sampleProjects()).length) { console.log('Samples already present — nothing added.'); await status(); return; }
  const { rows: emps } = await pool.query(
    `SELECT id, office_id, reporting_manager_id FROM employees
      WHERE company_id = $1 AND office_id IN ('EMP041','EMP042','EMP043') AND name ILIKE '%(Sample)%' ORDER BY office_id`, [CO]);
  if (emps.length !== 3) throw new Error('The three (Sample) employees EMP041–043 are missing — run attendance-sample-data.mjs first');
  const [karthik, priya, suresh] = emps;
  const manager = karthik.reporting_manager_id;
  if (!manager) throw new Error('Sample employees have no reporting manager');

  const { rows: [w] } = await pool.query(
    `SELECT to_char(date_trunc('week', $1::date), 'YYYY-MM-DD') AS this_week,
            to_char(date_trunc('week', $1::date) - interval '7 days', 'YYYY-MM-DD') AS w1,
            to_char(date_trunc('week', $1::date) - interval '14 days', 'YYYY-MM-DD') AS w2,
            to_char(date_trunc('week', $1::date) - interval '21 days', 'YYYY-MM-DD') AS w3,
            to_char(date_trunc('week', $1::date) - interval '60 days', 'YYYY-MM-DD') AS member_from`, [todayIST()]);

  const proj = {};
  for (const [code, name, desc] of [
    ['PRJ-SAMPLE-01', 'Line 2 Automation (Sample)', 'Sample project for the Timesheet pages — PLC panel build and commissioning.'],
    ['PRJ-SAMPLE-02', 'AMC Service Visits (Sample)', 'Sample project for the Timesheet pages — annual maintenance visits.'],
  ]) {
    const { rows: [p] } = await pool.query(
      `INSERT INTO projects (company_id, project_code, project_name, description, status, start_date, project_manager_id)
       VALUES ($1, $2, $3, $4, 'active', $5::date, $6) RETURNING id`, [CO, code, name, desc, w.member_from, manager]);
    proj[code] = p.id;
  }
  const team = [
    [proj['PRJ-SAMPLE-01'], karthik.id, 'Controls Engineer', 60],
    [proj['PRJ-SAMPLE-02'], karthik.id, 'Service Support', 40],
    [proj['PRJ-SAMPLE-01'], priya.id, 'Quality Inspector', 100],
    [proj['PRJ-SAMPLE-02'], suresh.id, 'Service Engineer', 100],
  ];
  for (const [pid, eid, role, pct] of team) {
    await pool.query(
      `INSERT INTO project_members (company_id, project_id, employee_id, role_in_project, allocation_pct, billing_rate, is_billable, start_date)
       VALUES ($1, $2, $3, $4, $5, 0, true, $6::date)`, [CO, pid, eid, `${role} (Sample)`, pct, w.member_from]);
  }

  // Weeks, through the real service: rows = the attendance pre-fill.
  const { getWeek } = await import('../../src/modules/timesheets/autoTimesheet.service.js');
  const prefill = async (eid, week) => {
    const g = await getWeek(eid, CO, week);
    return g.days.flatMap(d => Object.entries(d.split).map(([pid, h]) => ({ work_date: d.date, project_id: Number(pid), hours: h })));
  };
  const submit = async (eid, week) => saveWeek(eid, CO, week, await prefill(eid, week), { submit: true });
  const idsOf = async (eid, week) => (await pool.query(
    `SELECT id FROM timesheet_entries WHERE employee_id = $1 AND deleted_at IS NULL AND status = 'submitted'
        AND work_date BETWEEN $2::date AND $2::date + 6`, [eid, week])).rows.map(r => r.id);

  for (const e of emps) {
    for (const week of [w.w3, w.w2]) {
      await submit(e.id, week);
      await timesheetRepository.approveEntries(await idsOf(e.id, week), manager, CO);
    }
    await submit(e.id, w.w1);
  }
  // Priya's last week sent back with a reason.
  await timesheetRepository.rejectEntries(await idsOf(priya.id, w.w1), manager,
    '(Sample) Thursday shows 9 h but you were at the supplier audit in the afternoon — please correct.', CO);
  // Karthik's current week kept as a draft.
  await saveWeek(karthik.id, CO, w.this_week, await prefill(karthik.id, w.this_week), { submit: false });

  for (const pid of Object.values(proj)) await recalculateProjectCost(pid).catch(e => console.warn('cost rollup:', e.message));
  console.log('Timesheet samples added.');
  await status();
}

try {
  if (arg === '--status') await status();
  else if (arg === '--remove') await remove();
  else await add();
} finally {
  await pool.end();
}
