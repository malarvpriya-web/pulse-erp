/**
 * travelAttendance.js — tour days reach attendance (27 Nov 26).
 *
 * An employee on an approved trip is away from the punching machine, so the
 * night auto-absent job used to mark every tour day Absent (LOP in payroll).
 * Now, when a trip is APPROVED, each of its working days gets an attendance row
 *   status 'on_duty', work_mode 'tour', source 'travel_sync', remarks 'On tour — TR-…'
 * the same way approved leave writes 'on_leave' rows (source 'leave_sync').
 * 'on_duty' is already a PRESENT status everywhere (statusSets.js, analytics,
 * leave accrual), so payroll treats tour days as worked days.
 *
 * Rules:
 *  - weekly offs and holidays (company or the employee's zone) are skipped;
 *  - a day the employee really punched (present / late / half day, machine or
 *    app) is never touched, nor a day on leave, nor a frozen day;
 *  - an 'absent' row written by the auto-absent job IS replaced (the trip was
 *    approved after the night run, or approved late);
 *  - cancelling the trip removes ONLY the rows this sync wrote (from today on
 *    when the trip had already started), then re-syncs
 *    any other approved trip of that employee overlapping those dates.
 */
import pool from '../shared/db.js';
import { getWeekendDays, dayIsWeekend } from '../../shared/weekend.js';

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dateOnly = (v) => (v instanceof Date ? iso(v) : String(v || '').slice(0, 10));

function* daysOf(from, to) {
  const start = new Date(`${dateOnly(from)}T00:00:00`);
  const end = new Date(`${dateOnly(to || from)}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
  // A runaway date range (typo of a year) must not write hundreds of rows.
  if ((end - start) / 86400000 > 120) return;
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) yield iso(d);
}

/** Write the tour days of one approved trip. Returns the number of days marked. */
export async function syncTripToAttendance(trip, db = pool) {
  try {
    if (!trip || trip.status !== 'Approved' || !trip.employee_id || !trip.from_date) return 0;
    const { rows: [emp] } = await db.query('SELECT company_id, zone_id FROM employees WHERE id = $1', [trip.employee_id]);
    const companyId = trip.company_id ?? emp?.company_id ?? null;
    const weekend = await getWeekendDays(companyId);
    const label = `On tour — ${trip.request_number || `TR-${trip.id}`}${trip.destination ? ` (${trip.destination})` : ''}`;
    let marked = 0;
    for (const day of daysOf(trip.from_date, trip.to_date)) {
      if (dayIsWeekend(day, weekend)) continue;
      const { rows: hol } = await db.query(
        `SELECT 1 FROM holidays WHERE date = $1::date AND (company_id = $2 OR company_id IS NULL)
            AND (zone_id IS NULL OR zone_id = $3) LIMIT 1`, [day, companyId, emp?.zone_id ?? null]);
      if (hol.length) continue;
      const { rowCount } = await db.query(`
        INSERT INTO attendance_records (employee_id, attendance_date, status, work_mode, company_id, source, remarks)
        VALUES ($1, $2::date, 'on_duty', 'tour', $3, 'travel_sync', $4)
        ON CONFLICT (employee_id, attendance_date) DO UPDATE
           SET status = 'on_duty', work_mode = 'tour', source = 'travel_sync', remarks = EXCLUDED.remarks, updated_at = NOW()
         WHERE COALESCE(attendance_records.is_frozen, FALSE) = FALSE
           AND attendance_records.check_in_time IS NULL
           AND (attendance_records.source IN ('auto_absent', 'travel_sync')
                OR LOWER(COALESCE(attendance_records.status, '')) = 'absent' AND attendance_records.source IS DISTINCT FROM 'manual')`,
        [trip.employee_id, day, companyId, label]);
      marked += rowCount;
    }
    return marked;
  } catch (err) {
    console.error('[travel-attendance] sync failed:', err.message);
    return 0;
  }
}

/** Undo a trip's tour days (cancel). Days already frozen for payroll stay. */
export async function reverseTripAttendance(trip, db = pool) {
  try {
    if (!trip?.employee_id || !trip.from_date) return 0;
    // A trip cancelled after it started keeps the days already travelled.
    const today = iso(new Date());
    const start = dateOnly(trip.from_date);
    const from = start < today ? today : start;
    const to = dateOnly(trip.to_date || trip.from_date);
    if (to < from) return 0;
    const label = `On tour — ${trip.request_number || `TR-${trip.id}`}`;
    const { rowCount } = await db.query(`
      DELETE FROM attendance_records
       WHERE employee_id = $1 AND attendance_date BETWEEN $2::date AND $3::date
         AND source = 'travel_sync' AND (remarks = $4 OR remarks LIKE $4 || ' (%')
         AND COALESCE(is_frozen, FALSE) = FALSE`,
      [trip.employee_id, from, to, label]);
    // Another approved trip on the same dates keeps its days.
    const { rows: others } = await db.query(`
      SELECT * FROM travel_requests
       WHERE employee_id = $1 AND id <> $2 AND status = 'Approved'
         AND from_date <= $4::date AND COALESCE(to_date, from_date) >= $3::date`,
      [trip.employee_id, trip.id, from, to]);
    for (const o of others) await syncTripToAttendance(o, db);
    return rowCount;
  } catch (err) {
    console.error('[travel-attendance] reverse failed:', err.message);
    return 0;
  }
}

/** Is this employee on an approved trip that day? (for the auto-absent job) */
export const ON_TOUR_SQL = (empCol = 'e.id', dayParam = '$1') => `EXISTS (
  SELECT 1 FROM travel_requests tr
   WHERE tr.employee_id = ${empCol} AND tr.status = 'Approved'
     AND ${dayParam}::date BETWEEN tr.from_date AND COALESCE(tr.to_date, tr.from_date))`;

export default { syncTripToAttendance, reverseTripAttendance, ON_TOUR_SQL };
