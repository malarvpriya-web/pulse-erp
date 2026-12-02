import express from 'express';
import pool from '../../../config/db.js';
import { companyOf } from '../../../shared/scope.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { hasRole } from '../../../middlewares/auth.middleware.js';

/**
 * KRA Management = the library of role KRA templates (2026-11-25). Goals &
 * KPIs is the one goal system: a manager adds a template to a team member's
 * goals (performance_goals.kra_definition_id), and the KRA analytics and the
 * KRA Scores report read those goals. Per-employee KRA scoring (employee_kras)
 * never had a screen and is retired — its endpoints answer 410.
 */
const router = express.Router();

const getCid = req => req.scope?.company_id ?? companyOf(req);
// Every role the user holds (user_roles), not the primary one only.
const isHR   = req => hasRole(req, 'hr', 'hr_manager', 'super_admin', 'admin');
const isMgr  = req => hasRole(req, 'manager', 'department_head', 'hr', 'hr_manager', 'super_admin', 'admin');

/* ─── KRA DEFINITIONS (master library) ─────────────────────────────────── */

// Readable by every login in the company: anyone with direct reports sets
// their goals, whatever their role, and a template is not sensitive.
router.get('/definitions', async (req, res) => {
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `SELECT * FROM kra_definitions WHERE company_id = $1 AND is_active = TRUE ORDER BY name`,
      [cid]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/definitions', async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const { name, description, weightage = 100, department, role_level } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const cid = getCid(req);
  try {
    const { rows } = await pool.query(
      `INSERT INTO kra_definitions (company_id, name, description, weightage, department, role_level)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [cid, name, description || null, weightage, department || null, role_level || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/definitions/:id', captureBefore('kra_definitions'), async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  const { name, description, weightage, department, role_level, is_active } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE kra_definitions SET
         name        = COALESCE($2, name),
         description = COALESCE($3, description),
         weightage   = COALESCE($4, weightage),
         department  = COALESCE($5, department),
         role_level  = COALESCE($6, role_level),
         is_active   = COALESCE($7, is_active),
         updated_at  = NOW()
       WHERE id = $1 AND company_id = $8 RETURNING *`,
      [req.params.id, name || null, description ?? null, weightage ?? null,
       department ?? null, role_level ?? null, is_active ?? null, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'KRA definition not found' });
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/definitions/:id', captureBefore('kra_definitions'), async (req, res) => {
  if (!isHR(req)) return res.status(403).json({ error: 'HR access required' });
  const cid = getCid(req);
  try {
    await pool.query(
      `UPDATE kra_definitions SET is_active = FALSE WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    res.json({ message: 'KRA definition deactivated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ─── Per-employee KRAs: retired (2026-11-25) ─────────────────────────────
 * A team member's KRAs are goals now (Goals & KPIs → New goal → KRA template). */
const RETIRED = (req, res) => res.status(410).json({
  error: "Per-employee KRAs are goals now: add the KRA template to the person's goals in Goals & KPIs.",
  code: 'KRA_IS_A_GOAL',
});
router.get('/employee/:employeeId', RETIRED);
router.post('/employee/:employeeId', RETIRED);
router.patch('/:id/self-score', RETIRED);
router.patch('/:id/manager-score', RETIRED);
router.delete('/:id', RETIRED);

/* ─── KRA ANALYTICS ──────────────────────────────────────────────────────── */

router.get('/analytics/summary', async (req, res) => {
  if (!isMgr(req)) return res.status(403).json({ error: 'Manager+ access required' });
  const cid = getCid(req);
  const { cycle_id } = req.query;
  try {
    // KRA score = progress of the goals made from KRA templates.
    const { rows } = await pool.query(
      `SELECT
         e.department,
         COUNT(DISTINCT g.employee_id)::int AS employees_with_kras,
         ROUND(AVG(LEAST(COALESCE(g.progress_pct, 0), 100))::numeric, 1) AS avg_kra_score,
         ROUND(AVG(g.weightage)::numeric, 1) AS avg_weightage,
         COUNT(g.id)::int AS total_kras
       FROM performance_goals g
       JOIN employees e ON e.id = g.employee_id
       WHERE g.kra_definition_id IS NOT NULL AND g.deleted_at IS NULL
         AND g.company_id = $1 AND ($2::int IS NULL OR g.cycle_id = $2)
       GROUP BY e.department
       ORDER BY avg_kra_score DESC NULLS LAST`,
      [cid, cycle_id ? Number(cycle_id) : null]
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

export default router;
