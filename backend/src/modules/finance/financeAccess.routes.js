/**
 * financeAccess.routes.js — "Who can do what in Finance" (2 Dec 26, Finance review).
 *
 * The owner wanted view / edit / delete switches per role for Finance, and
 * settings changeable by the super admin unless they grant it. Pulse had no
 * screen that edits role_permissions, so the only way to change a Finance grant
 * was a migration. This is that screen's API, limited to the two permissions
 * every Finance endpoint checks:
 *
 *   finance           every Finance page (receivables, payables, payments, bank,
 *                     accounting, tax, fixed assets, budgets, reports)
 *   finance_settings  Finance → Settings (and the posting-account mappings)
 *
 * GET  /finance/access         anyone with finance:view — read-only matrix
 * PUT  /finance/access         super admin only — one role × one permission
 *
 * The super admin role is always full and cannot be changed here, so nobody can
 * lock the owner out. Changes are audited by auditMutations('finance') on mount.
 */
import { Router } from 'express';
import pool from './db.js';
import { requirePermission, hasRole } from '../../middlewares/auth.middleware.js';
import { respondError } from '../../shared/pgErrors.js';

const router = Router();

export const ACCESS_MODULES = [
  { key: 'finance', label: 'Finance pages', desc: 'Receivables, payables, payments, bank & cash, accounting, tax, fixed assets, budgets and reports' },
  { key: 'finance_settings', label: 'Finance settings', desc: 'Finance → Settings: posting rules, tax IDs and due days, posting-account mappings' },
];
const ACTIONS = ['view', 'add', 'edit', 'delete', 'approve', 'export'];
const isSuper = (req) => hasRole(req, 'super_admin', 'superadmin');

router.get('/', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.code, COALESCE(r.label, INITCAP(REPLACE(r.code, '_', ' '))) AS label, rp.module,
              rp.can_view, rp.can_add, rp.can_edit, rp.can_delete, rp.can_approve, rp.can_export
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id AND rp.module = ANY($1)
        WHERE r.is_active = true
        ORDER BY r.id`, [ACCESS_MODULES.map(m => m.key)]);
    const byRole = new Map();
    for (const row of rows) {
      if (!byRole.has(row.id)) byRole.set(row.id, { code: row.code, label: row.label, locked: ['super_admin', 'superadmin'].includes(String(row.code).toLowerCase()), perms: {} });
      if (row.module) {
        byRole.get(row.id).perms[row.module] = Object.fromEntries(ACTIONS.map(a => [a, row[`can_${a}`] === true]));
      }
    }
    const roles = [...byRole.values()].map(r => ({
      ...r,
      perms: Object.fromEntries(ACCESS_MODULES.map(m => [m.key,
        r.locked ? Object.fromEntries(ACTIONS.map(a => [a, true])) : (r.perms[m.key] || Object.fromEntries(ACTIONS.map(a => [a, false])))])),
    }));
    res.json({ modules: ACCESS_MODULES, actions: ACTIONS, roles, can_manage: isSuper(req) });
  } catch (err) { respondError(res, err); }
});

router.put('/', async (req, res) => {
  try {
    if (!isSuper(req)) return res.status(403).json({ error: 'Only the super admin can change who can do what in Finance.' });
    const { role_code, module, perms } = req.body || {};
    if (!ACCESS_MODULES.some(m => m.key === module)) return res.status(400).json({ error: 'Unknown permission.' });
    if (!perms || typeof perms !== 'object') return res.status(400).json({ error: 'perms is required.' });
    const { rows: [role] } = await pool.query(`SELECT id, code FROM roles WHERE LOWER(code) = LOWER($1) AND is_active = true LIMIT 1`, [String(role_code || '')]);
    if (!role) return res.status(404).json({ error: 'Role not found.' });
    if (['super_admin', 'superadmin'].includes(String(role.code).toLowerCase())) {
      return res.status(409).json({ error: 'The super admin always has every Finance permission.' });
    }
    const v = Object.fromEntries(ACTIONS.map(a => [a, perms[a] === true]));
    // Any action implies seeing the page; settings have no add/delete/approve/export.
    if (v.add || v.edit || v.delete || v.approve || v.export) v.view = true;
    if (module === 'finance_settings') { v.add = false; v.delete = false; v.approve = false; v.export = false; }
    const { rows: [saved] } = await pool.query(
      `INSERT INTO role_permissions (role_id, module, can_view, can_add, can_edit, can_delete, can_approve, can_export)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (role_id, module) DO UPDATE SET can_view = EXCLUDED.can_view, can_add = EXCLUDED.can_add,
         can_edit = EXCLUDED.can_edit, can_delete = EXCLUDED.can_delete, can_approve = EXCLUDED.can_approve, can_export = EXCLUDED.can_export
       RETURNING can_view, can_add, can_edit, can_delete, can_approve, can_export`,
      [role.id, module, v.view, v.add, v.edit, v.delete, v.approve, v.export]);
    res.json({ role_code: role.code, module, perms: Object.fromEntries(ACTIONS.map(a => [a, saved[`can_${a}`]])) });
  } catch (err) { respondError(res, err); }
});

export default router;
