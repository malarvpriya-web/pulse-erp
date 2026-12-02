/**
 * attendance.cron.js — Auto-absent marking + auto-checkout for Pulse ERP
 * Runs:
 *   - Auto-absent: daily at 23:45 IST
 *   - Auto-checkout: checks every 30 minutes for employees past their auto_checkout_time
 */
import cron from 'node-cron';
import pool from '../modules/shared/db.js';
import { getFullDayHours } from '../shared/attendanceRules.js';
import { getWeekendDays, dayIsWeekend } from '../shared/weekend.js';
import { ON_TOUR_SQL } from '../modules/travel/travelAttendance.js';
import notificationsRepository from '../modules/notifications/repositories/notifications.repository.js';

// ── Helper: write to attendance_audit_logs ──────────────────────────────────
async function auditLog(companyId, employeeId, action, data) {
  try {
    await pool.query(
      `INSERT INTO attendance_audit_logs (company_id, employee_id, action, after_data, performed_by)
       VALUES ($1,$2,$3,$4,NULL)`,
      [companyId, employeeId, action, JSON.stringify(data)]
    );
  } catch { /* non-blocking */ }
}

// Did today's machine / CSV punches reach Pulse for this company? (§278.2)
export async function todaysPunchesArrived(companyId, day) {
  const { rows } = await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM biometric_devices
               WHERE company_id = $1 AND NULLIF(TRIM(ip_address), '') IS NOT NULL
                 AND last_sync IS NOT NULL AND last_sync::date = $2::date) AS synced_today,
      EXISTS (SELECT 1 FROM biometric_logs
               WHERE company_id = $1 AND punch_time::date = $2::date) AS punches_today
  `, [companyId, day]).catch(() => ({ rows: [] }));
  return !!(rows[0]?.synced_today && rows[0]?.punches_today);
}

// ── Auto-absent: mark all employees without a record for today as absent ────
export async function runAutoAbsent() {
  // The business-day date (the process clock is pinned to APP_TIMEZONE), not
  // the UTC date — they differ between 00:00 and 05:30 IST.
  const today = new Date().toLocaleDateString('en-CA');
  console.log(`[attendance.cron] Auto-absent run for ${today}`);
  try {
    // Every company that has current employees. This used to walk the
    // settings rows and read working days with `company_id = $1`, which never
    // matched the global row — so every company got a hardcoded Mon–Fri. The
    // work week now comes from shared/weekend.js like everywhere else (§278).
    const companies = await pool.query(`
      SELECT DISTINCT company_id FROM employees
       WHERE company_id IS NOT NULL AND deleted_at IS NULL AND LOWER(status) IN ('active','probation')
    `).catch(() => ({ rows: [] }));

    for (const { company_id: companyId } of companies.rows) {
      // Skip if today is a weekly off for this company
      if (dayIsWeekend(today, await getWeekendDays(companyId))) continue;

      // Office staff punch on the machine (§278). Until the company has a
      // machine with an address, nobody CAN punch, so "no record" is not an
      // absence — marking it would put false LOP into payroll every night.
      // (This job never marked anyone before §278: its leave check named
      // leave_applications.from_date/to_date, which do not exist, and the
      // error was swallowed.)
      const { rows: machines } = await pool.query(
        `SELECT 1 FROM biometric_devices WHERE company_id = $1 AND NULLIF(TRIM(ip_address), '') IS NOT NULL LIMIT 1`,
        [companyId]).catch(() => ({ rows: [] }));
      if (!machines.length) continue;

      // §278.2: a machine that was offline, unplugged or failing to sync all day
      // looks exactly like "nobody came in" — and this job would then mark the
      // whole office absent (LOP in payroll). Only mark absences when today's
      // punches actually reached Pulse: a machine synced successfully today
      // (last_sync is set only on success) AND at least one punch for today
      // arrived (machine or CSV). Otherwise skip and leave a note in the
      // attendance audit log so HR sees why nobody was marked.
      if (!(await todaysPunchesArrived(companyId, today))) {
        console.warn(`[attendance.cron] Auto-absent SKIPPED for company ${companyId} on ${today}: no successful machine sync / no punches today`);
        await auditLog(companyId, null, 'auto_absent_skipped', {
          date: today,
          reason: 'No punch machine synced successfully today, or no punches arrived — absences were not marked. Check the machine, sync it or import a CSV, then mark absences if needed.',
        });
        continue;
      }

      // Skip if today is a company-wide holiday (no zone). A zone's holiday
      // skips only that zone's employees — below (2026-11-24).
      const holidayCheck = await pool.query(
        `SELECT 1 FROM holidays WHERE date=$1::date AND (company_id=$2 OR company_id IS NULL) AND zone_id IS NULL LIMIT 1`,
        [today, companyId]
      ).catch(() => ({ rows: [] }));
      if (holidayCheck.rows.length > 0) continue;

      const cidClause = `AND e.company_id = ${parseInt(companyId)}`;

      // Find active employees who have no attendance record today
      const { rows: unmarked } = await pool.query(`
        SELECT e.id AS employee_id, e.company_id
          FROM employees e
          LEFT JOIN attendance_records ar
            ON ar.employee_id = e.id AND ar.attendance_date = $1 AND ar.deleted_at IS NULL
         WHERE ar.id IS NULL
           AND e.deleted_at IS NULL
           AND LOWER(e.status) IN ('active','probation')
           ${cidClause}
           -- Skip employees whose zone has a holiday today
           AND NOT EXISTS (
             SELECT 1 FROM holidays h
              WHERE h.date = $1::date AND h.zone_id IS NOT NULL AND h.zone_id = e.zone_id
                AND (h.company_id = e.company_id OR h.company_id IS NULL)
           )
           -- Skip employees on approved leave
           AND NOT EXISTS (
             SELECT 1 FROM leave_applications la
              WHERE la.employee_id = e.id AND la.status = 'approved'
                AND $1::date BETWEEN la.start_date AND la.end_date
           )
           -- Skip employees on an approved trip (their tour days are written
           -- as on_duty when the trip is approved — travelAttendance.js)
           AND NOT ${ON_TOUR_SQL('e.id', '$1')}
      `, [today]).catch(() => ({ rows: [] }));

      for (const emp of unmarked) {
        await pool.query(`
          INSERT INTO attendance_records
            (employee_id, attendance_date, status, company_id, source)
          VALUES ($1,$2,'absent',$3,'auto_absent')
          ON CONFLICT (employee_id, attendance_date) DO NOTHING
        `, [emp.employee_id, today, emp.company_id]).catch(() => {});
        await auditLog(emp.company_id, emp.employee_id, 'auto_absent', { date: today, source: 'cron' });
      }
      if (unmarked.length > 0) {
        console.log(`[attendance.cron] Marked ${unmarked.length} employees absent for ${today} (company: ${companyId})`);
      }
    }
  } catch (err) {
    console.error('[attendance.cron] Auto-absent error:', err.message);
  }
}

// ── Auto-checkout: checkout employees past their auto_checkout_time ──────────
async function runAutoCheckout() {
  const today = new Date().toISOString().split('T')[0];
  const nowTime = new Date().toTimeString().slice(0,5); // HH:MM
  try {
    const companies = await pool.query(
      `SELECT company_id, auto_checkout_time FROM attendance_general_settings
        WHERE auto_checkout = TRUE AND auto_checkout_time IS NOT NULL`
    ).catch(() => ({ rows: [] }));

    for (const cfg of companies.rows) {
      const checkoutTime = String(cfg.auto_checkout_time).slice(0,5);
      if (nowTime < checkoutTime) continue; // Not yet checkout time

      const cidClause = cfg.company_id != null ? `AND e.company_id = ${parseInt(cfg.company_id)}` : '';

      // Find employees who are still checked in (no check_out_time)
      const { rows: stillIn } = await pool.query(`
        SELECT ar.id, ar.employee_id, ar.check_in_time, ar.company_id
          FROM attendance_records ar
          JOIN employees e ON e.id = ar.employee_id
         WHERE ar.attendance_date = $1
           AND ar.check_in_time IS NOT NULL
           AND ar.check_out_time IS NULL
           AND ar.deleted_at IS NULL
           ${cidClause}
      `, [today]).catch(() => ({ rows: [] }));

      for (const rec of stillIn) {
        const hours = await pool.query(
          `SELECT EXTRACT(EPOCH FROM ($1::time - $2::time)) / 3600 AS h`,
          [checkoutTime, String(rec.check_in_time).slice(0,5)]
        ).catch(() => ({ rows: [{ h: 0 }] }));
        const totalHours = Math.max(0, parseFloat(hours.rows[0]?.h || 0));
        // Full day = work + break from Attendance Settings (8.5 h), not a fixed 9.
        const otHours = Math.max(0, totalHours - await getFullDayHours(rec.company_id ?? cfg.company_id));

        await pool.query(`
          UPDATE attendance_records
             SET check_out_time=$1::time, total_hours=$2, ot_hours=$3, updated_at=NOW()
           WHERE id=$4 AND check_out_time IS NULL
        `, [checkoutTime, totalHours.toFixed(2), otHours.toFixed(2), rec.id]).catch(() => {});

        await auditLog(rec.company_id, rec.employee_id, 'auto_checkout', {
          check_out: checkoutTime, total_hours: totalHours.toFixed(2), source: 'auto_checkout_cron'
        });
      }
    }
  } catch (err) {
    console.error('[attendance.cron] Auto-checkout error:', err.message);
  }
}

// ── Schedule ─────────────────────────────────────────────────────────────────
// Auto-absent: 23:45 IST (18:15 UTC) every day
cron.schedule('45 23 * * *', runAutoAbsent, { timezone: 'Asia/Kolkata' });

// Auto-checkout: every 30 minutes
cron.schedule('*/30 * * * *', runAutoCheckout, { timezone: 'Asia/Kolkata' });

// Monthly attendance freeze reminder: 1st of each month at 09:00 IST
cron.schedule('0 9 1 * *', async () => {
  try {
    const prevMonth = new Date();
    prevMonth.setDate(0);
    const monthLabel = prevMonth.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    // Notify HR users to freeze attendance
    // Roles are many-to-many (user_roles); users.role is only the primary one.
    const { rows: hrUsers } = await pool.query(`
      SELECT DISTINCT u.id FROM users u
        JOIN user_roles ur ON ur.user_id = u.id
        JOIN roles r ON r.id = ur.role_id
       WHERE LOWER(r.code) IN ('hr','hr_manager','admin') AND u.is_active = TRUE
    `).catch(() => ({ rows: [] }));
    for (const u of hrUsers) {
      await notificationsRepository.create({
        user_id: u.id,
        title: 'Attendance Freeze Reminder',
        message: `Please freeze attendance for ${monthLabel} before processing payroll.`,
        module_name: 'attendance',
        notification_type: 'system_reminder',
      }).catch(() => {});
    }
  } catch { /* non-blocking */ }
}, { timezone: 'Asia/Kolkata' });

export default { runAutoAbsent, runAutoCheckout };
