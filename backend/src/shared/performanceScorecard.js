/**
 * Appraisal marks — out of 100 (owner, 2026-11-26).
 *
 *   50  SYSTEM marks, from live data for the review period (no one types them):
 *         goals        weighted progress of the employee's goals for the cycle
 *         tasks        share of the project tasks due in the period that are done
 *         attendance   punctuality rating (Attendance → Settings → Punctuality)
 *         leave        leave rating (Attendance → Settings → Leave rating)
 *         training     share of the training programmes they were enrolled on
 *                      in the period that they completed (Learning Center)
 *       Default split goals 20 · tasks 10 · attendance 10 · leave 5 · training 5
 *       (Performance Settings → System marks). Goals, tasks and training earn
 *       their % of the part's marks; attendance and leave earn rating / 5.
 *       A part with NO DATA (no goals set, no tasks, no training) is left out
 *       and the rest scaled back up to 50 — unmeasured is never scored as 0.
 *
 *   50  MANAGER marks — behaviour and conduct, rated by the manager 1–5 per
 *       parameter (Performance Settings → Manager's behaviour marks). Each
 *       parameter earns stars / 5 of its marks. Defaults below.
 *
 *   Total /100 → suggested final rating on the 1–5 scale = total / 20 (one
 *   decimal, never below 1). The manager may change the final rating; the
 *   super admin approves it.
 */
import pool from '../config/db.js';
import { punctualityFor } from './attendancePunctuality.js';

export const SYSTEM_TOTAL = 50;
export const BEHAVIOUR_TOTAL = 50;

// Kept for the 1–5 per-part mark shown next to the marks.
export const ACHIEVEMENT_BANDS = [
  { min_pct: 90, rating: 5 }, { min_pct: 75, rating: 4 }, { min_pct: 60, rating: 3 },
  { min_pct: 40, rating: 2 }, { min_pct: 0, rating: 1 },
];

export const PARTS = ['goals', 'tasks', 'attendance', 'leave', 'training'];
export const PART_LABELS = {
  goals: 'Goals', tasks: 'Task completion', attendance: 'Attendance & punctuality', leave: 'Leave', training: 'Training completed',
};
export const DEFAULT_SYSTEM_MARKS = { goals: 20, tasks: 10, attendance: 10, leave: 5, training: 5 };

export const DEFAULT_BEHAVIOUR_PARAMS = [
  { key: 'job_knowledge', label: 'Job knowledge & skills', max: 8, hint: 'Knows the work, the product and the tools; needs little supervision' },
  { key: 'quality', label: 'Quality of work', max: 8, hint: 'Accurate, right first time, follows the process and standards' },
  { key: 'communication', label: 'Communication', max: 7, hint: 'Clear, timely updates; listens; reports problems early' },
  { key: 'team_coordination', label: 'Team coordination', max: 7, hint: 'Works with other people and departments; helps colleagues' },
  { key: 'ownership', label: 'Ownership & initiative', max: 7, hint: 'Takes responsibility, follows through, suggests improvements' },
  { key: 'customer_focus', label: 'Customer focus', max: 7, hint: 'Internal and external customers: responsive, keeps commitments' },
  { key: 'discipline_safety', label: 'Discipline & safety', max: 6, hint: 'Follows company rules, conduct and safety practices' },
];

export const RATING_WORDS = { 1: 'Poor', 2: 'Below Average', 3: 'Meets Expectations', 4: 'Exceeds Expectations', 5: 'Outstanding' };

const r1 = (v) => Math.round(v * 10) / 10;

export function achievementRating(pct) {
  if (pct == null || !Number.isFinite(Number(pct))) return null;
  return ACHIEVEMENT_BANDS.find((b) => Number(pct) >= b.min_pct).rating;
}

const num = (raw) => (raw === '' || raw == null ? NaN : Number(raw));

/** System marks per part from Performance Settings (marks_goals, …), else the defaults. */
export function systemMarksFrom(settings) {
  const out = {};
  for (const p of PARTS) {
    const v = num(settings?.[`marks_${p}`]);
    out[p] = Number.isFinite(v) && v >= 0 ? v : DEFAULT_SYSTEM_MARKS[p];
  }
  return out;
}

/** The manager's behaviour parameters from Performance Settings, else the defaults. */
export function behaviourParamsFrom(settings) {
  const saved = Array.isArray(settings?.behaviour_params) ? settings.behaviour_params : null;
  const list = (saved || DEFAULT_BEHAVIOUR_PARAMS)
    .map((p, i) => ({
      key: String(p.key || `param_${i + 1}`),
      label: String(p.label || '').trim(),
      max: Number(p.max),
      hint: p.hint ? String(p.hint) : '',
    }))
    .filter((p) => p.label && Number.isFinite(p.max) && p.max > 0);
  return list.length ? list : DEFAULT_BEHAVIOUR_PARAMS;
}

/** Problem with a settings blob's marks, or null. Both halves must add up to 50. */
export function marksSettingsProblem(settings) {
  const sys = systemMarksFrom(settings);
  const sysSum = r1(PARTS.reduce((s, p) => s + sys[p], 0));
  if (sysSum !== SYSTEM_TOTAL) return `System marks add up to ${sysSum}; they must add up to ${SYSTEM_TOTAL}`;
  if (settings?.behaviour_params != null) {
    if (!Array.isArray(settings.behaviour_params) || !settings.behaviour_params.length) return 'Add at least one behaviour parameter';
    for (const p of settings.behaviour_params) {
      if (!String(p?.label || '').trim()) return 'Every behaviour parameter needs a name';
      if (!(Number(p?.max) > 0)) return `Give "${p.label}" its marks`;
    }
    const keys = settings.behaviour_params.map((p) => p.key);
    if (new Set(keys).size !== keys.length) return 'Two behaviour parameters have the same key';
    const bSum = r1(settings.behaviour_params.reduce((s, p) => s + Number(p.max), 0));
    if (bSum !== BEHAVIOUR_TOTAL) return `Behaviour marks add up to ${bSum}; they must add up to ${BEHAVIOUR_TOTAL}`;
  }
  return null;
}

/**
 * Earned system marks. `parts` maps part → { max, earned|null }. Parts with no
 * data are left out and the rest scaled to 50. Null when nothing has data.
 */
export function combineSystem(parts) {
  let earned = 0; let max = 0;
  for (const p of PARTS) {
    const x = parts[p];
    if (!x || x.earned == null || !x.max) continue;
    earned += x.earned; max += x.max;
  }
  return max > 0 ? r1((earned / max) * SYSTEM_TOTAL) : null;
}

/**
 * Parts with NO DATA (no goals set, no project tasks, no training, no
 * attendance) are the manager's to mark (owner, 2026-11-26: "editable for an
 * employee who has no goals or tasks or training"): 1–5 stars → stars / 5 of
 * the part's marks, or 'na' (not applicable to this job) → left out and the
 * rest scaled to 50. Every no-data part needs one or the other.
 * Returns { parts, system_marks } or { error }.
 */
export function withManualMarks(card, manual) {
  const parts = {};
  for (const p of PARTS) {
    const x = card.parts?.[p];
    if (!x) continue;
    if (!x.max || x.earned != null) { parts[p] = x; continue; }
    const v = manual?.[p];
    if (v === 'na') { parts[p] = { ...x, manual: 'na' }; continue; }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      return { error: `"${x.label}" has no data for this period — rate it 1 to 5 or mark it not applicable`, part: p };
    }
    parts[p] = { ...x, earned: r1((n / 5) * x.max), mark: n, manual: n };
  }
  return { parts, system_marks: combineSystem(parts) };
}

/**
 * The manager's marks from their 1–5 stars per parameter. Returns
 * { rows, total } or { error } when a parameter is not rated.
 */
export function behaviourMarks(params, stars) {
  const rows = [];
  for (const p of params) {
    const s = Number(stars?.[p.key]);
    if (!Number.isInteger(s) || s < 1 || s > 5) return { error: `Rate "${p.label}" from 1 to 5` };
    rows.push({ key: p.key, label: p.label, max: p.max, stars: s, marks: r1((s / 5) * p.max) });
  }
  const got = rows.reduce((a, r) => a + r.marks, 0);
  const max = params.reduce((a, p) => a + p.max, 0);
  return { rows, total: r1((got / max) * BEHAVIOUR_TOTAL) };
}

/**
 * Total out of 100 and the suggested 1–5 rating. With no system data the
 * manager's half is doubled (it is then the only measure); either half may be
 * null before the manager review.
 */
export function totalMarks(systemMarks, managerMarks) {
  let total = null;
  if (systemMarks != null && managerMarks != null) total = r1(systemMarks + managerMarks);
  else if (managerMarks != null) total = r1(managerMarks * 2);
  else if (systemMarks != null) total = r1(systemMarks * 2);
  return { total, rating: ratingFromTotal(total) };
}

export function ratingFromTotal(total) {
  if (total == null || !Number.isFinite(Number(total))) return null;
  return Math.max(1, r1(Number(total) / 20));
}

export async function performanceSettings(companyId, db = pool) {
  // A super admin with no company saves under company 0, so read that too —
  // the company's own row wins.
  const { rows } = await db.query(
    `SELECT settings FROM company_settings
      WHERE module = 'performance' AND company_id IN ($1::int, 0)
      ORDER BY (company_id = $1::int) DESC LIMIT 1`, [companyId ?? 0]).catch(() => ({ rows: [] }));
  return rows[0]?.settings || {};
}

/** The review's period: its cycle's dates, else the last 12 months; never past today. */
export async function reviewPeriod(review, db = pool) {
  const today = new Date().toLocaleDateString('en-CA');
  let from = null; let to = null;
  if (review.review_cycle_id) {
    const { rows: [c] } = await db.query(
      `SELECT start_date::text AS s, end_date::text AS e FROM review_cycles WHERE id = $1`, [review.review_cycle_id]);
    from = c?.s || null; to = c?.e || null;
  }
  if (!from || !to) {
    const d = new Date(); d.setFullYear(d.getFullYear() - 1);
    from = d.toLocaleDateString('en-CA'); to = today;
  }
  return { from, to: [to, today].sort()[0], cycleEnd: to };
}

async function goalsFor(review, from, cycleEnd, db) {
  const { rows } = await db.query(`
    SELECT COUNT(*)::int AS goals,
           COUNT(*) FILTER (WHERE status = 'achieved')::int AS achieved,
           SUM(LEAST(COALESCE(progress_pct, 0), 100) * COALESCE(NULLIF(weightage, 0), 1))
             / NULLIF(SUM(COALESCE(NULLIF(weightage, 0), 1)), 0) AS pct
      FROM performance_goals
     WHERE employee_id = $1 AND deleted_at IS NULL
       AND ($4::int IS NULL OR company_id IS NULL OR company_id = $4)
       AND (cycle_id = $2
            OR (cycle_id IS NULL AND COALESCE(due_date, created_at::date) BETWEEN $3::date AND $5::date))`,
  [review.employee_id, review.review_cycle_id ?? null, from, review.company_id ?? null, cycleEnd]);
  const g = rows[0] || {};
  const pct = g.goals ? Math.round(Number(g.pct || 0)) : null;
  return { goals: g.goals || 0, achieved: g.achieved || 0, pct, rating: achievementRating(pct) };
}

async function tasksFor(review, from, to, db) {
  // `tasks` is the Projects module's task table (assigned_to → employees).
  // Done = 'done' / 'completed'; on time = done no later than its due date.
  const { rows } = await db.query(`
    SELECT COUNT(*)::int AS tasks,
           COUNT(*) FILTER (WHERE LOWER(status) IN ('done','completed'))::int AS done,
           COUNT(*) FILTER (WHERE LOWER(status) IN ('done','completed')
                              AND updated_at::date <= COALESCE(due_date, end_date))::int AS on_time,
           COUNT(*) FILTER (WHERE LOWER(status) NOT IN ('done','completed','cancelled')
                              AND COALESCE(due_date, end_date) < CURRENT_DATE)::int AS overdue
      FROM tasks
     WHERE assigned_to = $1 AND deleted_at IS NULL AND LOWER(COALESCE(status,'')) <> 'cancelled'
       AND COALESCE(due_date, end_date, created_at::date) BETWEEN $2::date AND $3::date`,
  [review.employee_id, from, to]).catch(() => ({ rows: [{}] }));
  const t = rows[0] || {};
  const pct = t.tasks ? Math.round((t.done / t.tasks) * 100) : null;
  return { tasks: t.tasks || 0, done: t.done || 0, on_time: t.on_time || 0, overdue: t.overdue || 0, pct, rating: achievementRating(pct) };
}

async function trainingFor(review, from, to, db) {
  // Learning Center enrolments on programmes held in the period. Cancelled
  // programmes and withdrawn enrolments do not count; a no-show counts as
  // not completed.
  const { rows } = await db.query(`
    SELECT COUNT(*)::int AS enrolled,
           COUNT(*) FILTER (WHERE te.status = 'completed')::int AS completed
      FROM training_enrollments te
      JOIN training_programs tp ON tp.id = te.program_id
     WHERE te.employee_id = $1 AND tp.deleted_at IS NULL
       AND LOWER(COALESCE(tp.status, '')) NOT IN ('cancelled', 'draft')
       AND LOWER(COALESCE(te.status, '')) NOT IN ('cancelled', 'withdrawn', 'rejected')
       AND COALESCE(te.completion_date, tp.end_date, tp.scheduled_date, te.created_at::date) BETWEEN $2::date AND $3::date`,
  [review.employee_id, from, to]).catch(() => ({ rows: [{}] }));
  const t = rows[0] || {};
  const pct = t.enrolled ? Math.round((t.completed / t.enrolled) * 100) : null;
  return { enrolled: t.enrolled || 0, completed: t.completed || 0, pct, rating: achievementRating(pct) };
}

/** The full scorecard for a performance_reviews row. */
export async function scorecardFor(review, db = pool) {
  const { from, to, cycleEnd } = await reviewPeriod(review, db);
  const [att, goals, tasks, training, settings] = await Promise.all([
    punctualityFor(review.employee_id, from, to, review.company_id, db),
    goalsFor(review, from, cycleEnd, db),
    tasksFor(review, from, to, db),
    trainingFor(review, from, to, db),
    performanceSettings(review.company_id, db),
  ]);
  const max = systemMarksFrom(settings);
  const hasAttendance = !!(att.present_days || att.absent_days || att.leave_days);
  // 1–5 per part (shown beside the marks).
  const marks = {
    goals: goals.rating,
    tasks: tasks.rating,
    attendance: att.score ?? null,
    leave: hasAttendance ? (att.leave_rating ?? null) : null,
    training: training.rating,
  };
  const earnedOf = {
    goals: goals.pct != null ? (goals.pct / 100) * max.goals : null,
    tasks: tasks.pct != null ? (tasks.pct / 100) * max.tasks : null,
    attendance: marks.attendance != null ? (Number(marks.attendance) / 5) * max.attendance : null,
    leave: marks.leave != null ? (Number(marks.leave) / 5) * max.leave : null,
    training: training.pct != null ? (training.pct / 100) * max.training : null,
  };
  const parts = {};
  for (const p of PARTS) {
    parts[p] = { label: PART_LABELS[p], max: max[p], earned: earnedOf[p] == null || !max[p] ? null : r1(earnedOf[p]), mark: marks[p] };
  }
  const systemMarks = combineSystem(parts);
  return {
    from, to,
    parts,
    marks,
    system_marks: systemMarks,          // out of 50, scaled over the parts with data
    system_total: SYSTEM_TOTAL,
    behaviour_params: behaviourParamsFrom(settings),
    behaviour_total: BEHAVIOUR_TOTAL,
    // Before the manager rates: the system half alone, on the 1–5 scale.
    suggested_rating: ratingFromTotal(systemMarks != null ? systemMarks * 2 : null),
    goals,
    tasks,
    training,
    attendance: att,
    bands: ACHIEVEMENT_BANDS,
  };
}
