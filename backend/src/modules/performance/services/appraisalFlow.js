/**
 * Annual appraisal flow (owner, 2026-11-25):
 *
 *   1. HR / super admin activates the year's review cycle → every working
 *      employee gets a review, is asked for their self-review of the year's
 *      achievements, and every manager is told whose appraisals are theirs.
 *   2. Employee submits the self-review           → their manager is told.
 *   3. Manager submits the review                 → the super admin is told.
 *   4. Super admin approves (or sends it back to the manager)
 *                                                 → employee (or manager) told.
 *
 * An employee with no reporting manager (the top of the tree) is reviewed by
 * the super admin directly; the super admin is told so at launch.
 *
 * Notifications are in-app (notifications table); e-mail is not configured.
 */
import pool from '../../../config/db.js';
import { performanceSettings } from '../../../shared/performanceScorecard.js';
import { logAudit } from '../../../services/AuditService.js';

// Employees who are not working any more are never sent an appraisal.
const GONE = `('exited','resigned','terminated','inactive','left','relieved','absconded','separated')`;

async function loginsOfEmployees(db, employeeIds) {
  if (!employeeIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT id, employee_id FROM users
      WHERE employee_id = ANY($1::int[]) AND COALESCE(is_active, true)`, [employeeIds]);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.employee_id)) map.set(r.employee_id, []);
    map.get(r.employee_id).push(r.id);
  }
  return map;
}

/** Active super-admin logins for the company (super admins usually carry no company). */
export async function superAdminLogins(db, companyId) {
  const { rows } = await db.query(
    `SELECT DISTINCT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id
      WHERE LOWER(r.code) IN ('super_admin','superadmin') AND COALESCE(u.is_active, true)
        AND (u.company_id IS NULL OR u.company_id = $1::int
             OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1::int))`,
    [companyId]).catch(() => ({ rows: [] }));
  return rows.map((r) => r.id);
}

async function notify(db, userIds, { title, message, type, referenceId, link }) {
  for (const id of new Set(userIds)) {
    await db.query(
      `INSERT INTO notifications (user_id, title, message, module_name, reference_id, notification_type, link)
       VALUES ($1::int, $2::varchar, $3::text, 'performance', $4::int, $5::varchar, $6)`,
      [id, title, message, referenceId ?? null, type, link]);
  }
}

/** Notify the logins of one employee. */
export async function notifyEmployee(db, employeeId, msg) {
  if (employeeId == null) return 0;
  const ids = (await loginsOfEmployees(db, [Number(employeeId)])).get(Number(employeeId)) || [];
  await notify(db, ids, msg);
  return ids.length;
}

/**
 * Finance team for approved increments (owner, 2026-11-26: "finance team only
 * can handle"): active logins whose role approves salary proposals
 * (salary_proposals:approve — finance_manager today), other than the super
 * admin / admin, who decided it.
 */
export async function financeTeamLogins(db, companyId) {
  const { rows } = await db.query(
    `SELECT DISTINCT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id
       JOIN role_permissions rp ON rp.role_id = r.id AND rp.module = 'salary_proposals' AND rp.can_approve
      WHERE LOWER(r.code) NOT IN ('super_admin','superadmin','admin') AND COALESCE(u.is_active, true)
        AND (u.company_id = $1::int
             OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1::int))`,
    [companyId]).catch(() => ({ rows: [] }));
  return rows.map((r) => r.id);
}

export async function notifyFinanceTeam(db, companyId, msg) {
  const ids = await financeTeamLogins(db, companyId);
  await notify(db, ids, msg);
  return ids.length;
}

export async function notifySuperAdmins(db, companyId, msg) {
  const ids = await superAdminLogins(db, companyId);
  await notify(db, ids, msg);
  return ids.length;
}

/**
 * Create the cycle's reviews and send it out. Idempotent: an employee who
 * already has a review in this cycle keeps it. `remind` also re-notifies
 * everyone whose step is still open.
 */
export async function launchCycle(cycle, req, { remind = false } = {}) {
  const settings = await performanceSettings(cycle.company_id);
  const notifyOn = settings.notify_review_due !== false;   // on unless switched off
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: created } = await client.query(
      `INSERT INTO performance_reviews
         (employee_id, review_cycle_id, review_period, review_type, manager_id, company_id, status, created_at, updated_at)
       SELECT e.id, $1, $2, COALESCE($3, 'annual'), e.reporting_manager_id, e.company_id, 'self_review_pending', NOW(), NOW()
         FROM employees e
        WHERE e.company_id = $4 AND e.deleted_at IS NULL
          AND LOWER(COALESCE(e.status, 'active')) NOT IN ${GONE}
          AND (e.joining_date IS NULL OR e.joining_date <= $5::date)
          AND NOT EXISTS (SELECT 1 FROM performance_reviews pr
                           WHERE pr.review_cycle_id = $1 AND pr.employee_id = e.id AND pr.deleted_at IS NULL)
       ON CONFLICT DO NOTHING
       RETURNING id, employee_id, manager_id`,
      [cycle.id, cycle.review_period, cycle.cycle_type, cycle.company_id, cycle.end_date]);

    await client.query(
      `UPDATE review_cycles SET status = 'active', launched_at = COALESCE(launched_at, NOW()),
              launched_count = (SELECT COUNT(*) FROM performance_reviews WHERE review_cycle_id = $1 AND deleted_at IS NULL),
              updated_at = NOW()
        WHERE id = $1`, [cycle.id]);

    // Who to tell: the new reviews, or (remind) every review still open.
    const { rows: open } = remind
      ? await client.query(
        `SELECT id, employee_id, manager_id, status FROM performance_reviews
          WHERE review_cycle_id = $1 AND deleted_at IS NULL AND status <> 'completed'`, [cycle.id])
      : { rows: created.map((r) => ({ ...r, status: 'self_review_pending' })) };

    let employeesTold = 0; let managersTold = 0; let adminsTold = 0;
    if (notifyOn && open.length) {
      const deadline = cycle.self_review_deadline
        ? ` by ${String(cycle.self_review_deadline instanceof Date ? cycle.self_review_deadline.toLocaleDateString('en-CA') : cycle.self_review_deadline).slice(0, 10)}` : '';
      const selfPending = open.filter((r) => ['self_review_pending', 'pending', 'draft'].includes(r.status));
      const logins = await loginsOfEmployees(client, [...new Set(open.flatMap((r) => [r.employee_id, r.manager_id]).filter(Boolean))]);
      for (const r of selfPending) {
        const ids = logins.get(r.employee_id) || [];
        await notify(client, ids, {
          title: `${cycle.name}: your self-review`,
          message: `The ${cycle.review_period} appraisal has started. Write up your achievements, challenges and learnings for the year and rate yourself${deadline}. Your attendance, leave, goals and tasks are scored for you.`,
          type: 'appraisal_self_review', referenceId: r.id, link: '/PerformanceReviews',
        });
        employeesTold += ids.length ? 1 : 0;
      }
      const byManager = new Map();
      for (const r of open) if (r.manager_id) byManager.set(r.manager_id, (byManager.get(r.manager_id) || 0) + 1);
      for (const [mgr, n] of byManager) {
        const ids = logins.get(mgr) || [];
        await notify(client, ids, {
          title: `${cycle.name}: ${n} team appraisal${n === 1 ? '' : 's'}`,
          message: `The ${cycle.review_period} appraisal has been sent to your team (${n}). Once each person submits their self-review, review it in Performance → My Reviews → My Team${cycle.manager_review_deadline ? ` before ${String(cycle.manager_review_deadline instanceof Date ? cycle.manager_review_deadline.toLocaleDateString('en-CA') : cycle.manager_review_deadline).slice(0, 10)}` : ''}.`,
          type: 'appraisal_manager_review', referenceId: cycle.id, link: '/PerformanceReviews',
        });
        managersTold += ids.length ? 1 : 0;
      }
      const noManager = open.filter((r) => !r.manager_id).length;
      adminsTold = await notifySuperAdmins(client, cycle.company_id, {
        title: `${cycle.name} sent out`,
        message: `${open.length} appraisal${open.length === 1 ? '' : 's'} sent to employees and their managers.${noManager ? ` ${noManager} ha${noManager === 1 ? 's' : 've'} no reporting manager — you review ${noManager === 1 ? 'it' : 'them'} directly.` : ''} Reviews come to Talent Decisions → Final Approval after the manager.`,
        type: 'appraisal_launched', referenceId: cycle.id, link: '/TalentDecisions',
      });
    }
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'Performance', recordId: cycle.id, recordType: 'review_cycle',
      action: remind ? 'resend' : 'launch', newData: { created: created.length, notified: open.length }, req });
    return {
      created: created.length,
      notified_employees: employeesTold,
      notified_managers: managersTold,
      notified_admins: adminsTold,
      notifications: notifyOn,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
