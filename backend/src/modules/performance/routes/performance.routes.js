import express from 'express';
import { upsertRating } from '../../hr/lnd/lndShared.js';
import performanceRepository from '../repositories/performance.repository.js';
import pool from '../../shared/db.js';
import { logAudit } from '../../../services/AuditService.js';
import { dimension, idDimension } from '../../../shared/dashboardFilters.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { employeeOf } from '../../../shared/scope.js';
import { ratingProblem } from '../../../shared/ratings.js';
import { hasRole, can } from '../../../middlewares/auth.middleware.js';
import { punctualityFor } from '../../../shared/attendancePunctuality.js';
import { assertCanViewEmployee } from '../../attendance/attendance.authz.js';
import { scorecardFor, performanceSettings, behaviourMarks, totalMarks, withManualMarks } from '../../../shared/performanceScorecard.js';
import { notifyEmployee, notifySuperAdmins, notifyFinanceTeam } from '../services/appraisalFlow.js';
import { currentAnnualCtc, createProposal, isCtcModeOn } from '../../payroll/salaryProposals.service.js';
import { salaryHistoryFor } from '../services/salaryHistory.js';

const router = express.Router();

/* ── helpers ───────────────────────────────────────────────────────── */
const cid = req => req.scope?.company_id ?? null;
const uid = req => req.user?.userId ?? req.user?.id ?? null;
const role = req => req.user?.role ?? 'employee';

// Over EVERY role the user holds (user_roles), not the primary one only: a
// secondary hr role was ignored, and hr_manager was in neither list.
const HR_REVIEW_ROLES      = ['hr', 'hr_manager', 'admin', 'super_admin'];
const MANAGER_REVIEW_ROLES = ['manager', ...HR_REVIEW_ROLES];
const isManagerPlus = req => hasRole(req, MANAGER_REVIEW_ROLES);
const isHRPlus      = req => hasRole(req, HR_REVIEW_ROLES);
// The final decision on an appraisal is the super admin's (owner, 2026-11-25:
// "reviewed by the manager, and then it will come back to the super admin").
const isSuperAdmin  = req => hasRole(req, 'super_admin', 'superadmin');
// A review waiting for the employee's self-review. 'pending' is the column
// default and 'draft' an older spelling; all three mean the same step.
const SELF_PENDING  = ['self_review_pending', 'pending', 'draft'];

function forbidden(res, msg = 'Forbidden') { return res.status(403).json({ error: msg }); }

/**
 * Copy a review rating into the employee's talent assessment (§209). The
 * version it replaces goes to talent_assessment_history first, and only this
 * company's assessment is updated: talent_assessments is UNIQUE (employee_id)
 * across every company. Returns false when the existing assessment belongs to
 * another company and was left alone. Run it on the review's transaction.
 */
async function syncReviewToAssessment(db, { employeeId, score, companyId, req }) {
  await db.query(
    `INSERT INTO talent_assessment_history
       (employee_id, assessed_by, assessment_date, assessment_period, performance_score,
        potential_score, flight_risk, readiness, leadership_score, mobility,
        talent_classification, notes, company_id,
        assessment_id, change_action, changed_by_user_id)
     SELECT employee_id, assessed_by, assessment_date, assessment_period, performance_score,
            potential_score, flight_risk, readiness, leadership_score, mobility,
            talent_classification, notes, company_id,
            id, 'performance_review', $3
       FROM talent_assessments
      WHERE employee_id = $1 AND company_id IS NOT DISTINCT FROM $2::int`,
    [employeeId, companyId, uid(req)]
  );
  const { rows } = await db.query(
    `INSERT INTO talent_assessments (employee_id, performance_score, company_id, assessment_date)
     VALUES ($1,$2,$3,CURRENT_DATE)
     ON CONFLICT (employee_id) DO UPDATE
       SET performance_score=$2, assessment_date=CURRENT_DATE
     WHERE talent_assessments.company_id IS NOT DISTINCT FROM $3::int
     RETURNING id`,
    [employeeId, score, companyId]
  );
  return rows.length > 0;
}

/* ── Current review for logged-in employee ── */
router.get('/review/current', async (req, res) => {
  try {
    const companyId  = cid(req);
    // pr.employee_id is an employees.id: the caller's linked employee, not
    // users.id (which named someone else, or nobody). No linked employee means
    // no review of one's own — never "no filter".
    const employeeId = await employeeOf(req, pool);
    if (employeeId == null) return res.json(null);
    const params = [employeeId];
    let where = 'WHERE pr.deleted_at IS NULL AND pr.employee_id = $1';
    if (companyId)  { params.push(companyId);  where += ` AND pr.company_id = $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT pr.*,
         e.name  AS employee_name,
         m.name  AS manager_name,
         rc.name AS cycle_name,
         rc.start_date  AS cycle_start,
         rc.end_date    AS cycle_end,
         rc.self_review_deadline,
         rc.manager_review_deadline,
         rc.calibration_deadline
       FROM performance_reviews pr
       JOIN employees e ON pr.employee_id = e.id
       LEFT JOIN employees m ON pr.manager_id = m.id
       LEFT JOIN review_cycles rc ON pr.review_cycle_id = rc.id
       ${where}
       ORDER BY pr.created_at DESC LIMIT 1`,
      params
    );
    const r = rows[0];
    if (!r) return res.json(null);
    // The manager's rating is a recommendation until the super admin approves
    // it, so the employee sees it only once the review is completed - and not
    // even then when Performance Settings turns "employee can view rating" off.
    const settings = await performanceSettings(companyId);
    if (r.status !== 'completed' || settings.employee_can_view_rating === false) {
      for (const k of ['manager_rating', 'final_rating', 'calibrated_rating', 'overall_rating', 'salary_revision_percentage',
        'promotion_recommendation', 'hr_comments', 'kra_score', 'behavioral_score', 'return_note', 'system_rating']) r[k] = null;
      if (r.status !== 'completed') r.manager_comments = null;
    }
    res.json(r);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Past review history ── */
router.get('/history', async (req, res) => {
  try {
    const { employee_id } = req.query;
    const companyId = cid(req);
    const callerRole = role(req);
    const params = [];
    let q = `SELECT pr.*,
               e.name AS employee_name,
               m.name AS manager_name,
               rc.name AS cycle_name
             FROM performance_reviews pr
             JOIN employees e ON pr.employee_id = e.id
             LEFT JOIN employees m ON pr.manager_id = m.id
             LEFT JOIN review_cycles rc ON pr.review_cycle_id = rc.id
             WHERE pr.deleted_at IS NULL AND pr.status = 'completed'`;
    if (companyId)  { params.push(companyId);  q += ` AND pr.company_id = $${params.length}`; }

    // Whose history: the caller's own (linked employee id, not users.id) unless
    // employee_id names someone else — allowed for HR, or for that person's
    // reporting manager. 2026-11-26: a manager with no employee_id used to get
    // the last 50 approved reviews of the WHOLE company as "My Reviews → History",
    // and could read anyone's by id.
    // Asking for someone you may not see quietly returns your own (the same
    // contract as /competencies — performanceSelfScope tests).
    const me = await employeeOf(req, pool);
    const other = !!employee_id && String(employee_id) !== String(me) && await managesEmployee(req, Number(employee_id));
    if (other) {
      params.push(employee_id); q += ` AND pr.employee_id = $${params.length}`;
    } else {
      if (me == null) return res.json([]);
      params.push(me); q += ` AND pr.employee_id = $${params.length}`;
    }
    q += ` ORDER BY pr.created_at DESC LIMIT 50`;
    const { rows } = await pool.query(q, params);
    // Own history follows "employee can view rating" for everyone but HR.
    if (!other && !isHRPlus(req) && (await performanceSettings(companyId)).employee_can_view_rating === false) {
      for (const r of rows) { r.final_rating = null; r.calibrated_rating = null; r.manager_rating = null; r.overall_rating = null; }
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Competency scores ── */
router.get('/competencies', async (req, res) => {
  try {
    const { review_id, employee_id } = req.query;
    const companyId = cid(req);
    const params = [];
    let q = `SELECT pc.*,
               COALESCE(cf.category, 'general') AS competency_type,
               COALESCE(rc.required_level, cf.expected_level, 3) AS expected_score
             FROM performance_competencies pc
             -- One competency library, shared with the Learning Center (2026-11-18).
             LEFT JOIN competency_framework cf ON cf.id = pc.definition_id
               OR (pc.definition_id IS NULL AND LOWER(cf.name) = LOWER(pc.competency_name) AND cf.company_id = pc.company_id)
             LEFT JOIN employees pe ON pe.id = pc.employee_id
             LEFT JOIN role_competencies rc ON rc.competency_id = cf.id AND LOWER(rc.role_title) = LOWER(pe.designation)
               AND rc.company_id IS NOT DISTINCT FROM cf.company_id
             WHERE TRUE`;
    if (companyId)   { params.push(companyId);   q += ` AND pc.company_id = $${params.length}`; }
    if (review_id)   { params.push(review_id);   q += ` AND pc.review_id = $${params.length}`; }
    // Own scores unless employee_id names someone else (HR, or their manager) —
    // same rule as /history above. 2026-11-26: a manager calling it with no
    // parameters (My Reviews → Competencies) got every employee's scores.
    // Asking for someone you may not see returns your own (tested contract).
    const me = await employeeOf(req, pool);
    if (employee_id && String(employee_id) !== String(me) && await managesEmployee(req, Number(employee_id))) {
      params.push(employee_id); q += ` AND pc.employee_id = $${params.length}`;
    } else {
      if (me == null) return res.json([]);
      params.push(me); q += ` AND pc.employee_id = $${params.length}`;
    }
    q += ` ORDER BY pc.competency_name`;
    const { rows } = await pool.query(q, params);
    const shaped = rows.map(r => ({
      subject:        r.competency_name,
      self:           Number(r.self_score)     || 0,
      manager:        Number(r.manager_score)  || 0,
      expected:       Number(r.expected_score) || 3,
      gap:            Number(r.manager_score || r.self_score || 0) - Number(r.expected_score || 3),
      competency_type: r.competency_type,
      fullMark:       5,
    }));
    res.json(shaped);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Save competency self-scores ── */
router.post('/competencies', async (req, res) => {
  try {
    const { review_id, scores } = req.body;
    let { employee_id } = req.body;
    const companyId = cid(req);
    // Self-scores are the employee's own: they could be written for any
    // employee and any review. Pin a non-manager to their own review.
    if (!isManagerPlus(req)) {
      const me = await employeeOf(req, pool);
      if (me == null) return forbidden(res);
      const own = await pool.query(
        `SELECT 1 FROM performance_reviews WHERE id = $1 AND employee_id = $2 AND deleted_at IS NULL`,
        [review_id, me]);
      if (!own.rows.length) return forbidden(res, 'You can score only your own review');
      employee_id = me;
    }
    for (const s of scores || []) {
      await pool.query(
        `INSERT INTO performance_competencies
           (review_id, employee_id, competency_name, self_score, company_id)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (review_id, competency_name)
         DO UPDATE SET self_score=$4, updated_at=NOW()`,
        [review_id, employee_id, s.competency_name, s.self_score, companyId]
      );
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Save competency manager-scores ── */
router.post('/competencies/manager', async (req, res) => {
  if (!isManagerPlus(req)) return forbidden(res);
  try {
    const { review_id, employee_id, scores } = req.body;
    const companyId = cid(req);
    for (const s of scores || []) {
      await pool.query(
        `INSERT INTO performance_competencies
           (review_id, employee_id, competency_name, manager_score, company_id)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (review_id, competency_name)
         DO UPDATE SET manager_score=$4, updated_at=NOW()`,
        [review_id, employee_id, s.competency_name, s.manager_score, companyId]
      );
      // The manager's review score is the employee's current rating in the
      // shared Skills & Competencies library (Learning Center).
      const { rows: [lib] } = await pool.query(
        `SELECT id FROM competency_framework WHERE LOWER(name) = LOWER($1) AND company_id IS NOT DISTINCT FROM $2 AND is_active`,
        [s.competency_name, companyId]);
      const lvl = Math.round(Number(s.manager_score));
      if (lib && lvl >= 1 && lvl <= 5) {
        await upsertRating(pool, { employeeId: employee_id, competencyId: lib.id, level: lvl, source: 'performance',
          companyId, assessedBy: await employeeOf(req, pool), assessedByUser: req.user?.userId ?? req.user?.id ?? null,
          notes: `Performance review #${review_id}` });
        await pool.query(`UPDATE performance_competencies SET definition_id = $1 WHERE review_id = $2 AND competency_name = $3`, [lib.id, review_id, s.competency_name]);
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Goals are SET by the manager (owner, 2026-11-11): the employee's reporting
 * manager — or HR / admin, for anyone — adds, edits and deletes them. The
 * employee sees their own goals and records progress (Check In); their manager
 * may check in too. Everything stays inside the caller's company.
 */
async function managesEmployee(req, employeeId) {
  const companyId = cid(req);
  const { rows: [e] } = await pool.query(
    `SELECT id, reporting_manager_id FROM employees
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [employeeId, companyId]);
  if (!e) return false;
  if (isHRPlus(req)) return true;
  const me = await employeeOf(req, pool);
  return me != null && String(e.id) !== String(me) && String(e.reporting_manager_id) === String(me);
}

/** { owner, manager } for goal `id`, or null when it is not visible at all. */
async function goalAccess(req, id) {
  const { rows } = await pool.query(
    `SELECT employee_id, company_id FROM performance_goals WHERE id = $1 AND deleted_at IS NULL`, [id],
  ).catch(() => ({ rows: [] }));
  const g = rows[0];
  if (!g) return null;
  const companyId = cid(req);
  if (companyId && g.company_id != null && String(g.company_id) !== String(companyId)) return null;
  const me = await employeeOf(req, pool);
  const owner = me != null && String(g.employee_id) === String(me);
  const manager = g.employee_id != null && await managesEmployee(req, g.employee_id);
  return { owner, manager };
}

/* ── Goal check-in ── */
router.post('/goals/:id/checkin', async (req, res) => {
  const access = await goalAccess(req, req.params.id);
  if (!access || !(access.owner || access.manager)) return forbidden(res, "You can check in only your own goals or your team's");
  try {
    const { achieved_value, note } = req.body;
    const pct_q = await pool.query(
      `SELECT target_value FROM performance_goals WHERE id=$1`,
      [req.params.id]
    );
    const target = Number(pct_q.rows[0]?.target_value || 1);
    const pct    = Math.min(100, Math.round((Number(achieved_value) / target) * 100));
    const status = pct >= 100 ? 'achieved' : pct < 30 ? 'at_risk' : 'active';
    // goal_checkins.checked_in_by references employees(id); this passed the
    // LOGIN id, so every check-in hit the FK and 500'd — after the goal row had
    // already been updated. Employee id now, and both writes in one transaction.
    const checkedInBy = await employeeOf(req, pool);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE performance_goals
         SET achieved_value=$1, progress_pct=$2, status=$3, updated_at=NOW()
         WHERE id=$4`,
        [achieved_value, pct, status, req.params.id]
      );
      await client.query(
        `INSERT INTO goal_checkins (goal_id, achieved_value, note, checked_in_by)
         VALUES ($1,$2,$3,$4)`,
        [req.params.id, achieved_value, note || null, checkedInBy]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    const { rows } = await pool.query(
      `SELECT * FROM performance_goals WHERE id=$1`, [req.params.id]
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Delete goal (soft) ── */
router.delete('/goals/:id', captureBefore('performance_goals'), async (req, res) => {
  if (!(await goalAccess(req, req.params.id))?.manager) return forbidden(res, 'Goals are deleted by your manager');
  try {
    const companyId = cid(req);
    const params    = [req.params.id];
    let q = `UPDATE performance_goals SET deleted_at=NOW() WHERE id=$1`;
    if (companyId) { params.push(companyId); q += ` AND company_id=$2`; }
    await pool.query(q, params);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Team members stats ── */
router.get('/team/members', async (req, res) => {
  if (!isManagerPlus(req)) return forbidden(res);
  try {
    const { department } = req.query;
    const companyId = cid(req);
    const params = [];
    let where = 'WHERE e.deleted_at IS NULL';
    if (companyId) { params.push(companyId); where += ` AND e.company_id = $${params.length}`; }
    if (department){ params.push(department); where += ` AND e.department = $${params.length}`; }
    // A manager sees their own team (direct reports), not the whole company.
    if (!isHRPlus(req)) {
      const me = await employeeOf(req, pool);
      if (me == null) return res.json([]);
      params.push(me); where += ` AND e.reporting_manager_id = $${params.length}`;
    }
    const q = `
      SELECT
        e.id, e.name, e.office_id, e.department, e.designation, e.photo_url AS profile_picture,
        COUNT(DISTINCT pg.id) FILTER (WHERE pg.deleted_at IS NULL)                               AS total_goals,
        COUNT(DISTINCT pg.id) FILTER (WHERE pg.status='achieved' AND pg.deleted_at IS NULL)       AS achieved_goals,
        ROUND(AVG(pg.progress_pct) FILTER (WHERE pg.deleted_at IS NULL), 1)                       AS avg_goal_pct,
        pr.status         AS review_status,
        pr.self_rating,
        pr.manager_rating,
        pr.final_rating,
        pr.calibrated_rating,
        pr.promotion_recommendation,
        pr.total_marks,
        pr.review_period,
        pr.id             AS review_id
      FROM employees e
      LEFT JOIN performance_goals pg ON e.id = pg.employee_id
      LEFT JOIN LATERAL (
        SELECT * FROM performance_reviews
        WHERE employee_id = e.id AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      ) pr ON TRUE
      ${where}
      GROUP BY e.id, e.name, e.office_id, e.department, e.designation, e.photo_url,
               pr.status, pr.self_rating, pr.manager_rating, pr.final_rating,
               pr.calibrated_rating, pr.promotion_recommendation, pr.total_marks,
               pr.review_period, pr.id
      ORDER BY e.name`;
    const { rows } = await pool.query(q, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Self-review submit ── */
router.post('/reviews/:id/self-review', async (req, res) => {
  const { self_rating, self_comments, achievements, challenges, learnings, next_goals } = req.body;
  // numeric(3,1): one decimal is kept, more would be rounded by PostgreSQL,
  // so it is refused instead — before the review is read or written.
  if (self_rating != null) {
    const problem = ratingProblem(self_rating, { label: 'Self rating', decimals: 1 });
    if (problem) return res.status(400).json({ error: problem, code: 'INVALID_RATING', field: 'self_rating' });
  }
  try {
    const companyId = cid(req);

    // RBAC: only the employee who owns the review can submit self-review
    const { rows: check } = await pool.query(
      `SELECT employee_id, status FROM performance_reviews WHERE id=$1${companyId ? ' AND company_id=$2' : ''}`,
      companyId ? [req.params.id, companyId] : [req.params.id]
    );
    if (!check.length) return res.status(404).json({ error: 'Review not found' });
    // Once the manager has reviewed it, the self-assessment is part of the
    // record and no longer the employee's to rewrite.
    if (['manager_submitted', 'completed'].includes(check[0].status)) {
      const msg = 'Your manager has already reviewed this; the self-assessment can no longer be changed.';
      return res.status(409).json({ error: msg, message: msg, code: 'REVIEW_LOCKED' });
    }
    if (self_rating == null || self_rating === '') {
      return res.status(400).json({ error: 'Self rating is required', message: 'Self rating is required', code: 'RATING_REQUIRED' });
    }
    // Owner only, whatever roles the caller holds: a self-review is the
    // employee's own assessment. HR corrects a review through PUT /reviews/:id.
    // review.employee_id is an employees.id, so it is compared with the
    // caller's linked employee, never users.id. `message` too: the api client
    // shows it for a 403.
    const me = await employeeOf(req, pool);
    if (me == null) {
      const msg = 'Your login is not linked to an employee record, so it cannot submit a self-review.';
      return res.status(403).json({ error: msg, message: msg, code: 'NO_LINKED_EMPLOYEE' });
    }
    if (String(check[0].employee_id) !== String(me)) {
      const msg = 'You can only submit your own self-review';
      return res.status(403).json({ error: msg, message: msg, code: 'NOT_REVIEW_OWNER' });
    }

    const firstSubmit = SELF_PENDING.includes(check[0].status);
    const result = await pool.query(
      `UPDATE performance_reviews
       SET self_rating=$1, self_comments=$2, achievements=$3,
           challenges=$4, learnings=$5, next_goals=$6,
           self_submitted_at=NOW(), status='self_submitted', updated_at=NOW()
       WHERE id=$7${companyId ? ' AND company_id=$8' : ''} RETURNING *`,
      companyId
        ? [self_rating, self_comments, achievements, challenges, learnings, next_goals, req.params.id, companyId]
        : [self_rating, self_comments, achievements, challenges, learnings, next_goals, req.params.id]
    );
    const rev = result.rows[0];
    // Step 2: the manager (or, with no manager, the super admin) is told.
    if (rev && firstSubmit) {
      const { rows: [who] } = await pool.query(
        `SELECT e.name, COALESCE($2::int, e.reporting_manager_id) AS mgr FROM employees e WHERE e.id = $1`,
        [rev.employee_id, rev.manager_id]);
      const name = who?.name || 'An employee';
      const msg = {
        title: `Self-review submitted: ${who?.name || 'employee'}`,
        message: `${name} has submitted their self-review for ${rev.review_period || 'this cycle'}. Review it in Performance → My Reviews → My Team.`,
        type: 'appraisal_self_submitted', referenceId: rev.id, link: '/PerformanceReviews',
      };
      const told = who?.mgr ? await notifyEmployee(pool, who.mgr, msg).catch(() => 0) : 0;
      if (!told) {
        await notifySuperAdmins(pool, rev.company_id, {
          ...msg,
          message: `${name} has no reporting manager with a login, so their self-review for ${rev.review_period || 'this cycle'} comes to you: review it in Talent Decisions → Final Approval.`,
          link: '/TalentDecisions',
        }).catch(() => {});
      }
    }
    res.json(rev);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Manager review submit ── */
/**
 * May the caller submit the manager review of `review`? (2026-11-11)
 * Never their own. HR / admin: any review in the company. Anyone else — the
 * manager role included — only as the employee's reporting manager or the
 * manager named on the review. Before this, any `manager`-role login could
 * review anybody (itself too), while a team lead on the plain employee role
 * could review nobody, not even their own reports.
 */
async function managerReviewProblem(req, reviewId) {
  const companyId = cid(req);
  const { rows: [r] } = await pool.query(
    `SELECT pr.employee_id, pr.manager_id, pr.status, e.reporting_manager_id
       FROM performance_reviews pr JOIN employees e ON e.id = pr.employee_id
      WHERE pr.id = $1 AND pr.deleted_at IS NULL AND ($2::int IS NULL OR pr.company_id = $2)`,
    [reviewId, companyId]);
  if (!r) return { status: 404, error: 'Review not found' };
  const me = await employeeOf(req, pool);
  if (me != null && String(r.employee_id) === String(me)) {
    return { status: 403, error: 'You cannot submit the manager review of your own review', code: 'SELF_REVIEW' };
  }
  const hr = isHRPlus(req);
  if (!hr && me == null) {
    return { status: 400, error: 'Your login is not linked to an employee record, so it cannot submit a manager review.', code: 'NO_LINKED_EMPLOYEE' };
  }
  const theirManager = me != null && (String(r.reporting_manager_id) === String(me) || String(r.manager_id) === String(me));
  if (!hr && !theirManager) return { status: 403, error: 'Only this employee\'s manager can review them', code: 'NOT_THEIR_MANAGER' };
  if (r.status === 'completed') return { status: 409, error: 'This review is already finalised', code: 'REVIEW_FINAL' };
  if (!hr && !['self_submitted', 'pending_manager_review', 'manager_submitted'].includes(r.status)) {
    return { status: 409, error: 'The employee has not submitted their self-assessment yet', code: 'SELF_NOT_SUBMITTED' };
  }
  return null;
}

/* ── Reviews of the caller's team (reporting line / named manager) ── */
router.get('/team-reviews', async (req, res) => {
  try {
    const me = await employeeOf(req, pool);
    if (me == null) return res.json([]);
    const companyId = cid(req);
    // The latest review of each team member, newest cycle first.
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (pr.employee_id)
              pr.id, pr.employee_id, pr.status, pr.review_period, pr.self_rating, pr.self_comments,
              pr.achievements, pr.challenges, pr.learnings, pr.next_goals, pr.self_submitted_at,
              pr.manager_rating, pr.final_rating, pr.manager_comments, pr.kra_score, pr.behavioral_score,
              pr.promotion_recommendation, pr.salary_revision_percentage, pr.manager_submitted_at,
              pr.system_rating, pr.returned_at, pr.return_note,
              pr.manager_marks, pr.manager_marks_total, pr.system_marks_total, pr.total_marks, pr.scorecard,
              e.name AS employee_name, e.designation, e.department,
              rc.name AS cycle_name, rc.manager_review_deadline,
              (SELECT pm.proposed_designation FROM promotion_recommendations pm
                WHERE pm.review_id = pr.id AND pm.status IN ('draft','submitted','approved') LIMIT 1) AS promotion_proposed_designation,
              (SELECT pm.status FROM promotion_recommendations pm
                WHERE pm.review_id = pr.id ORDER BY pm.id DESC LIMIT 1) AS promotion_status
         FROM performance_reviews pr
         JOIN employees e ON e.id = pr.employee_id
         LEFT JOIN review_cycles rc ON rc.id = pr.review_cycle_id
        WHERE pr.deleted_at IS NULL AND pr.employee_id <> $1
          AND (e.reporting_manager_id = $1 OR pr.manager_id = $1)
          AND ($2::int IS NULL OR pr.company_id = $2)
        ORDER BY pr.employee_id, pr.created_at DESC`,
      [me, companyId]);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/reviews/:id/manager-review', async (req, res) => {
  const blocked = await managerReviewProblem(req, req.params.id).catch(e => ({ status: 500, error: e.message }));
  if (blocked) return res.status(blocked.status).json({ error: blocked.error, message: blocked.error, code: blocked.code });

  // 2026-11-26: the manager rates each behaviour parameter 1–5 (50 marks);
  // the system marks (goals, tasks, attendance, leave, training) are the other
  // 50. The manager rating, behavioural score and suggested final rating are
  // worked out here from those marks, never typed.
  const reviewRow = await performanceRepository.findReviewById(req.params.id, cid(req)).catch(() => null);
  if (!reviewRow) return res.status(404).json({ error: 'Review not found' });
  const card = await scorecardFor(reviewRow).catch(() => null);
  if (!card) return res.status(500).json({ error: 'The system marks could not be worked out, so the review was not saved' });
  // A part with no data is marked by the manager (or marked not applicable).
  const man = withManualMarks(card, req.body.system_manual);
  if (man.error) return res.status(400).json({ error: man.error, message: man.error, code: 'NO_DATA_MARKS_REQUIRED', part: man.part });
  card.parts = man.parts; card.system_marks = man.system_marks;
  const bm = behaviourMarks(card.behaviour_params, req.body.behaviour_stars);
  if (bm.error) return res.status(400).json({ error: bm.error, message: bm.error, code: 'BEHAVIOUR_MARKS_REQUIRED' });
  const totals = totalMarks(card.system_marks, bm.total);
  const manager_rating = Math.max(1, Math.round((bm.total / 10) * 10) / 10);
  const behavioral_score = Math.round(bm.total * 2 * 100) / 100;
  // The manager may change the suggested final rating; blank = the suggestion.
  const final_rating = req.body.final_rating == null || req.body.final_rating === '' ? totals.rating : req.body.final_rating;
  const { manager_comments, kra_score, promotion_recommendation, salary_revision_percentage } = req.body;
  if (req.body.final_rating != null && req.body.final_rating !== '' && Number(req.body.final_rating) !== Number(totals.rating)
      && !String(manager_comments || '').trim()) {
    return res.status(400).json({ error: 'You changed the suggested final rating — say why in your comments', code: 'OVERRIDE_REASON_REQUIRED' });
  }
  const hike = salary_revision_percentage === '' || salary_revision_percentage == null ? 0 : Number(salary_revision_percentage);
  if (!Number.isFinite(hike) || hike < 0 || hike > 100) return res.status(400).json({ error: 'Suggested hike must be from 0 to 100 %', code: 'INVALID_HIKE' });
  // "Recommend for promotion" now files a Promotion Planning recommendation
  // (2026-11-26 — the tick used to stop at this review, and the pipeline it
  // pointed HR to never heard of it). It needs the role proposed.
  const proposedDesignation = String(req.body.proposed_designation || '').trim();
  const { rows: [openPromo] } = await pool.query(
    `SELECT id, proposed_designation, status FROM promotion_recommendations
      WHERE review_id = $1 AND status IN ('draft','submitted','approved') LIMIT 1`, [req.params.id]).catch(() => ({ rows: [] }));
  if (promotion_recommendation && !proposedDesignation && !openPromo) {
    return res.status(400).json({ error: 'You recommended a promotion — give the proposed designation', code: 'PROPOSED_DESIGNATION_REQUIRED' });
  }
  // Both columns are numeric(3,1): one decimal is kept, more would be rounded
  // by PostgreSQL, so it is refused instead.
  for (const [field, label] of [['manager_rating', 'Manager rating'], ['final_rating', 'Final rating']]) {
    if (req.body[field] == null || req.body[field] === '') continue;
    const problem = ratingProblem(req.body[field], { label, decimals: 1 });
    if (problem) return res.status(400).json({ error: problem, code: 'INVALID_RATING', field });
  }
  const companyId = cid(req);
  // manager_id references employees(id), not users(id). A login with no
  // linked employee cannot be the manager of record, so nothing is written.
  // HR / super admin with no employee record (superadmin@) may still review
  // someone who has no reporting manager; manager_id is then left as it is.
  const managerId = await employeeOf(req, pool);
  if (managerId == null && !isHRPlus(req)) {
    return res.status(400).json({
      error: 'Your login is not linked to an employee record, so it cannot submit a manager review.',
      code: 'NO_LINKED_EMPLOYEE',
    });
  }

  // The review and its talent-assessment sync commit together: a failed sync
  // used to answer 500 after the review had already been saved.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE performance_reviews
       SET manager_id=COALESCE($1, manager_id), manager_rating=$2, manager_comments=$3,
           kra_score=$4, behavioral_score=$5,
           final_rating=$6,
           promotion_recommendation=$7,
           salary_revision_percentage=$8,
           manager_submitted_at=NOW(),
           status='manager_submitted', returned_at=NULL, updated_at=NOW()
       WHERE id=$9${companyId ? ' AND company_id=$10' : ''} RETURNING *`,
      companyId
        ? [managerId, manager_rating, manager_comments, kra_score || null,
           behavioral_score, final_rating, promotion_recommendation || false,
           hike, req.params.id, companyId]
        : [managerId, manager_rating, manager_comments, kra_score || null,
           behavioral_score, final_rating, promotion_recommendation || false,
           hike, req.params.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Review not found' });
    }

    // Auto-sync to talent_assessments
    const rev = result.rows[0];
    if (rev.final_rating != null) {
      const synced = await syncReviewToAssessment(client, { employeeId: rev.employee_id, score: rev.final_rating, companyId, req });
      if (!synced) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This employee\'s talent assessment is held under another company, so the review was not saved.',
          code: 'ASSESSMENT_OTHER_COMPANY',
        });
      }
    }
    // §278.3 + 2026-11-25/26: keep the marks the manager saw — the system
    // half, the manager's behaviour half, the total and the suggestion.
    const saved = { ...card, manager_marks: bm.rows, manager_marks_total: bm.total, total_marks: totals.total, suggested_rating: totals.rating };
    await client.query(
      `UPDATE performance_reviews SET attendance_score = $2, attendance_summary = $3::jsonb,
              system_rating = $4, scorecard = $5::jsonb, manager_marks = $6::jsonb,
              manager_marks_total = $7, system_marks_total = $8, total_marks = $9 WHERE id = $1`,
      [rev.id, card.attendance?.score ?? null, JSON.stringify(card.attendance), totals.rating, JSON.stringify(saved),
       JSON.stringify(bm.rows), bm.total, card.system_marks, totals.total]);
    Object.assign(rev, {
      attendance_score: card.attendance?.score ?? null, attendance_summary: card.attendance, system_rating: totals.rating,
      scorecard: saved, manager_marks: bm.rows, manager_marks_total: bm.total, system_marks_total: card.system_marks, total_marks: totals.total,
    });
    // The promotion recommendation follows the tick: filed (or updated while
    // HR has not decided), or withdrawn when the tick is taken off.
    if (promotion_recommendation) {
      if (openPromo) {
        if (openPromo.status !== 'approved') {
          await client.query(
            `UPDATE promotion_recommendations SET proposed_designation = COALESCE(NULLIF($2,''), proposed_designation),
                    performance_rating = $3, justification = COALESCE(NULLIF($4,''), justification), updated_at = NOW()
              WHERE id = $1`, [openPromo.id, proposedDesignation, rev.final_rating, manager_comments || '']);
        }
      } else {
        await client.query(
          `INSERT INTO promotion_recommendations
             (company_id, employee_id, review_id, cycle_id, current_designation, proposed_designation,
              current_grade, current_department, performance_rating, justification, submitted_by, status)
           SELECT $1, e.id, $2, $3, e.designation, $4, e.grade, e.department, $5, $6, $7, 'submitted'
             FROM employees e WHERE e.id = $8`,
          [rev.company_id, rev.id, rev.review_cycle_id || null, proposedDesignation, rev.final_rating,
           manager_comments || null, managerId ?? null, rev.employee_id]);
      }
    } else if (openPromo && openPromo.status !== 'approved') {
      await client.query(`DELETE FROM promotion_recommendations WHERE id = $1 AND status IN ('draft','submitted')`, [openPromo.id]);
    }
    await client.query('COMMIT');
    // Step 3: back to the super admin for the final decision.
    const { rows: [emp] } = await pool.query(`SELECT name FROM employees WHERE id = $1`, [rev.employee_id]);
    notifySuperAdmins(pool, rev.company_id, {
      title: `Appraisal ready for approval: ${emp?.name || 'employee'}`,
      message: `The manager has reviewed ${emp?.name || 'an employee'} for ${rev.review_period || 'this cycle'}: ${totals.total ?? '—'} / 100, rating ${Number(rev.final_rating)} / 5${hike ? `, suggested hike ${hike}%` : ''}. Decide the rating and the hike in Talent Decisions → Final Approval.`,
      type: 'appraisal_final_approval', referenceId: rev.id, link: '/TalentDecisions',
    }).catch(() => {});
    res.json(rev);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

/* ── HR/L2 finalize review ── */
router.post('/reviews/:id/finalize', async (req, res) => {
  if (!isSuperAdmin(req)) return forbidden(res, "The final approval of an appraisal is the super admin's");
  const { hr_comments } = req.body;
  const calibrated_rating = req.body.calibrated_rating === '' ? null : (req.body.calibrated_rating ?? null);
  // numeric(3,2): two decimals are kept, a third would be rounded by
  // PostgreSQL, so it is refused instead.
  if (calibrated_rating != null) {
    const problem = ratingProblem(calibrated_rating, { label: 'Calibrated rating', decimals: 2 });
    if (problem) return res.status(400).json({ error: problem, code: 'INVALID_RATING', field: 'calibrated_rating' });
  }
  const companyId = cid(req);
  // 2026-11-26: the super admin also decides the hike, after looking at the
  // salary history; it goes to Finance as an approved increment. Blank = not
  // decided here (older callers); 0 = no hike this year.
  const hikeRaw = req.body.hike_pct;
  const hikePct = hikeRaw === '' || hikeRaw == null ? null : Number(hikeRaw);
  if (hikePct != null && (!Number.isFinite(hikePct) || hikePct < 0 || hikePct > 100 || Math.round(hikePct * 100) !== hikePct * 100)) {
    return res.status(400).json({ error: 'Hike must be from 0 to 100 %, at most two decimals', code: 'INVALID_HIKE' });
  }
  const hikeFrom = req.body.hike_effective_date ? String(req.body.hike_effective_date).slice(0, 10) : null;
  if (hikePct > 0 && !/^\d{4}-\d{2}-\d{2}$/.test(hikeFrom || '')) {
    return res.status(400).json({ error: 'Give the date the hike applies from', code: 'HIKE_DATE_REQUIRED' });
  }
  // hr_reviewer_id references employees(id), not users(id): store the
  // caller's linked employee, or NULL for a login with no employee record
  // (admin@). Who finalized is still in the audit log by users.id.
  const hrReviewerId = await employeeOf(req, pool);

  // The review and its talent-assessment sync commit together, as in
  // manager-review: a failed sync must not leave a finalized review behind.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [cur] } = await client.query(
      `SELECT status, employee_id FROM performance_reviews WHERE id = $1 AND deleted_at IS NULL${companyId ? ' AND company_id = $2' : ''} FOR UPDATE`,
      companyId ? [req.params.id, companyId] : [req.params.id]);
    if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Review not found' }); }
    if (cur.status !== 'manager_submitted') {
      await client.query('ROLLBACK');
      const msg = cur.status === 'completed' ? 'This review is already approved'
        : 'The manager has not reviewed this yet. It can be approved once the manager review is in.';
      return res.status(409).json({ error: msg, message: msg, code: 'NOT_MANAGER_REVIEWED' });
    }
    if (hrReviewerId != null && String(cur.employee_id) === String(hrReviewerId)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'You cannot approve your own appraisal', code: 'SELF_APPROVAL' });
    }
    const result = await client.query(
      `UPDATE performance_reviews
       SET calibrated_rating=$1, hr_comments=$2,
           hr_reviewer_id=$3, hr_submitted_at=NOW(),
           status='completed', updated_at=NOW()
       WHERE id=$4${companyId ? ' AND company_id=$5' : ''} RETURNING *`,
      companyId
        ? [calibrated_rating, hr_comments, hrReviewerId, req.params.id, companyId]
        : [calibrated_rating, hr_comments, hrReviewerId, req.params.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Review not found' });
    }

    // Sync calibrated rating to succession
    const rev = result.rows[0];
    const finalForSuccession = rev.calibrated_rating ?? rev.final_rating;
    if (finalForSuccession != null) {
      const synced = await syncReviewToAssessment(client, { employeeId: rev.employee_id, score: finalForSuccession, companyId, req });
      if (!synced) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'This employee\'s talent assessment is held under another company, so the review was not finalized.',
          code: 'ASSESSMENT_OTHER_COMPANY',
        });
      }
    }

    // The hike → an approved increment for Finance (Talent Decisions →
    // Increment Planning → Push to Payroll, which raises the salary proposal).
    let increment = null;
    if (hikePct != null) {
      await client.query(
        `UPDATE performance_reviews SET approved_hike_pct = $2, hike_effective_date = $3::date WHERE id = $1`,
        [rev.id, hikePct, hikePct > 0 ? hikeFrom : null]);
      rev.approved_hike_pct = hikePct; rev.hike_effective_date = hikePct > 0 ? hikeFrom : null;
      if (hikePct > 0) {
        const cur = await currentAnnualCtc({ company_id: rev.company_id, employee_id: rev.employee_id, on_date: hikeFrom }).catch(() => null);   // on the pool: a failed CTC lookup must not abort this transaction
        const base = cur?.annual_ctc ?? null;
        const newCtc = base != null ? Math.round(base * (1 + hikePct / 100)) : null;
        const why = `Appraisal ${rev.review_period || ''}: ${rev.total_marks != null ? `${Number(rev.total_marks)} / 100, ` : ''}`
          + `rating ${Number(rev.calibrated_rating ?? rev.final_rating)} / 5`
          + (Number(rev.salary_revision_percentage) > 0 ? `; manager suggested ${Number(rev.salary_revision_percentage)}%` : '')
          + (hr_comments ? `. ${hr_comments}` : '');
        const { rows: [inc] } = await client.query(
          `INSERT INTO increment_recommendations
             (company_id, employee_id, review_id, cycle_id, current_ctc, current_annual_ctc,
              recommended_increment_pct, recommended_new_ctc, final_increment_pct, final_new_ctc, new_annual_ctc,
              effective_date, justification, submitted_by, approved_by, approved_at, status)
           VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$6,$7,$7,$8::date,$9,$10,$11,NOW(),'approved')
           ON CONFLICT (employee_id, cycle_id) DO UPDATE SET
             review_id = EXCLUDED.review_id, current_ctc = EXCLUDED.current_ctc, current_annual_ctc = EXCLUDED.current_annual_ctc,
             recommended_increment_pct = EXCLUDED.recommended_increment_pct, recommended_new_ctc = EXCLUDED.recommended_new_ctc,
             final_increment_pct = EXCLUDED.final_increment_pct, final_new_ctc = EXCLUDED.final_new_ctc,
             new_annual_ctc = EXCLUDED.new_annual_ctc, effective_date = EXCLUDED.effective_date,
             justification = EXCLUDED.justification, approved_by = EXCLUDED.approved_by, approved_at = NOW(),
             status = 'approved', rejection_reason = NULL, updated_at = NOW()
           WHERE increment_recommendations.proposal_id IS NULL AND NOT increment_recommendations.payroll_synced
           RETURNING *`,
          [rev.company_id, rev.employee_id, rev.id, rev.review_cycle_id ?? null, base, hikePct, newCtc, hikeFrom,
           why.trim(), rev.manager_id ?? null, hrReviewerId]);
        if (!inc) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'Finance has already pushed this employee\'s increment for this cycle to payroll, so the hike cannot be changed here.',
            code: 'INCREMENT_ALREADY_PUSHED',
          });
        }
        await client.query(`UPDATE performance_reviews SET increment_id = $2 WHERE id = $1`, [rev.id, inc.id]);
        rev.increment_id = inc.id;
        increment = inc;
      } else {
        // No hike: an increment not yet pushed for this cycle is withdrawn.
        await client.query(
          `UPDATE increment_recommendations SET status = 'rejected', rejection_reason = 'No hike at final approval',
                  approved_by = $3, approved_at = NOW(), updated_at = NOW()
            WHERE employee_id = $1 AND cycle_id IS NOT DISTINCT FROM $2 AND proposal_id IS NULL AND NOT payroll_synced`,
          [rev.employee_id, rev.review_cycle_id ?? null, hrReviewerId]);
      }
    }
    await client.query('COMMIT');
    logAudit({ userId: uid(req), module: 'Performance', recordId: req.params.id, recordType: 'review', action: 'finalize', newData: rev, req });
    // The salary proposal is raised here, from the super admin's decision, so
    // Finance only has to approve it (owner, 2026-11-26: "finance team only
    // can handle"). Maker = the super admin, checker = Finance. If it cannot be
    // raised (no CTC mode, no salary on record, a revision already on that
    // date…) the increment stays approved and the reason is returned; it can
    // be prepared later from Payroll → Salary Structure.
    let proposalId = null; let proposalError = null;
    if (increment) {
      logAudit({ userId: uid(req), module: 'Performance', recordId: increment.id, recordType: 'increment_recommendation', action: 'approve', newData: increment, req });
      try {
        if (!(await isCtcModeOn(rev.company_id))) throw new Error('CTC mode is off in Payroll settings, so the salary proposal has to be prepared in Salary Structure');
        const newCtc = Number(increment.final_new_ctc);
        if (!(newCtc > 0)) throw new Error('There is no current CTC on record to apply the hike to');
        const { rows: [inForce] } = await pool.query(
          `SELECT structure_id FROM employee_salary_assignments WHERE employee_id = $1 AND effective_from <= $2::date
            ORDER BY effective_from DESC, created_at DESC LIMIT 1`, [rev.employee_id, hikeFrom]);
        const r = await createProposal({ company_id: rev.company_id, employee_id: rev.employee_id, structure_id: inForce?.structure_id ?? null,
          effective_from: hikeFrom, annual_ctc: newCtc, source_type: 'increment', source_id: increment.id, userId: uid(req), req });
        proposalId = r.proposal.id;
        await pool.query(`UPDATE increment_recommendations SET proposal_id = $2, new_annual_ctc = $3, updated_at = NOW() WHERE id = $1`,
          [increment.id, proposalId, newCtc]);
      } catch (e) { proposalError = e.message; }
      const { rows: [emp] } = await pool.query(`SELECT name, office_id FROM employees WHERE id = $1`, [rev.employee_id]);
      const amt = increment.final_new_ctc != null && increment.current_annual_ctc != null
        ? ` (₹${Math.round(increment.final_new_ctc - increment.current_annual_ctc).toLocaleString('en-IN')} a year)` : '';
      notifyFinanceTeam(pool, rev.company_id, {
        title: `Increment to approve: ${emp?.name || 'employee'} — ${hikePct}%`,
        message: `The super admin approved a ${hikePct}% hike${amt} for ${emp?.name || 'an employee'}${emp?.office_id ? ` (${emp.office_id})` : ''} from ${hikeFrom}. `
          + (proposalId ? 'Approve the salary proposal in Payroll → Salary Structure.'
            : `The salary proposal could not be prepared automatically (${proposalError}); it is listed under Appraisal hikes in Payroll → Salary Structure.`),
        type: 'increment_for_finance', referenceId: increment.id, link: '/SalaryStructure',
      }).catch(() => {});
    }
    // Step 4: the employee is told (Settings → notify employee on rating publish).
    if ((await performanceSettings(rev.company_id)).notify_rating_published !== false) {
      notifyEmployee(pool, rev.employee_id, {
        title: `Your ${rev.review_period ? rev.review_period + ' ' : ''}appraisal is complete`,
        message: 'Your performance review has been approved. See it in Performance → My Reviews.',
        type: 'appraisal_completed', referenceId: rev.id, link: '/PerformanceReviews',
      }).catch(() => {});
    }
    res.json({ ...rev, proposal_id: proposalId, proposal_error: proposalError });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

/* ── Super admin sends a manager review back (with a reason) ── */
router.post('/reviews/:id/return', async (req, res) => {
  if (!isSuperAdmin(req)) return forbidden(res, 'Only the super admin sends an appraisal back');
  const note = String(req.body?.note || '').trim();
  if (!note) return res.status(400).json({ error: 'Say what the manager should look at again', code: 'NOTE_REQUIRED' });
  const companyId = cid(req);
  try {
    const { rows: [rev] } = await pool.query(
      `UPDATE performance_reviews SET status = 'self_submitted', returned_at = NOW(), return_note = $2, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND status = 'manager_submitted' AND ($3::int IS NULL OR company_id = $3)
        RETURNING *`, [req.params.id, note, companyId]);
    if (!rev) return res.status(409).json({ error: 'Only a review the manager has submitted can be sent back', code: 'NOT_MANAGER_REVIEWED' });
    logAudit({ userId: uid(req), module: 'Performance', recordId: rev.id, recordType: 'review', action: 'return_to_manager', newData: { note }, req });
    const { rows: [e] } = await pool.query(`SELECT name, reporting_manager_id FROM employees WHERE id = $1`, [rev.employee_id]);
    const told = await notifyEmployee(pool, rev.manager_id ?? e?.reporting_manager_id, {
      title: `Appraisal sent back: ${e?.name || 'employee'}`,
      message: `The super admin sent your review of ${e?.name || 'this employee'} back: ${note}`,
      type: 'appraisal_returned', referenceId: rev.id, link: '/PerformanceReviews',
    }).catch(() => 0);
    res.json({ ...rev, manager_notified: told > 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Final Approval queue: every review of a cycle, with where it stands.
 * HR and admins may look; only the super admin approves or sends back. */
router.get('/approval-queue', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);
  try {
    const companyId = cid(req);
    const cycleId = req.query.cycle_id ? Number(req.query.cycle_id) : null;
    const { rows } = await pool.query(
      `SELECT pr.id, pr.employee_id, pr.manager_id, pr.status, pr.review_period, pr.review_cycle_id,
              pr.self_rating, pr.manager_rating, pr.final_rating, pr.calibrated_rating, pr.system_rating,
              pr.kra_score, pr.behavioral_score, pr.promotion_recommendation, pr.salary_revision_percentage,
              pr.achievements, pr.challenges, pr.learnings, pr.next_goals, pr.self_comments,
              pr.manager_comments, pr.hr_comments, pr.return_note, pr.returned_at,
              pr.self_submitted_at, pr.manager_submitted_at, pr.hr_submitted_at,
              pr.manager_marks, pr.manager_marks_total, pr.system_marks_total, pr.total_marks, pr.scorecard,
              pr.approved_hike_pct, pr.hike_effective_date::text AS hike_effective_date, pr.increment_id,
              rc.end_date::text AS cycle_end_date,
              ir.status AS increment_status, ir.proposal_id AS increment_proposal_id, ir.payroll_synced AS increment_synced,
              e.name AS employee_name, e.office_id, e.designation, e.department,
              m.name AS manager_name, rc.name AS cycle_name
         FROM performance_reviews pr
         JOIN employees e ON e.id = pr.employee_id
         LEFT JOIN employees m ON m.id = COALESCE(pr.manager_id, e.reporting_manager_id)
         LEFT JOIN review_cycles rc ON rc.id = pr.review_cycle_id
         LEFT JOIN increment_recommendations ir ON ir.id = pr.increment_id
        WHERE pr.deleted_at IS NULL AND ($1::int IS NULL OR pr.company_id = $1)
          AND ($2::int IS NULL OR pr.review_cycle_id = $2)
        ORDER BY CASE pr.status WHEN 'manager_submitted' THEN 0 WHEN 'self_submitted' THEN 1 WHEN 'completed' THEN 3 ELSE 2 END,
                 e.name`, [companyId, cycleId]);
    res.json({ rows, can_decide: isSuperAdmin(req) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Salary history for the hike decision (super admin; HR and Finance may look) ──
 * Every salary revision with its annual CTC and the change from the one
 * before, past increments (% and amount), the manager's suggestion and the
 * increment band for the rating. */
router.get('/reviews/:id/salary-history', async (req, res) => {
  const may = isSuperAdmin(req) || (await can(req, 'performance', 'approve')) || (await can(req, 'payroll', 'approve'));
  if (!may) return forbidden(res, 'Salary history is for the super admin, HR and Finance');
  try {
    const review = await performanceRepository.findReviewById(req.params.id, cid(req));
    if (!review) return res.status(404).json({ error: 'Review not found' });
    res.json(await salaryHistoryFor(pool, review));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ── Default marks for a review: attendance, leave, goals, tasks ── */
router.get('/reviews/:id/scorecard', async (req, res) => {
  try {
    const review = await performanceRepository.findReviewById(req.params.id, cid(req));
    if (!review) return res.status(404).json({ error: 'Review not found' });
    const denied = await assertCanViewEmployee(pool, req, review.employee_id);
    if (denied) return res.status(denied.status).json(denied.body);
    res.json(await scorecardFor(review));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ── Goals ── */
router.get('/goals', async (req, res) => {
  try {
    const filters = { ...req.query, company_id: cid(req) };
    // With no employee_id: the caller's OWN goals — for everyone. (A manager or
    // admin used to get every goal in the company here, so their own review
    // counted the whole company's goals as theirs.) With an employee_id: that
    // person's goals, for the person, their manager or HR. Linked employee id,
    // never the login id.
    const me = await employeeOf(req, pool);
    // team=1: every goal of the caller's direct reports (HR: everyone), one list.
    if (req.query.team === '1' || req.query.team === 'true') {
      delete filters.team;
      if (!isHRPlus(req)) {
        if (me == null) return res.json([]);
        const { rows } = await pool.query(
          'SELECT id FROM employees WHERE reporting_manager_id = $1 AND deleted_at IS NULL AND id <> $1', [me]);
        if (!rows.length) return res.json([]);
        filters.employee_ids = rows.map(r => r.id);
      }
      return res.json(await performanceRepository.findGoals(filters));
    }
    if (req.query.employee_id != null && req.query.employee_id !== '') {
      const target = Number(req.query.employee_id);
      const allowed = (me != null && String(target) === String(me)) || await managesEmployee(req, target);
      if (!allowed) return forbidden(res, "You can see only your own goals or your team's");
      filters.employee_id = target;
    } else {
      if (me == null) return res.json([]);
      filters.employee_id = me;
    }
    const goals = await performanceRepository.findGoals(filters);
    res.json(goals);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/goals', async (req, res) => {
  try {
    const body = { ...req.body, company_id: cid(req) };
    const target = Number(body.employee_id);
    if (!Number.isInteger(target) || target <= 0) {
      return res.status(400).json({ error: 'Choose the team member this goal is for', code: 'EMPLOYEE_REQUIRED' });
    }
    if (!(await managesEmployee(req, target))) {
      return forbidden(res, "Goals are set by the employee's manager");
    }
    body.employee_id = target;
    // From a KRA template: it must be one of this company's active templates.
    if (body.kra_definition_id != null && body.kra_definition_id !== '') {
      const { rows: [k] } = await pool.query(
        `SELECT id FROM kra_definitions WHERE id = $1 AND is_active AND ($2::int IS NULL OR company_id = $2)`,
        [Number(body.kra_definition_id), body.company_id]);
      if (!k) return res.status(400).json({ error: 'That KRA template does not exist', code: 'KRA_NOT_FOUND' });
      body.kra_definition_id = k.id;
    } else {
      body.kra_definition_id = null;
    }
    // A goal belongs to a review cycle: the one its due date falls in, else
    // the active one — so the appraisal counts it.
    if (!body.cycle_id) {
      const { rows: [c] } = await pool.query(
        `SELECT id FROM review_cycles
          WHERE ($1::int IS NULL OR company_id = $1) AND status IN ('active','draft')
          ORDER BY ($2::date IS NOT NULL AND $2::date BETWEEN start_date AND end_date) DESC,
                   (status = 'active') DESC, start_date DESC NULLS LAST
          LIMIT 1`, [body.company_id, body.due_date || null]);
      body.cycle_id = c?.id ?? null;
    }
    const goal = await performanceRepository.createGoal(body);
    res.status(201).json(goal);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ── Who the caller sets goals for: direct reports; HR / admin: everyone ── */
router.get('/my-team', async (req, res) => {
  try {
    const companyId = cid(req);
    const me = await employeeOf(req, pool);
    const hr = isHRPlus(req);
    if (!hr && me == null) return res.json([]);
    const { rows } = await pool.query(
      `SELECT id, name, designation, department, grade, office_id FROM employees
        WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1)
          AND ($2::boolean OR reporting_manager_id = $3)
          AND ($3::int IS NULL OR id <> $3 OR $2::boolean)
        ORDER BY name`, [companyId, hr, me]);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/goals/:id', async (req, res) => {
  if (!(await goalAccess(req, req.params.id))?.manager) return forbidden(res, 'Goals are set and changed by your manager');
  try {
    const goal = await performanceRepository.updateGoal(req.params.id, req.body);
    res.json(goal);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ── Reviews ── */
router.get('/reviews', async (req, res) => {
  try {
    const filters = { ...req.query, company_id: cid(req) };
    // An employee sees only their own reviews (linked employee id, not
    // users.id). findReviews drops a falsy employee_id filter, so an unlinked
    // login must get [] here rather than every review in the company.
    if (!isManagerPlus(req)) {
      const me = await employeeOf(req, pool);
      if (me == null) return res.json([]);
      filters.employee_id = me;
    }
    const reviews = await performanceRepository.findReviews(filters);
    res.json(reviews);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Attendance & punctuality for a review's period (§278.3, owner 2026-11-19):
// the review cycle's dates, or the last 12 months when the review has no
// cycle; never past today. See shared/attendancePunctuality.js for the score.
async function reviewAttendance(review) {
  const today = new Date().toLocaleDateString('en-CA');
  let from = null; let to = null;
  if (review.review_cycle_id) {
    const { rows: [c] } = await pool.query(
      `SELECT start_date::text AS s, end_date::text AS e FROM review_cycles WHERE id = $1`, [review.review_cycle_id]);
    from = c?.s || null; to = c?.e || null;
  }
  if (!from || !to) {
    const d = new Date(); d.setFullYear(d.getFullYear() - 1);
    from = d.toLocaleDateString('en-CA'); to = today;
  }
  return punctualityFor(review.employee_id, from, [to, today].sort()[0], review.company_id);
}

router.get('/reviews/:id/attendance', async (req, res) => {
  try {
    const review = await performanceRepository.findReviewById(req.params.id, cid(req));
    if (!review) return res.status(404).json({ error: 'Review not found' });
    // HR, the employee, or their manager / department head / delegate.
    const denied = await assertCanViewEmployee(pool, req, review.employee_id);
    if (denied) return res.status(denied.status).json(denied.body);
    res.json(await reviewAttendance(review));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/reviews/:id', async (req, res) => {
  try {
    const review = await performanceRepository.findReviewById(req.params.id, cid(req));
    if (!review) return res.status(404).json({ error: 'Review not found' });
    // Employees can only view their own review (linked employee id, not users.id)
    if (!isManagerPlus(req)) {
      const me = await employeeOf(req, pool);
      if (me == null || String(review.employee_id) !== String(me)) return forbidden(res);
    }
    res.json(review);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/reviews', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res, 'Only HR can create reviews');
  try {
    const review = await performanceRepository.createReview({ ...req.body, company_id: cid(req) });
    res.status(201).json(review);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/*
 * HR correction of a review's fields. No screen calls it today (2026-10-29).
 * Every numeric field is checked against its column (scale and range) before
 * anything is read or written, so PostgreSQL never rounds. `status` moves only
 * through self-review / manager-review / finalize, and a completed review is
 * locked: finalize already copied its rating into the talent assessment.
 */
const REVIEW_NUMBERS = {
  self_rating:                { label: 'Self rating',       decimals: 1 },                     // numeric(3,1)
  manager_rating:             { label: 'Manager rating',    decimals: 1 },                     // numeric(3,1)
  final_rating:               { label: 'Final rating',      decimals: 1 },                     // numeric(3,1)
  calibrated_rating:          { label: 'Calibrated rating', decimals: 2 },                     // numeric(3,2)
  kra_score:                  { label: 'KRA score',          decimals: 2, min: 0, max: 100 }, // numeric(5,2)
  behavioral_score:           { label: 'Behavioral score',   decimals: 2, min: 0, max: 100 }, // numeric(5,2)
  salary_revision_percentage: { label: 'Salary revision %',  decimals: 2, min: 0, max: 100 }, // numeric(5,2)
};
const REVIEW_TEXTS   = ['self_comments', 'achievements', 'challenges', 'learnings', 'next_goals', 'manager_comments'];
const REVIEW_SHORT   = { review_period: 50, review_type: 50 }; // varchar(50)

function reviewEditProblem(body) {
  const bad = (field, error, code = 'INVALID_FIELD') => ({ field, error, code });
  if (body.status !== undefined) {
    return bad('status', 'Status changes go through self-review, manager review and finalize, not this edit.', 'WORKFLOW_FIELD');
  }
  for (const [field, rule] of Object.entries(REVIEW_NUMBERS)) {
    if (body[field] == null) continue;
    const problem = ratingProblem(body[field], rule);
    if (problem) return bad(field, problem, 'INVALID_RATING');
  }
  for (const field of REVIEW_TEXTS) {
    if (body[field] != null && typeof body[field] !== 'string') return bad(field, `${field} must be text`);
  }
  for (const [field, max] of Object.entries(REVIEW_SHORT)) {
    const v = body[field];
    if (v != null && (typeof v !== 'string' || v.length > max)) return bad(field, `${field} must be text of at most ${max} characters`);
  }
  if (body.promotion_recommendation != null && typeof body.promotion_recommendation !== 'boolean') {
    return bad('promotion_recommendation', 'promotion_recommendation must be true or false');
  }
  return null;
}

router.put('/reviews/:id', captureBefore('performance_reviews'), async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);
  const companyId = cid(req);
  if (companyId == null) return forbidden(res, 'Editing a review needs a company — this login has none');
  const problem = reviewEditProblem(req.body || {});
  if (problem) return res.status(400).json(problem);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [current] } = await client.query(
      `SELECT status FROM performance_reviews
        WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL FOR UPDATE`, [req.params.id, companyId]);
    if (!current) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Review not found' });
    }
    if (current.status === 'completed') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This review is completed and can no longer be edited.', code: 'REVIEW_COMPLETED' });
    }
    const review = await performanceRepository.updateReview(req.params.id, req.body, { companyId, db: client });
    if (!review) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No editable fields were sent', code: 'NO_FIELDS' });
    }
    await client.query('COMMIT');
    res.json(review);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

/* ── Analytics ── */
// Dashboard filter bar values, shared by the three analytics endpoints below.
const perfFilters = (req) => ({
  cycle_id:   idDimension(req.query, 'cycle_id'),
  department: dimension(req.query, 'department'),
});

router.get('/analytics/top-performers', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);   // company-wide: HR + admins (2026-11-26); managers see their team in Team Performance
  try {
    const performers = await performanceRepository.getTopPerformers(req.query.limit || 10, cid(req), perfFilters(req));
    res.json(performers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/department-performance', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);   // company-wide: HR + admins (2026-11-26); managers see their team in Team Performance
  try {
    const data = await performanceRepository.getDepartmentPerformance(cid(req), perfFilters(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/goal-completion', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);   // company-wide: HR + admins (2026-11-26); managers see their team in Team Performance
  try {
    const data = await performanceRepository.getGoalCompletionRate(cid(req), perfFilters(req));
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/* ── Rating distribution (bell curve data) ── */
router.get('/analytics/rating-distribution', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);   // company-wide: HR + admins (2026-11-26); managers see their team in Team Performance
  try {
    const companyId = cid(req);
    const { cycle_id, department } = req.query;
    const params = [];
    let where = `WHERE pr.status = 'completed' AND pr.deleted_at IS NULL`;
    if (companyId)  { params.push(companyId);  where += ` AND pr.company_id=$${params.length}`; }
    if (cycle_id)   { params.push(cycle_id);   where += ` AND pr.review_cycle_id=$${params.length}`; }
    if (department) { params.push(department); where += ` AND e.department=$${params.length}`; }

    const { rows } = await pool.query(`
      SELECT
        ROUND(COALESCE(pr.calibrated_rating, pr.final_rating)) AS rating_band,
        COUNT(*)::int AS employee_count,
        ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 1) AS pct,
        array_agg(e.name ORDER BY e.name) AS employees
      FROM performance_reviews pr
      JOIN employees e ON e.id = pr.employee_id
      ${where}
      GROUP BY ROUND(COALESCE(pr.calibrated_rating, pr.final_rating))
      ORDER BY rating_band DESC
    `, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── Dashboard summary (HR) ── */
router.get('/analytics/dashboard', async (req, res) => {
  if (!isHRPlus(req)) return forbidden(res);   // company-wide: HR + admins (2026-11-26); managers see their team in Team Performance
  try {
    const companyId = cid(req);
    // Dashboard filter bar: ?cycle_id / ?department. Reviews are organised by
    // cycle rather than by date, so this endpoint takes no period.
    const cycleId = idDimension(req.query, 'cycle_id');
    const department = dimension(req.query, 'department');

    // Each query builds its own param list — a shared fixed-position array
    // breaks any query that doesn't reference every placeholder.
    const reviewScope = () => {
      const params = [];
      let sql = 'WHERE deleted_at IS NULL';
      if (companyId)  { params.push(companyId);  sql += ` AND company_id=$${params.length}`; }
      if (cycleId)    { params.push(cycleId);    sql += ` AND review_cycle_id=$${params.length}`; }
      // performance_reviews carries no department — match through employees.
      if (department) { params.push(department); sql += ` AND employee_id IN (SELECT id FROM employees WHERE department=$${params.length})`; }
      return { sql, params };
    };
    // performance_goals names the column `cycle_id`, not `review_cycle_id`.
    const goalScope = () => {
      const params = [];
      let sql = 'WHERE deleted_at IS NULL';
      if (companyId)  { params.push(companyId);  sql += ` AND company_id=$${params.length}`; }
      if (cycleId)    { params.push(cycleId);    sql += ` AND cycle_id=$${params.length}`; }
      if (department) { params.push(department); sql += ` AND employee_id IN (SELECT id FROM employees WHERE department=$${params.length})`; }
      return { sql, params };
    };

    const rev = reviewScope();
    const goal = goalScope();
    const pend = reviewScope();

    const [totals, goalStats, topPerf, pending] = await Promise.allSettled([
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status='completed')::int AS completed,
          COUNT(*) FILTER (WHERE status='self_submitted' OR status='manager_submitted')::int AS in_progress,
          COUNT(*) FILTER (WHERE status IN ('self_review_pending','pending','draft'))::int AS not_started,
          COUNT(*)::int AS total,
          ROUND(AVG(COALESCE(calibrated_rating, final_rating)),2) AS avg_rating
        FROM performance_reviews
        ${rev.sql}`, rev.params),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status='achieved')::int AS achieved,
          COUNT(*) FILTER (WHERE status='at_risk')::int AS at_risk,
          COUNT(*) FILTER (WHERE status='overdue')::int AS overdue,
          COUNT(*) FILTER (WHERE status='active')::int  AS active,
          COUNT(*)::int AS total
        FROM performance_goals
        ${goal.sql}`, goal.params),
      performanceRepository.getTopPerformers(5, companyId),
      pool.query(`
        SELECT COUNT(*) FILTER (WHERE status IN ('self_review_pending','pending','draft'))::int AS pending_self,
               COUNT(*) FILTER (WHERE status='self_submitted')::int AS pending_manager,
               COUNT(*) FILTER (WHERE status='manager_submitted')::int AS pending_final
        FROM performance_reviews
        ${pend.sql} AND status IN ('self_review_pending','pending','draft','self_submitted','manager_submitted')`, pend.params),
    ]);

    res.json({
      reviews:     totals.value?.rows[0]  || {},
      goals:       goalStats.value?.rows[0] || {},
      top_performers: topPerf.value        || [],
      pending:     pending.value?.rows[0]  || {},
      cycle_id:    cycleId,
      department,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
