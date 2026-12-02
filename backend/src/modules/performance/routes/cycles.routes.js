import express from 'express';
import pool from '../../../config/db.js';
import { companyOf } from '../../../shared/scope.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { hasRole } from '../../../middlewares/auth.middleware.js';
import { launchCycle } from '../services/appraisalFlow.js';
import { logAudit } from '../../../services/AuditService.js';

const router = express.Router();

const getCid  = req => req.scope?.company_id ?? companyOf(req);
// Every role the user holds (user_roles), not the primary one only.
const isHR    = req => hasRole(req, 'hr', 'hr_manager', 'super_admin', 'admin');

/* GET /performance/cycles — list cycles for company */
router.get('/', async (req, res) => {
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `SELECT rc.*,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.deleted_at IS NULL)::int AS review_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.status = 'completed' AND pr.deleted_at IS NULL)::int AS completed_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.deleted_at IS NULL AND pr.status IN ('self_review_pending','pending','draft'))::int AS self_pending_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.deleted_at IS NULL AND pr.status = 'self_submitted')::int AS manager_pending_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.deleted_at IS NULL AND pr.status = 'manager_submitted')::int AS final_pending_count
       FROM review_cycles rc
       WHERE rc.company_id = $1
       ORDER BY rc.created_at DESC`,
      [cid]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* GET /performance/cycles/:id */
router.get('/:id', async (req, res) => {
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `SELECT rc.*,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.deleted_at IS NULL)::int AS review_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.status = 'completed')::int AS completed_count,
         (SELECT COUNT(*) FROM performance_reviews pr WHERE pr.review_cycle_id = rc.id AND pr.self_rating IS NOT NULL)::int AS self_submitted_count
       FROM review_cycles rc
       WHERE rc.id = $1 AND rc.company_id = $2`,
      [req.params.id, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Cycle not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /performance/cycles — HR only */
router.post('/', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const {
    name, cycle_type = 'annual', review_period, financial_year,
    start_date, end_date,
    self_review_deadline, manager_review_deadline, calibration_deadline,
    l2_review_enabled = false, hr_review_enabled = true, description,
  } = req.body;
  if (!name || !review_period) return res.status(400).json({ error: 'name and review_period required' });
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `INSERT INTO review_cycles
         (company_id, name, cycle_type, review_period, financial_year,
          start_date, end_date,
          self_review_deadline, manager_review_deadline, calibration_deadline,
          l2_review_enabled, hr_review_enabled, description, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'draft')
       RETURNING *`,
      [cid, name, cycle_type, review_period, financial_year || null,
       start_date || null, end_date || null,
       self_review_deadline || null, manager_review_deadline || null, calibration_deadline || null,
       l2_review_enabled, hr_review_enabled, description || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* PATCH /performance/cycles/:id */
router.patch('/:id', captureBefore('review_cycles'), async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  const {
    name, cycle_type, financial_year, start_date, end_date,
    self_review_deadline, manager_review_deadline, calibration_deadline,
    l2_review_enabled, hr_review_enabled, description,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE review_cycles SET
         name                     = COALESCE($2, name),
         cycle_type               = COALESCE($3, cycle_type),
         financial_year           = COALESCE($4, financial_year),
         start_date               = COALESCE($5, start_date),
         end_date                 = COALESCE($6, end_date),
         self_review_deadline     = COALESCE($7, self_review_deadline),
         manager_review_deadline  = COALESCE($8, manager_review_deadline),
         calibration_deadline     = COALESCE($9, calibration_deadline),
         l2_review_enabled        = COALESCE($10, l2_review_enabled),
         hr_review_enabled        = COALESCE($11, hr_review_enabled),
         description              = COALESCE($12, description),
         updated_at               = NOW()
       WHERE id = $1 AND company_id = $13 AND status != 'closed'
       RETURNING *`,
      [req.params.id, name || null, cycle_type || null, financial_year ?? null,
       start_date ?? null, end_date ?? null,
       self_review_deadline ?? null, manager_review_deadline ?? null, calibration_deadline ?? null,
       l2_review_enabled ?? null, hr_review_enabled ?? null, description ?? null, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Cycle not found or already closed' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /performance/cycles/:id/activate — opens the cycle and SENDS it out
 * (owner 2026-11-25: "every year before appraisal it will be sent to all the
 * managers"): one review per working employee, the employee asked for their
 * self-review of the year's achievements, each manager told whose appraisals
 * are theirs, the super admin told the cycle is out. */
router.post('/:id/activate', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  try {
    const { rows: [c] } = await pool.query(
      `SELECT * FROM review_cycles WHERE id = $1 AND company_id = $2`, [req.params.id, cid]);
    if (!c) return res.status(404).json({ error: 'Cycle not found' });
    if (c.status === 'closed') return res.status(409).json({ error: 'This cycle is closed' });
    if (!c.start_date || !c.end_date) {
      return res.status(400).json({ error: "Set the cycle's start and end dates first — attendance, leave and task marks are counted over them", code: 'CYCLE_DATES_REQUIRED' });
    }
    const result = await launchCycle(c, req);
    const { rows: [cycle] } = await pool.query('SELECT * FROM review_cycles WHERE id = $1', [c.id]);
    res.json({ ...cycle, launch: result });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /performance/cycles/:id/launch — send an active cycle again: adds a
 * review for anyone who joined since and reminds whoever has not finished. */
router.post('/:id/launch', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  try {
    const { rows: [c] } = await pool.query(
      `SELECT * FROM review_cycles WHERE id = $1 AND company_id = $2`, [req.params.id, cid]);
    if (!c) return res.status(404).json({ error: 'Cycle not found' });
    if (c.status !== 'active') return res.status(409).json({ error: 'Only an active cycle can be sent out' });
    res.json(await launchCycle(c, req, { remind: true }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /performance/cycles/:id/close */
router.post('/:id/close', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  try {
    await pool.query(
      `UPDATE review_cycles SET status = 'closed', updated_at = NOW()
       WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    const { rows } = await pool.query('SELECT * FROM review_cycles WHERE id = $1', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* GET /performance/cycles/active — current active cycle */
/* DELETE /performance/cycles/:id — remove a cycle made by mistake (2026-11-26).
 * Only a draft that has never been sent out: no reviews, goals, feedback,
 * calibration sessions or increments point at it. */
router.delete('/:id', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  try {
    const { rows: [c] } = await pool.query('SELECT id, status FROM review_cycles WHERE id = $1 AND company_id = $2', [req.params.id, cid]);
    if (!c) return res.status(404).json({ error: 'Cycle not found' });
    if (c.status !== 'draft') return res.status(409).json({ error: 'Only a draft cycle can be deleted — close it instead', code: 'NOT_DRAFT' });
    const { rows: [use] } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM performance_reviews WHERE review_cycle_id = $1)
            + (SELECT COUNT(*) FROM performance_goals WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM performance_feedback WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM calibration_sessions WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM promotion_recommendations WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM increment_bands WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM increment_recommendations WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM employee_kras WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM performance_training_recommendations WHERE cycle_id = $1)
            + (SELECT COUNT(*) FROM okr_objectives WHERE cycle_id = $1) AS n`, [c.id]);
    if (Number(use.n) > 0) return res.status(409).json({ error: 'This cycle already has reviews, goals or other records — it cannot be deleted', code: 'CYCLE_IN_USE' });
    await pool.query('DELETE FROM review_cycles WHERE id = $1 AND company_id = $2', [c.id, cid]);
    logAudit({ userId: req.user?.userId, module: 'Performance', recordId: c.id, recordType: 'review_cycle', action: 'delete', oldData: c, req });
    res.json({ message: 'Cycle deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/active/current', async (req, res) => {
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `SELECT * FROM review_cycles
       WHERE company_id = $1 AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`,
      [cid]
    );
    res.json(rows[0] || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
