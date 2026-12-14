/**
 * teamReports.service.js — Utilization and Weekly Report (Timesheet audit 2026-11-25).
 *
 * What was wrong before:
 *  - Utilization divided every person's hours by a fixed 160 h, whatever the
 *    period (a 7-day "week" showed 25 % for a full week), listed every employee
 *    in the company (test rows at 0 %), and counted rejected hours.
 *  - Weekly Report's "not submitted" list filtered status IN ('active', …) —
 *    employees are stored 'Active' — so it was ALWAYS empty; it showed Mon–Fri
 *    only (Saturday is a working day here), marked drafts "Pending" like
 *    submitted weeks, charted six hard-coded department names, and its "Send
 *    Reminder" button only showed a toast.
 *
 * Now:
 *  - Capacity = the person's working days in the period (company weekend rule
 *    incl. 2nd/4th-Saturday offs, minus holidays of their zone, minus approved
 *    leave; half-day leave = half) × the standard day (attendance settings).
 *  - People = everyone on an active project in the period, plus anyone who
 *    booked hours in it. Rejected hours never count.
 *  - Weekly status is the same weekStatus() My Timesheet shows.
 *
 * Dates are 'YYYY-MM-DD' strings; never `new Date('Y-M-D')` (UTC midnight).
 */
import pool from '../shared/db.js';
import { getShiftRule } from '../../shared/attendanceRules.js';
import { getWeekendDays, dayIsWeekend } from '../../shared/weekend.js';
import { isExitedSql } from '../../shared/employeeStatus.js';
import notificationsRepository from '../notifications/repositories/notifications.repository.js';
import { todayIST } from '../payroll/payroll.service.js';
import { weekOf, weekStatus, TimesheetError } from './autoTimesheet.service.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

/** [from, to] for a named period, ending today (IST). */
export async function periodRange(period, from, to, db = pool) {
  const today = todayIST();
  if (period === 'custom') {
    if (!DATE.test(String(from || '')) || !DATE.test(String(to || '')) || from > to) {
      throw new TimesheetError(400, 'from and to must be dates (YYYY-MM-DD), from ≤ to', 'BAD_RANGE');
    }
    if (Number(to.slice(0, 4)) - Number(from.slice(0, 4)) > 2) {
      throw new TimesheetError(400, 'A custom range can span at most two years', 'BAD_RANGE');
    }
    return { from, to };
  }
  const unit = { week: 'week', month: 'month', last_month: 'month', quarter: 'quarter' }[period] || 'month';
  const { rows: [r] } = await db.query(
    `SELECT to_char(CASE WHEN $2 = 'last_month' THEN date_trunc('month', $1::date) - interval '1 month'
                         ELSE date_trunc($3, $1::date) END, 'YYYY-MM-DD') AS f,
            to_char(CASE WHEN $2 = 'last_month' THEN date_trunc('month', $1::date) - interval '1 day'
                         ELSE $1::date END, 'YYYY-MM-DD') AS t`,
    [today, period, unit]);
  return { from: r.f, to: r.t };
}

/**
 * Whose rows a caller sees (owner, 2026-11-25): admin / HR the whole company
 * (managerId null); anyone else only their TEAM — people who report to them,
 * plus members of projects they manage — never themselves. Same team rule as
 * Approvals (reporting line or project manager). managerId 0 = nobody.
 */
const TEAM_SQL = (n) => {
  const p = `$${n}`;
  return `(${p}::int IS NULL OR (e.id <> ${p} AND (e.reporting_manager_id = ${p}
     OR EXISTS (SELECT 1 FROM project_members tm JOIN projects tp ON tp.id = tm.project_id
                 WHERE tm.employee_id = e.id AND tp.project_manager_id = ${p} AND tp.deleted_at IS NULL)
     OR EXISTS (SELECT 1 FROM timesheet_entries ct JOIN marketing_campaigns cc ON cc.id = ct.campaign_id
                 WHERE ct.employee_id = e.id AND cc.owner_id = ${p} AND ct.deleted_at IS NULL))))`;
};

/** People who should be on the report for [from, to]: on an active project, or booked hours. */
async function peopleFor(companyId, from, to, db, managerId = null) {
  const { rows } = await db.query(
    `SELECT e.id, e.name, e.office_id, COALESCE(e.department, '—') AS department, e.zone_id, e.reporting_manager_id
       FROM employees e
      WHERE ($1::int IS NULL OR e.company_id = $1) AND e.deleted_at IS NULL
        AND NOT (${isExitedSql('e.status')})
        AND (EXISTS (SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id
                      WHERE pm.employee_id = e.id AND p.status = 'active' AND p.deleted_at IS NULL
                        AND (pm.start_date IS NULL OR pm.start_date <= $3::date)
                        AND (pm.end_date IS NULL OR pm.end_date >= $2::date))
             OR EXISTS (SELECT 1 FROM timesheet_entries te
                         WHERE te.employee_id = e.id AND te.deleted_at IS NULL
                           AND te.work_date BETWEEN $2::date AND $3::date))
        AND ${TEAM_SQL(4)}
      ORDER BY e.name`,
    [companyId ?? null, from, to, managerId ?? null]);
  return rows;
}

/** Working hours each person could have booked in [from, to]. */
async function capacityFor(people, companyId, from, to, db) {
  if (!people.length) return new Map();
  const [weekend, rule, { rows: days }] = await Promise.all([
    getWeekendDays(companyId),
    getShiftRule(companyId, db),
    db.query(`SELECT to_char(d, 'YYYY-MM-DD') AS d FROM generate_series($1::date, $2::date, interval '1 day') d`, [from, to]),
  ]);
  const working = days.map(r => r.d).filter(d => !dayIsWeekend(d, weekend));
  const ids = people.map(p => p.id);
  const [{ rows: hol }, { rows: lv }] = await Promise.all([
    db.query(
      `SELECT e.id, to_char(h.date, 'YYYY-MM-DD') AS d
         FROM employees e JOIN holidays h
           ON h.date BETWEEN $2::date AND $3::date
          AND ($4::int IS NULL OR h.company_id = $4 OR h.company_id IS NULL)
          AND (h.zone_id IS NULL OR h.zone_id = e.zone_id)
        WHERE e.id = ANY($1::int[])`, [ids, from, to, companyId ?? null]),
    db.query(
      `SELECT la.employee_id AS id, to_char(d, 'YYYY-MM-DD') AS d, COALESCE(la.half_day, false) AS half
         FROM leave_applications la,
              generate_series(GREATEST(la.start_date, $2::date), LEAST(la.end_date, $3::date), interval '1 day') d
        WHERE la.employee_id = ANY($1::int[]) AND la.status = 'approved' AND la.deleted_at IS NULL
          AND la.start_date <= $3::date AND la.end_date >= $2::date`, [ids, from, to]),
  ]);
  const holSet = new Set(hol.map(r => `${r.id}|${r.d}`));
  const leave = new Map(lv.map(r => [`${r.id}|${r.d}`, r.half ? 0.5 : 1]));
  const out = new Map();
  for (const p of people) {
    let dayCount = 0;
    for (const d of working) {
      if (holSet.has(`${p.id}|${d}`)) continue;
      dayCount += 1 - (leave.get(`${p.id}|${d}`) || 0);
    }
    out.set(p.id, { working_days: dayCount, capacity: r1(dayCount * rule.workHours) });
  }
  out.fullDay = rule.workHours;
  return out;
}

/** GET /timesheets/utilization */
export async function utilization(companyId, { period = 'month', from, to, managerId = null } = {}, db = pool) {
  const range = await periodRange(period, from, to, db);
  const people = await peopleFor(companyId, range.from, range.to, db, managerId);
  const cap = await capacityFor(people, companyId, range.from, range.to, db);
  const { rows: hrs } = await db.query(
    `SELECT employee_id AS id,
            SUM(hours_worked)::float AS logged,
            SUM(hours_worked) FILTER (WHERE status = 'approved')::float AS approved,
            SUM(hours_worked) FILTER (WHERE is_billable)::float AS billable
       FROM timesheet_entries
      WHERE deleted_at IS NULL AND status <> 'rejected'
        AND work_date BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR company_id = $3)
      GROUP BY employee_id`, [range.from, range.to, companyId ?? null]);
  const byId = new Map(hrs.map(r => [Number(r.id), r]));
  const rows = people.map(p => {
    const h = byId.get(Number(p.id)) || {};
    const c = cap.get(p.id) || { capacity: 0, working_days: 0 };
    const logged = r1(h.logged);
    return {
      employee_id: p.id, name: p.name || `Employee ${p.id}`, office_id: p.office_id, department: p.department,
      working_days: c.working_days, total_hours: c.capacity,
      logged_hours: logged, approved_hours: r1(h.approved), billable_hours: r1(h.billable),
      utilization_pct: c.capacity > 0 ? r1((logged / c.capacity) * 100) : 0,
      billable_pct: logged > 0 ? r1((r1(h.billable) / logged) * 100) : 0,
    };
  }).sort((a, b) => b.utilization_pct - a.utilization_pct);
  return { ...range, full_day_hours: cap.fullDay ?? null, rows };
}

const STATUS_LABEL = {
  not_started: 'Not started', draft: 'Draft', submitted: 'Submitted',
  approved: 'Approved', part_approved: 'Part approved', rejected: 'Rejected',
};
const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/** GET /timesheets/weekly-report */
export async function weeklyReport(companyId, weekStart, { managerId = null } = {}, db = pool) {
  const w = await weekOf(weekStart, db);
  const people = await peopleFor(companyId, w.week_start, w.week_end, db, managerId);
  const [{ rows: entries }, { rows: [due] }] = await Promise.all([
    db.query(
      `SELECT te.employee_id, te.status, te.is_billable, te.hours_worked::float AS hours,
              EXTRACT(ISODOW FROM te.work_date)::int AS dow, te.submitted_at, te.rejection_reason,
              COALESCE(p.project_name, 'Campaign: ' || mc.name) AS project_name
         FROM timesheet_entries te LEFT JOIN projects p ON p.id = te.project_id
         LEFT JOIN marketing_campaigns mc ON mc.id = te.campaign_id
        WHERE te.deleted_at IS NULL AND te.work_date BETWEEN $1::date AND $2::date
          AND ($3::int IS NULL OR te.company_id = $3)
          AND te.employee_id = ANY($4::int[])`, [w.week_start, w.week_end, companyId ?? null, people.map(p => p.id)]),
    db.query(`SELECT to_char($1::date + interval '1 day', 'YYYY-MM-DD') AS d`, [w.week_end]),
  ]);
  const byEmp = new Map();
  for (const e of entries) {
    if (!byEmp.has(e.employee_id)) byEmp.set(e.employee_id, []);
    byEmp.get(e.employee_id).push(e);
  }
  const employees = people.map(p => {
    const list = byEmp.get(p.id) || [];
    const st = weekStatus(list);
    const counted = list.filter(e => e.status !== 'rejected');
    const row = {
      id: p.id, name: p.name, office_id: p.office_id, dept: p.department,
      mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0, total: 0, billable: 0,
      status_code: st.status, status: STATUS_LABEL[st.status] || st.status,
      rejection_reason: st.rejection_reason || null, submitted: null,
    };
    for (const e of (st.status === 'rejected' ? list : counted)) {
      row[DAY_KEYS[e.dow - 1]] += e.hours;
      row.total += e.hours;
      if (e.is_billable) row.billable += e.hours;
    }
    const sub = list.map(e => e.submitted_at).filter(Boolean).sort().pop();
    if (sub) row.submitted = new Date(sub).toISOString();
    for (const k of [...DAY_KEYS, 'total', 'billable']) row[k] = r1(row[k]);
    return row;
  });
  const missing = employees
    .filter(e => !['submitted', 'approved', 'part_approved'].includes(e.status_code))
    .map(e => ({ id: e.id, name: e.name, dept: e.dept, status: e.status, due: due.d }));

  const byProject = {};
  for (const e of entries) {
    if (!e.project_name || e.status === 'rejected') continue;
    byProject[e.project_name] = (byProject[e.project_name] || 0) + e.hours;
  }
  const projTotal = Object.values(byProject).reduce((s, v) => s + v, 0);
  const project_distribution = Object.entries(byProject).sort((a, b) => b[1] - a[1])
    .map(([name, value]) => ({ name, value: r1(value), pct: projTotal > 0 ? r1((value / projTotal) * 100) : 0 }));

  const departments = [...new Set(employees.map(e => e.dept))].sort();
  const daily_by_dept = DAY_KEYS.map((k, i) => ({
    day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i],
    ...Object.fromEntries(departments.map(d => [d, r1(employees.filter(e => e.dept === d).reduce((s, e) => s + e[k], 0))])),
  }));

  return { ...w, due_on: due.d, employees, missing, project_distribution, daily_by_dept, departments };
}

/** POST /timesheets/remind — a real notification to each person (and nothing for exited / other-company ids). */
export async function remindWeek(companyId, employeeIds, weekStart, { managerId = null } = {}, db = pool) {
  const w = await weekOf(weekStart, db);
  const ids = [...new Set((Array.isArray(employeeIds) ? employeeIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new TimesheetError(400, 'employee_ids must be a non-empty list', 'BAD_IDS');
  if (ids.length > 500) throw new TimesheetError(400, 'Too many people in one reminder', 'BAD_IDS');
  const { rows } = await db.query(
    `SELECT DISTINCT ON (e.id) e.id, u.id AS user_id
       FROM employees e JOIN users u ON u.employee_id = e.id AND u.is_active = true
      WHERE e.id = ANY($1::int[]) AND ($2::int IS NULL OR e.company_id = $2)
        AND ${TEAM_SQL(3)}
        AND e.deleted_at IS NULL AND NOT (${isExitedSql('e.status')})
      ORDER BY e.id, u.id`, [ids, companyId ?? null, managerId ?? null]);
  let sent = 0;
  for (const r of rows) {
    const ok = await notificationsRepository.create({
      user_id: r.user_id, title: `Timesheet reminder — week of ${w.week_start}`,
      message: `Please check and submit your timesheet for the week of ${w.week_start} in My Timesheet. It is already filled in from your attendance.`,
      module_name: 'timesheets', reference_id: null, notification_type: 'info',
    }).then(() => true).catch(() => false);
    if (ok) sent++;
  }
  // not_reached = outside the caller's team, exited, or without an active login.
  return { requested: ids.length, sent, no_login: ids.length - rows.length };
}
