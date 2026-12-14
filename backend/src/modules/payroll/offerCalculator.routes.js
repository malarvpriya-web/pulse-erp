/**
 * /api/v1/offer-calculator — the salary calculator HR uses with candidates
 * (Recruitment → Offer & Onboarding → Salary Calculator). See offerCalculator.service.js.
 *
 *   GET  /settings   the company's offer percentages (anyone who may use it)
 *   PUT  /settings   change them — HR head / payroll admin / admin only
 *   POST /compute    figures for one monthly Basic / Gross / take-home (no write)
 *
 * Used by recruiters and HR (recruitment or payroll view permission), and by
 * admins. No employee data is read, only company settings and rules.
 */
import express from 'express';
import { rolesOf, permissionFor } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { logAudit } from '../../services/AuditService.js';
import { computeOffer, loadOfferSettings, saveOfferSettings, DEFAULT_OFFER_SETTINGS } from './offerCalculator.service.js';

const router = express.Router();
const ADMIN = ['super_admin', 'superadmin', 'admin'];
const SETTINGS_ROLES = [...ADMIN, 'hr_manager', 'payroll_admin'];

async function canUse(req) {
  if (rolesOf(req).some((r) => [...SETTINGS_ROLES, 'hr', 'hr_exec'].includes(r))) return true;
  for (const m of ['recruitment', 'payroll']) {
    const p = await permissionFor(req, m).catch(() => null);
    if (p?.can_view) return true;
  }
  return false;
}
const canEditSettings = (req) => rolesOf(req).some((r) => SETTINGS_ROLES.includes(r));
const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

router.use(async (req, res, next) => {
  try { if (await canUse(req)) return next(); res.status(403).json({ error: 'The salary calculator is for HR and recruitment.' }); }
  catch (e) { fail(res, e); }
});

router.get('/settings', async (req, res) => {
  try { res.json({ settings: await loadOfferSettings(companyOf(req)), defaults: DEFAULT_OFFER_SETTINGS, can_edit: canEditSettings(req) }); }
  catch (e) { fail(res, e); }
});

router.put('/settings', async (req, res) => {
  try {
    if (!canEditSettings(req)) return res.status(403).json({ error: 'Only the HR manager, payroll admin or an admin can change these settings.' });
    const before = await loadOfferSettings(companyOf(req));
    const settings = await saveOfferSettings(companyOf(req), req.body?.settings || {});
    logAudit({ userId: req.user?.id, module: 'payroll', recordType: 'salary_offer_settings', action: 'update', oldData: before, newData: settings, req });
    res.json({ settings });
  } catch (e) { fail(res, e); }
});

router.post('/compute', async (req, res) => {
  try { res.json(await computeOffer(companyOf(req), req.body || {})); }
  catch (e) { fail(res, e); }
});

export default router;
