import express from 'express';
import pool from '../../../config/db.js';
import orgChartRepository from '../repositories/orgchart.repository.js';
import { verifyToken, allowRoles } from '../../../middlewares/auth.middleware.js';
import { logAudit } from '../../../services/AuditService.js';
import { requireCompanyScope } from '../../../shared/scope.js';

const router = express.Router();

const HR_ROLES = [
  'admin', 'super_admin', 'hr', 'hr_manager', 'hr_exec',
  'Admin', 'SuperAdmin', 'HR',
];

// All org chart routes require authentication
router.use(verifyToken);
// …and a company (or a global super-admin scope). Handlers below read
// `req.scope?.company_id ?? null`, which is every company for a company-less
// login. See shared/scope.js requireCompanyScope (2026-11-10).
router.use(requireCompanyScope);

const cidOf = (req) => req.scope?.company_id ?? null;
const userOf = (req) => req.user?.userId ?? req.user?.id;
const fail = (res, err) =>
  res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : (err.message || 'Request failed') });

/*
 * ── Reads ───────────────────────────────────────────────────────────────────
 * Every read is the company's live employees (Active / Probation / Notice);
 * hierarchy = employees.reporting_manager_id. See the repository header.
 */
router.get('/hierarchy', async (req, res) => {
  try { res.json(await orgChartRepository.getHierarchy(cidOf(req))); } catch (err) { fail(res, err); }
});

router.get('/auto-tree', async (req, res) => {
  try { res.json({ success: true, data: await orgChartRepository.buildAutoTree(cidOf(req)) }); } catch (err) { fail(res, err); }
});

router.get('/tree', async (req, res) => {
  try { res.json(await orgChartRepository.buildTree(cidOf(req))); } catch (err) { fail(res, err); }
});

router.get('/departments', async (req, res) => {
  try { res.json({ success: true, data: await orgChartRepository.getDepartments(cidOf(req)) }); } catch (err) { fail(res, err); }
});

router.get('/department/:department', async (req, res) => {
  try { res.json(await orgChartRepository.getByDepartment(req.params.department, cidOf(req))); } catch (err) { fail(res, err); }
});

router.get('/direct-reports/:manager_id', async (req, res) => {
  try { res.json(await orgChartRepository.getDirectReports(req.params.manager_id, cidOf(req))); } catch (err) { fail(res, err); }
});

// Org Setup grid: every live employee with their chart settings. There is no
// separate "membership" any more — everyone live is on the chart unless HR
// hides them, so the old Add / Remove Member flow (and /member-candidates)
// is gone. Same rows as /hierarchy; kept as its own path for the Setup screen.
router.get('/members', async (req, res) => {
  try { res.json(await orgChartRepository.getHierarchy(cidOf(req))); } catch (err) { fail(res, err); }
});

/*
 * ── Writes (HR only, audited) ──────────────────────────────────────────────
 */

// Edit one employee's place on the chart: reporting manager, display order,
// show in chart. Any subset of the three may be sent.
router.put('/members/:employee_id', allowRoles(...HR_ROLES), async (req, res) => {
  const client = await pool.connect();
  try {
    const cid = cidOf(req);
    const empId = Number(req.params.employee_id);
    const body = req.body || {};
    const hasMgr = Object.prototype.hasOwnProperty.call(body, 'manager_id');
    const order = body.display_order === undefined || body.display_order === '' ? undefined : Number(body.display_order);
    if (order !== undefined && (!Number.isInteger(order) || order < 0 || order > 9999)) {
      return res.status(400).json({ error: 'Display order must be a whole number from 0 to 9999' });
    }
    if (body.is_active !== undefined && typeof body.is_active !== 'boolean') {
      return res.status(400).json({ error: 'is_active must be true or false' });
    }

    const { rows: emp } = await client.query(
      `SELECT id, department, company_id, reporting_manager_id FROM employees
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [empId, cid],
    );
    if (!emp.length) return res.status(404).json({ error: 'Employee not found' });

    await client.query('BEGIN');
    if (hasMgr && String(body.manager_id ?? '') !== String(emp[0].reporting_manager_id ?? '')) {
      await orgChartRepository.setReportingManager(client, { employeeId: empId, managerId: body.manager_id, companyId: cid });
    }
    let row = null;
    if (order !== undefined || body.is_active !== undefined) {
      const { rows } = await client.query(
        `INSERT INTO org_relationships (employee_id, department, company_id, display_order, is_active)
         VALUES ($1, $2, $3, COALESCE($4, 0), COALESCE($5, TRUE))
         ON CONFLICT (employee_id) DO UPDATE SET
           display_order = COALESCE($4, org_relationships.display_order),
           is_active     = COALESCE($5, org_relationships.is_active),
           department    = EXCLUDED.department,
           company_id    = EXCLUDED.company_id,
           updated_at    = CURRENT_TIMESTAMP
         RETURNING employee_id, display_order, is_active`,
        [empId, emp[0].department, emp[0].company_id, order ?? null, body.is_active ?? null],
      );
      row = rows[0];
    }
    await client.query('COMMIT');

    logAudit({
      userId: userOf(req), module: 'orgchart', action: 'update',
      recordId: empId, recordType: 'org_member',
      oldData: { manager_id: emp[0].reporting_manager_id },
      newData: { ...(hasMgr ? { manager_id: body.manager_id ?? null } : {}), ...(row || {}) }, req,
    });
    res.json({ success: true, employee_id: empId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, err);
  } finally {
    client.release();
  }
});

// Set or clear one employee's reporting manager (manager_id null = top level).
router.put('/reporting-manager', allowRoles(...HR_ROLES), async (req, res) => {
  try {
    const out = await orgChartRepository.setReportingManager(pool, {
      employeeId: req.body?.employee_id, managerId: req.body?.manager_id, companyId: cidOf(req),
    });
    logAudit({ userId: userOf(req), module: 'orgchart', action: 'update', recordId: out.employee_id, recordType: 'reporting_manager', newData: out, req });
    res.json({ success: true, ...out });
  } catch (err) { fail(res, err); }
});

// Old name for the same write. It used to upsert org_relationships.manager_id
// with no company check — an HR user of one company could re-point another
// company's employees — and skipped the shared validator. Now an alias.
router.post('/relationship', allowRoles(...HR_ROLES), async (req, res) => {
  try {
    const out = await orgChartRepository.setReportingManager(pool, {
      employeeId: req.body?.employee_id, managerId: req.body?.manager_id, companyId: cidOf(req),
    });
    logAudit({ userId: userOf(req), module: 'orgchart', action: 'update', recordId: out.employee_id, recordType: 'reporting_manager', newData: out, req });
    res.json(out);
  } catch (err) { fail(res, err); }
});

// Bulk reporting-manager update. Each row goes through the same scoped,
// validated setter; bad rows are reported, good rows still apply.
router.put('/hierarchy', allowRoles(...HR_ROLES), async (req, res) => {
  try {
    const { updates } = req.body || {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: 'updates array is required' });
    }
    const cid = cidOf(req);
    const errors = [];
    let updated = 0;
    for (const { employee_id, manager_id } of updates) {
      try {
        await orgChartRepository.setReportingManager(pool, { employeeId: employee_id, managerId: manager_id, companyId: cid });
        updated++;
      } catch (e) {
        errors.push(`Employee ${employee_id}: ${e.message}`);
      }
    }
    logAudit({ userId: userOf(req), module: 'orgchart', action: 'bulk_update', recordType: 'hierarchy', newData: { updated, errors }, req });
    if (errors.length) return res.status(207).json({ success: updated > 0, updated, errors });
    res.json({ success: true, updated });
  } catch (err) { fail(res, err); }
});

// Retired: there is no separate org membership to add or remove.
router.post('/members', (_req, res) => res.status(410).json({ error: 'Every live employee is on the org chart. Use PUT /orgchart/members/:employee_id to change their place or hide them.' }));
router.delete('/members/:employee_id', (_req, res) => res.status(410).json({ error: 'Every live employee is on the org chart. Hide them with PUT /orgchart/members/:employee_id { is_active: false }.' }));
router.get('/member-candidates', (_req, res) => res.status(410).json({ error: 'Retired — every live employee is on the org chart.' }));

export default router;
