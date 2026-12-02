/**
 * budgetAlerts.service.js — tell Finance when a department's spend crosses its
 * budget (1 Dec 26). Spend = posted ledger + open purchase orders (see
 * budgetFigures.service.js). Each budget remembers the last level announced
 * (alerted_level: 0 / alert_pct / 100) so a crossing is announced once, not on
 * every page load; dropping back below just records the lower level.
 *
 * Never throws — an alert must not break the action that triggered it.
 */
import pool from '../db.js';
import notificationsRepository from '../../notifications/repositories/notifications.repository.js';
import { budgetPositions, currentFy } from './budgetFigures.service.js';

const fmt = (v) => `₹${Math.round(Number(v) || 0).toLocaleString('en-IN')}`;

/** Active users of the company whose roles carry finance:approve. */
export async function financeApprovers(companyId, db = pool) {
  const { rows } = await db.query(`
    SELECT DISTINCT u.id FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN role_permissions rp ON rp.role_id = ur.role_id AND rp.module = 'finance' AND rp.can_approve = TRUE
     WHERE u.is_active = TRUE
       AND ($1::int IS NULL OR u.company_id = $1
            OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1))`,
    [companyId ?? null]);
  return rows.map(r => r.id);
}

export async function notifyUsers(userIds, { title, message, type, referenceId }) {
  for (const id of new Set(userIds.filter(Boolean))) {
    await notificationsRepository.create({
      user_id: id, title, message, module_name: 'finance', reference_id: referenceId ?? null, notification_type: type,
    }).catch(() => {});
  }
}

/** Re-check every counted budget of the FY and announce new crossings. */
export async function checkBudgetAlerts(companyId, financialYear = currentFy().label, db = pool) {
  try {
    const pos = await budgetPositions({ companyId, financialYear, db });
    let approvers = null;
    for (const b of pos.budgets) {
      if (String(b.status) !== 'approved' || !(b.total_amount > 0)) continue;
      const usedPct = b.used_pct ?? 0;
      const alertPct = Number(b.alert_pct) || 90;
      const level = usedPct > 100 ? 100 : usedPct >= alertPct ? alertPct : 0;
      const prev = Number(b.alerted_level) || 0;
      if (level === prev) continue;
      await db.query('UPDATE budgets SET alerted_level = $1 WHERE id = $2', [level, b.id]);
      if (level < prev) continue;
      approvers = approvers || await financeApprovers(companyId, db);
      await notifyUsers([...approvers, b.created_by], {
        title: level === 100 ? `Budget exceeded — ${b.department}` : `Budget at ${Math.round(usedPct)}% — ${b.department}`,
        message: `${b.department} FY ${b.financial_year}: ${fmt(b.actual)} spent + ${fmt(b.committed)} on open POs of ${fmt(b.total_amount)} budget.`,
        type: 'budget_alert', referenceId: b.id,
      });
    }
  } catch (err) {
    console.error('[budget-alerts] check failed:', err.message);
  }
}

/** Every company with a counted budget this FY. Used by the daily cron. */
export async function checkAllBudgetAlerts(db = pool) {
  const fy = currentFy().label;
  const { rows } = await db.query(
    `SELECT DISTINCT company_id FROM budgets WHERE financial_year = $1 AND status = 'approved' AND deleted_at IS NULL`, [fy]);
  for (const r of rows) await checkBudgetAlerts(r.company_id, fy, db);
}

export default { checkBudgetAlerts, checkAllBudgetAlerts, financeApprovers, notifyUsers };
