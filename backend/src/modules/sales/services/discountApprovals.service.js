/**
 * Quotation approvals (discount above the rule / total above the limit / a line
 * below its minimum price) — who is told, and who may decide (9 Dec 26).
 *
 * The request used to be written silently: nobody was notified and it showed
 * only on Pricing Engine → Approvals. Now the approver is told, and the request
 * also appears in the Approval Center (approvals.sources.js `quote` source),
 * whose canAct mirrors canDecide() below.
 *
 * Who decides — the same rule the decide endpoint always used
 * (shared/managerApprovalAuthz.js): the requester's reporting manager; HR/admin
 * when the requester has no active manager (or none who can log in). Nobody
 * decides their own request, except the super admin (the owner) — otherwise a
 * quotation the owner raises could never be approved by anyone.
 */
import pool from '../../../config/db.js';
import notificationsRepository from '../../notifications/repositories/notifications.repository.js';
import { activeReportingManagerId, managerCanLogIn } from '../../../shared/managerApprovalAuthz.js';

export const KIND_LABEL = {
  discount: 'Discount above the approval rule',
  value: 'Total above the approval limit',
  min_price: 'Price below the minimum',
};

async function fallbackApprovers(companyId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT u.id
       FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN employees e ON e.id = u.employee_id
      WHERE u.is_active = TRUE
        AND LOWER(r.code) IN ('super_admin', 'admin', 'sales_manager')
        AND ($1::int IS NULL OR COALESCE(e.company_id, u.company_id) = $1 OR LOWER(r.code) = 'super_admin')`,
    [companyId ?? null]);
  return rows.map(r => r.id);
}

/** Users to tell about a new request: the requester's manager, else admins / sales managers. */
export async function approverUserIds(companyId, requesterEmployeeId, requesterUserId) {
  let ids = [];
  const managerId = requesterEmployeeId != null ? await activeReportingManagerId(requesterEmployeeId) : null;
  if (managerId != null && await managerCanLogIn(managerId)) {
    const { rows } = await pool.query(
      `SELECT id FROM users WHERE employee_id = $1 AND is_active = TRUE`, [managerId]);
    ids = rows.map(r => r.id);
  }
  if (!ids.length) ids = await fallbackApprovers(companyId);
  return ids.filter(id => String(id) !== String(requesterUserId ?? ''));
}

/** Fire-and-forget: a notification failure never blocks the quotation. */
export async function notifyApprovers({ companyId, approvalId, quotationId, kind, note, requesterEmployeeId, requesterUserId }) {
  try {
    const { rows: [q] } = await pool.query(
      `SELECT quotation_number, customer_name, total_amount FROM quotations WHERE id = $1`, [quotationId]);
    const users = await approverUserIds(companyId, requesterEmployeeId, requesterUserId);
    const what = KIND_LABEL[kind] || 'Approval needed';
    const message = `${q?.quotation_number || 'A quotation'}${q?.customer_name ? ` for ${q.customer_name}` : ''}`
      + ` needs your approval — ${note || what}. Open Approvals or Sales → Pricing Engine → Approvals.`;
    for (const user_id of users) {
      await notificationsRepository.create({
        user_id, title: `Quotation approval: ${what}`, message,
        module_name: 'sales', reference_id: approvalId, notification_type: 'quotation_approval', company_id: companyId,
      });
    }
  } catch (e) {
    console.warn('[discountApprovals] notify failed:', e.message);
  }
}

/** Tell the requester the outcome. */
export async function notifyRequester({ approval, decision, reason }) {
  try {
    if (!approval?.requested_by_user_id) return;
    const { rows: [q] } = await pool.query(`SELECT quotation_number FROM quotations WHERE id = $1`, [approval.quotation_id]);
    await notificationsRepository.create({
      user_id: approval.requested_by_user_id,
      title: decision === 'approved' ? 'Quotation approved' : 'Quotation approval refused',
      message: `${q?.quotation_number || 'Your quotation'}: ${KIND_LABEL[approval.kind] || 'approval'} was ${decision}`
        + (reason ? ` — ${reason}` : '') + '.',
      module_name: 'sales', reference_id: approval.id, notification_type: 'quotation_approval_decided', company_id: approval.company_id,
    });
  } catch (e) {
    console.warn('[discountApprovals] requester notify failed:', e.message);
  }
}
