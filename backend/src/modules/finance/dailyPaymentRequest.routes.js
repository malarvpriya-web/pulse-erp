/**
 * dailyPaymentRequest.routes.js — Daily Payment Request (2 Dec 26).
 * Mounted at /api/v1/finance/daily-payments. Rules live in
 * services/dailyPaymentRequest.service.js (read its header).
 *
 * Who:
 *   finance view   see requests, due lists, approved lines
 *   finance add    create the day's request, add payments
 *   finance edit   edit / withdraw payments, send for approval
 *   super admin    approve / reject / revoke — the ONLY approver (owner's rule:
 *                  the super admin is management) — and the on/off setting
 */
import express from 'express';
import pool from '../../config/db.js';
import { requirePermission, hasRole } from '../../middlewares/auth.middleware.js';
import { logAudit } from '../../services/AuditService.js';
import { companyOf } from '../../shared/scope.js';
import * as dpr from './services/dailyPaymentRequest.service.js';
import { notifyUsers } from './services/budgetAlerts.service.js';

const router = express.Router();
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;
export const isManagement = (req) => hasRole(req, 'super_admin', 'superadmin');

const fail = (res, e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ error: e.message, code: e.code, ...(e.problems ? { problems: e.problems } : {}), ...(e.id ? { id: e.id } : {}) });
  console.error('[daily-payments]', e);
  return res.status(500).json({ error: e.message });
};
const run = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { fail(res, e); } };
const company = (req, res) => {
  const cid = companyOf(req);
  if (cid == null) { res.status(400).json({ error: 'Choose a company first', code: 'COMPANY_REQUIRED' }); return null; }
  return cid;
};
const managementOnly = (req, res, next) => (isManagement(req) ? next()
  : res.status(403).json({ error: 'Only the super admin (management) approves payments.', code: 'MANAGEMENT_ONLY' }));

async function superAdminIds(companyId) {
  const { rows } = await pool.query(`
    SELECT DISTINCT u.id FROM users u
      JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE r.code IN ('super_admin', 'superadmin') AND u.is_active = TRUE
       AND (u.company_id = $1 OR u.company_id IS NULL
            OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1))`, [companyId]);
  return rows.map(r => r.id);
}
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

router.get('/meta', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json({
    types: Object.entries(dpr.TYPES).map(([key, t]) => ({ key, label: t.label, manual: !!t.manual })),
    settings: await dpr.getSettings(cid),
    can: { decide: isManagement(req) },
    today: dpr.todayLocal(),
  });
}));

router.get('/summary', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.summary(cid));
}));

router.get('/due-summary', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.dueSummary(cid));
}));

router.get('/due', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.dueItems(cid, String(req.query.type || '')));
}));

router.get('/approved-lines', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const types = String(req.query.types || '').split(',').map(s => s.trim()).filter(Boolean);
  res.json(await dpr.approvedOpenLines(cid, { types }));
}));

router.get('/settings', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.getSettings(cid));
}));

router.put('/settings', managementOnly, run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const before = await dpr.getSettings(cid);
  const after = await dpr.saveSettings(cid, { required: req.body?.required });
  logAudit({ userId: uid(req), module: 'finance', recordId: cid, recordType: 'daily_payment_settings', action: 'update', oldData: before, newData: after, req });
  res.json(after);
}));

router.get('/', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.listRequests(cid, req.query));
}));

router.get('/date/:date', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.requestForDate(cid, req.params.date));
}));

router.get('/:id', requirePermission('finance', 'view'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const r = await dpr.getRequest(cid, req.params.id);
  if (!r) return res.status(404).json({ error: 'Payment request not found' });
  res.json(r);
}));

router.post('/', requirePermission('finance', 'add'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const r = await dpr.createRequest(cid, req.body || {}, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: r.id, recordType: 'daily_payment_request', action: 'create', newData: { request_number: r.request_number, request_date: r.request_date }, req });
  res.status(201).json(r);
}));

router.put('/:id', requirePermission('finance', 'edit'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.updateRequestNotes(cid, req.params.id, req.body?.notes));
}));

router.post('/:id/lines', requirePermission('finance', 'add'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const lines = Array.isArray(req.body?.lines) ? req.body.lines : [req.body || {}];
  const r = await dpr.addLines(cid, req.params.id, lines, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: r.id, recordType: 'daily_payment_request', action: 'add_lines', newData: { lines: lines.map(l => ({ type: l.source_type, source_id: l.source_id, amount: l.amount })) }, req });
  res.status(201).json(r);
}));

router.put('/:id/lines/:lineId', requirePermission('finance', 'edit'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  res.json(await dpr.updateLine(cid, req.params.id, req.params.lineId, req.body || {}));
}));

router.delete('/:id/lines/:lineId', requirePermission('finance', 'edit'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const r = await dpr.withdrawLine(cid, req.params.id, req.params.lineId, req.body?.reason ?? req.query.reason, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: r.id, recordType: 'daily_payment_request', action: 'withdraw_line', newData: { line_id: req.params.lineId }, req });
  res.json(r);
}));

router.post('/:id/submit', requirePermission('finance', 'edit'), run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const out = await dpr.submitRequest(cid, req.params.id, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: out.request.id, recordType: 'daily_payment_request', action: 'submit', newData: { sent: out.sent, total: out.total }, req });
  notifyUsers(await superAdminIds(cid), {
    title: `Payments to approve — ${out.request.request_number}`,
    message: `${out.sent} payment(s) totalling ${inr(out.total)} are waiting for your approval (Finance → Daily Payment Request).`,
    type: 'daily_payment_request', referenceId: out.request.id,
  }).catch(() => {});
  res.json(out.request);
}));

router.post('/:id/decide', managementOnly, run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const out = await dpr.decideLines(cid, req.params.id, req.body?.decisions, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: out.request.id, recordType: 'daily_payment_request', action: 'decide', newData: { decisions: req.body?.decisions }, req });
  notifyMaker(out.request, out).catch(() => {});
  res.json(out.request);
}));

// Approval Center buttons: everything pending on the request at once.
router.post('/:id/approve', managementOnly, run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const out = await dpr.decideAll(cid, req.params.id, 'approve', req.body?.comment ?? req.body?.note, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: out.request.id, recordType: 'daily_payment_request', action: 'approve_all', newData: { approved: out.approved }, req });
  notifyMaker(out.request, out).catch(() => {});
  res.json(out.request);
}));

router.post('/:id/reject', managementOnly, run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const reason = String(req.body?.reason ?? req.body?.comment ?? '').trim();
  if (!reason) return res.status(400).json({ error: 'Give the reason for rejecting', code: 'REASON_REQUIRED' });
  const out = await dpr.decideAll(cid, req.params.id, 'reject', reason, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: out.request.id, recordType: 'daily_payment_request', action: 'reject_all', newData: { rejected: out.rejected, reason }, req });
  notifyMaker(out.request, out).catch(() => {});
  res.json(out.request);
}));

router.post('/:id/lines/:lineId/revoke', managementOnly, run(async (req, res) => {
  const cid = company(req, res); if (cid == null) return;
  const r = await dpr.revokeLine(cid, req.params.id, req.params.lineId, req.body?.reason, uid(req));
  logAudit({ userId: uid(req), module: 'finance', recordId: r.id, recordType: 'daily_payment_request', action: 'revoke_line', newData: { line_id: req.params.lineId, reason: req.body?.reason }, req });
  res.json(r);
}));

async function notifyMaker(request, { approved, rejected }) {
  const to = [request.submitted_by, request.created_by].filter(Boolean);
  await notifyUsers(to, {
    title: `${request.request_number}: ${approved} approved, ${rejected} rejected`,
    message: approved ? 'Approved payments can now be paid from their own screens.' : 'See the reasons on the payment request.',
    type: 'daily_payment_request', referenceId: request.id,
  });
}

export default router;
