import express from 'express';
import pool from '../../../config/db.js';
import { logAudit } from '../../../services/AuditService.js';
import { notifyWorkflowEvent } from '../../../services/WorkflowNotificationService.js';
import { companyOf, employeeOf } from '../../../shared/scope.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { hasRole } from '../../../middlewares/auth.middleware.js';

const router = express.Router();

// Every role held (user_roles), not the primary one only (2026-11-26).
const getCid = req => req.scope?.company_id ?? companyOf(req);
const HR_ROLES = ['hr', 'hr_manager', 'super_admin', 'admin'];
const isHR   = req => hasRole(req, HR_ROLES);
const isMgr  = req => hasRole(req, ['manager', 'department_head', ...HR_ROLES]);

/**
 * A manager sees and recommends only for their direct reports; HR sees all.
 * Returns { all: true } or { all: false, managerId } (null managerId = nobody).
 * submitted_by / approved_by reference employees(id), so the caller's EMPLOYEE
 * id is what gets written — the login id used to be stored there (2026-11-26).
 */
async function scopeOf(req) {
  const me = await employeeOf(req, pool);
  return isHR(req) ? { all: true, me } : { all: false, me, managerId: me };
}

/* GET /performance/promotions — list promotions */
router.get('/', async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'Manager+ access required' });
  const cid = getCid(req);
  const { cycle_id, status, department } = req.query;
  const scope = await scopeOf(req);
  if (!scope.all && scope.managerId == null) return res.json([]);
  const params = [cid];
  let where = 'WHERE pr.company_id = $1';
  if (!scope.all) { params.push(scope.managerId); where += ` AND e.reporting_manager_id = $${params.length}`; }
  if (cycle_id)   { params.push(cycle_id);   where += ` AND pr.cycle_id = $${params.length}`; }
  if (status)     { params.push(status);     where += ` AND pr.status = $${params.length}`; }
  if (department) { params.push(department); where += ` AND e.department = $${params.length}`; }
  try {
    const { rows } = await pool.query(
      `SELECT pr.*,
         e.name AS employee_name, e.department, e.designation, e.office_id AS employee_code,
         e.joining_date AS date_of_joining, e.grade,
         sub.name AS submitted_by_name,
         apv.name AS approved_by_name
       FROM promotion_recommendations pr
       JOIN employees e ON e.id = pr.employee_id
       LEFT JOIN employees sub ON sub.id = pr.submitted_by
       LEFT JOIN employees apv ON apv.id = pr.approved_by
       ${where}
       ORDER BY e.department, e.name`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'Manager+ access required' });
  const cid = getCid(req);
  const scope = await scopeOf(req);
  try {
    const { rows } = await pool.query(
      `SELECT pr.*,
         e.name AS employee_name, e.department, e.designation, e.office_id AS employee_code,
         e.joining_date AS date_of_joining, e.grade,
         sub.name AS submitted_by_name, apv.name AS approved_by_name
       FROM promotion_recommendations pr
       JOIN employees e ON e.id = pr.employee_id
       LEFT JOIN employees sub ON sub.id = pr.submitted_by
       LEFT JOIN employees apv ON apv.id = pr.approved_by
       WHERE pr.id = $1 AND pr.company_id = $2
         AND ($3::boolean OR e.reporting_manager_id = $4::int)`,
      [req.params.id, cid, scope.all, scope.managerId ?? null]
    );
    if (!rows.length) return res.status(404).json({ error: 'Recommendation not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'Manager+ access required' });
  const {
    employee_id, review_id, cycle_id,
    proposed_designation, current_designation,
    proposed_grade, current_grade,
    proposed_department, current_department,
    effective_date, justification, performance_rating, years_in_role,
  } = req.body;
  if (!employee_id || !String(proposed_designation || '').trim()) {
    return res.status(400).json({ error: 'Choose the employee and give the proposed designation', code: 'PROPOSED_DESIGNATION_REQUIRED' });
  }
  const cid = getCid(req);
  const scope = await scopeOf(req);
  try {
    // The employee must be in this company and, for a manager, report to them.
    const { rows: [emp] } = await pool.query(
      `SELECT id, designation, grade, department, reporting_manager_id FROM employees
        WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL`, [employee_id, cid]);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });
    if (!scope.all && String(emp.reporting_manager_id) !== String(scope.managerId)) {
      return res.status(403).json({ error: 'You can recommend a promotion only for someone who reports to you', code: 'NOT_YOUR_REPORT' });
    }
    // One open recommendation per person: edit that one instead.
    const { rows: [open] } = await pool.query(
      `SELECT id FROM promotion_recommendations
        WHERE employee_id = $1 AND company_id = $2 AND status IN ('draft','submitted','approved') LIMIT 1`, [employee_id, cid]);
    if (open) return res.status(409).json({ error: 'This employee already has an open promotion recommendation — edit that one', code: 'PROMOTION_ALREADY_OPEN', id: open.id });
    const { rows } = await pool.query(
      `INSERT INTO promotion_recommendations
         (company_id, employee_id, review_id, cycle_id,
          current_designation, proposed_designation,
          current_grade, proposed_grade,
          current_department, proposed_department,
          effective_date, justification, performance_rating, years_in_role,
          submitted_by, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'submitted')
       RETURNING *`,
      [cid, employee_id, review_id || null, cycle_id || null,
       current_designation || emp.designation || null, String(proposed_designation).trim(),
       current_grade || emp.grade || null, proposed_grade || null,
       current_department || emp.department || null, proposed_department || null,
       effective_date || null, justification || null,
       performance_rating || null, years_in_role || null,
       scope.me ?? null]
    );
    logAudit({ userId: req.user?.userId, module: 'Performance', recordId: rows[0].id, recordType: 'promotion', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:id', captureBefore('promotion_recommendations'), async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'Manager+ access required' });
  const cid = getCid(req);
  const scope = await scopeOf(req);
  const {
    proposed_designation, proposed_grade, proposed_department,
    effective_date, justification,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE promotion_recommendations SET
         proposed_designation = COALESCE($2, proposed_designation),
         proposed_grade       = COALESCE($3, proposed_grade),
         proposed_department  = COALESCE($4, proposed_department),
         effective_date       = COALESCE($5, effective_date),
         justification        = COALESCE($6, justification),
         updated_at           = NOW()
       WHERE id = $1 AND company_id = $7 AND status IN ('draft','submitted')
         AND ($8::boolean OR employee_id IN (SELECT id FROM employees WHERE reporting_manager_id = $9::int))
       RETURNING *`,
      [req.params.id, proposed_designation || null, proposed_grade ?? null,
       proposed_department ?? null, effective_date || null, justification ?? null, cid,
       scope.all, scope.managerId ?? null]
    );
    if (!rows.length) return res.status(404).json({ error: 'Recommendation not found or cannot be edited' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:id/approve', captureBefore('promotion_recommendations'), async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  const { effective_date, proposed_grade, proposed_designation } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE promotion_recommendations SET
         status               = 'approved',
         approved_by          = $2,
         approved_at          = NOW(),
         effective_date       = COALESCE($3, effective_date),
         proposed_grade       = COALESCE($4, proposed_grade),
         proposed_designation = COALESCE($5, proposed_designation),
         updated_at           = NOW()
       WHERE id = $1 AND company_id = $6 AND status = 'submitted' RETURNING *`,
      [req.params.id, await employeeOf(req, pool), effective_date || null,
       proposed_grade ?? null, proposed_designation ?? null, cid]
    );
    if (!rows.length) return res.status(409).json({ error: 'Only a submitted recommendation can be approved', code: 'NOT_SUBMITTED' });
    const rec = rows[0];
    logAudit({ userId: req.user?.userId, module: 'Performance', recordId: req.params.id, recordType: 'promotion', action: 'approve', newData: rec, req });
    pool.query(`SELECT id AS user_id FROM users WHERE employee_id=$1`, [rec.employee_id])
      .then(({ rows: empRows }) => {
        notifyWorkflowEvent('approved', { module: 'Promotion', recordId: req.params.id, submitterUserId: empRows[0]?.user_id ?? null });
      }).catch(() => {});
    res.json(rec);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/:id/reject', captureBefore('promotion_recommendations'), async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const { rejection_reason } = req.body;
  if (!String(rejection_reason || '').trim()) return res.status(400).json({ error: 'Give the reason for rejecting', code: 'REASON_REQUIRED' });
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `UPDATE promotion_recommendations SET
         status           = 'rejected',
         rejection_reason = $2,
         approved_by      = $3,
         approved_at      = NOW(),
         updated_at       = NOW()
       WHERE id = $1 AND company_id = $4 AND status IN ('draft','submitted','approved') AND grade_updated = FALSE RETURNING *`,
      [req.params.id, String(rejection_reason).trim(), await employeeOf(req, pool), cid]
    );
    if (!rows.length) return res.status(409).json({ error: 'This recommendation is already applied or closed', code: 'NOT_OPEN' });
    const rec = rows[0];
    logAudit({ userId: req.user?.userId, module: 'Performance', recordId: req.params.id, recordType: 'promotion', action: 'reject', newData: rec, req });
    pool.query(`SELECT id AS user_id FROM users WHERE employee_id=$1`, [rec.employee_id])
      .then(({ rows: empRows }) => {
        notifyWorkflowEvent('rejected', { module: 'Promotion', recordId: req.params.id, submitterUserId: empRows[0]?.user_id ?? null });
      }).catch(() => {});
    res.json(rec);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /promotions/:id/process — apply grade change to employee record */
router.post('/:id/process', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: recs } = await client.query(
      `SELECT * FROM promotion_recommendations
       WHERE id = $1 AND company_id = $2 AND status = 'approved'`,
      [req.params.id, cid]
    );
    if (!recs.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Not found or not approved' });
    }
    const rec = recs[0];
    // Apply designation and grade change to employee
    await client.query(
      `UPDATE employees SET
         designation  = COALESCE($2, designation),
         grade        = COALESCE($3, grade),
         department   = COALESCE($4, department),
         updated_at   = NOW()
       WHERE id = $1`,
      [rec.employee_id,
       rec.proposed_designation || null,
       rec.proposed_grade || null,
       rec.proposed_department || null]
    );
    // Mark recommendation as processed
    await client.query(
      `UPDATE promotion_recommendations SET
         status           = 'processed',
         grade_updated    = TRUE,
         grade_updated_at = NOW(),
         updated_at       = NOW()
       WHERE id = $1`,
      [req.params.id]
    );
    await client.query('COMMIT');
    res.json({ message: 'Promotion applied to employee record', employee_id: rec.employee_id });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

/* GET /promotions/eligibility — employees eligible for promotion (HR only) */
router.get('/eligibility/check', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  const { min_rating = 4, min_years_in_role = 2, cycle_id } = req.query;
  const params = [cid, parseFloat(min_rating)];
  let reviewFilter = '';
  if (cycle_id) { params.push(cycle_id); reviewFilter = ` AND pr.review_cycle_id = $${params.length}`; }
  try {
    const { rows } = await pool.query(
      `SELECT
         e.id, e.name, e.department, e.designation, e.grade,
         e.joining_date AS date_of_joining,
         DATE_PART('year', AGE(NOW(), e.joining_date)) AS years_with_company,
         ROUND(AVG(COALESCE(pr.calibrated_rating, pr.final_rating))::numeric, 2) AS avg_rating,
         COUNT(pr.id)::int AS review_count,
         EXISTS(
           SELECT 1 FROM promotion_recommendations pm
           WHERE pm.employee_id = e.id AND pm.company_id = $1
             AND pm.status IN ('submitted','approved','processed')
         ) AS already_recommended
       FROM employees e
       JOIN performance_reviews pr ON pr.employee_id = e.id
         AND pr.status = 'completed' AND pr.deleted_at IS NULL${reviewFilter}
       WHERE e.company_id = $1 AND e.deleted_at IS NULL
       GROUP BY e.id, e.name, e.department, e.designation, e.grade, e.joining_date
       HAVING AVG(COALESCE(pr.calibrated_rating, pr.final_rating)) >= $2
       ORDER BY avg_rating DESC`,
      params
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
