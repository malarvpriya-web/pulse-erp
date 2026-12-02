#!/usr/bin/env node
/**
 * Sample data for EVERY Performance page (owner, 2026-11-25: "add sample data
 * for all pages, it will be easy for me to analyse each page"). Tops up
 * performance-goals.mjs (goals / reviews / 360° for EMP001-003) with:
 *
 *   My Reviews · My Team · Final Approval   one review per stage in the FY 2026-27 sample
 *                                           cycle for the "(Sample)" employees: waiting for
 *                                           the super admin, approved, sent back to the manager
 *   Review history · bell curve · reports    completed FY 2025-26 reviews for them
 *   Goals & KPIs · KRA Templates             goals for them, one each from a KRA template
 *   Default marks (task completion)          project tasks in the sample projects
 *   Calibration                              one session in progress, one adjustment
 *   Increment Planning                       rating bands + submitted / approved / rejected
 *   Promotion Planning                       one submitted, one approved
 *
 * Writes go straight to the tables: nothing is pushed to payroll, no employee
 * record (designation / grade / salary) is changed, no notification is sent,
 * no talent assessment is touched.
 *
 *   node scripts/samples/performance-sample-topup.mjs --add | --remove | --status
 *
 * Run from Pulse/backend, after performance-goals.mjs --add (it needs the two
 * sample cycles). How rows are marked, so --remove touches nothing real:
 *   reviews, competencies      employees 64885-64887 in the two "Sample:" cycles
 *   goals                      title "Sample: …", review_period "FY 2026-27 (sample)"
 *   tasks                      title "Sample: … (Sample)" in PRJ-SAMPLE-01/02
 *   calibration / bands        name "Sample: …"
 *   increments / promotions    justification "Sample: …" in a sample cycle
 *   past salary revisions      entry_mode 'sample' for 64885-64887 (from joining) —
 *                              before the salary in force, so payroll is unchanged
 *
 * 2026-11-26: the reviews carry the manager's behaviour marks (50) and the
 * total out of 100; the approved one carries the super admin's hike.
 */
import pool from '../../src/config/db.js';
import { scorecardFor, behaviourMarks, totalMarks } from '../../src/shared/performanceScorecard.js';

const COMPANY = 1;
const MANAGER = 2;              // employee 2 — their reporting manager
const SUPER_ADMIN_USER = 848;   // superadmin@manifest.in
const KARTHIK = 64885, PRIYA = 64886, SURESH = 64887;
const PEOPLE = [KARTHIK, PRIYA, SURESH];
const PERIOD = 'FY 2026-27 (sample)';
const mode = process.argv[2];

async function cycles(db) {
  const { rows } = await db.query(
    `SELECT id, status FROM review_cycles WHERE company_id = $1 AND name LIKE 'Sample:%' AND review_period LIKE '%(sample)'`, [COMPANY]);
  const past = rows.find((r) => r.status === 'completed');
  const current = rows.find((r) => r.status === 'active');
  if (!past || !current) throw new Error('Run scripts/samples/performance-goals.mjs --add first (the two sample cycles are missing).');
  return { past: past.id, current: current.id };
}

async function projectIds(db) {
  const { rows } = await db.query(`SELECT id, project_code FROM projects WHERE project_code IN ('PRJ-SAMPLE-01','PRJ-SAMPLE-02') ORDER BY project_code`);
  return rows.map((r) => r.id);
}

async function status(db) {
  const c = await cycles(db);
  const q = async (sql, p) => Number((await db.query(sql, p)).rows[0].n);
  return {
    reviews: await q(`SELECT COUNT(*) n FROM performance_reviews WHERE employee_id = ANY($1) AND review_cycle_id = ANY($2) AND deleted_at IS NULL`, [PEOPLE, [c.past, c.current]]),
    goals: await q(`SELECT COUNT(*) n FROM performance_goals WHERE employee_id = ANY($1) AND goal_title LIKE 'Sample: %' AND review_period = $2 AND deleted_at IS NULL`, [PEOPLE, PERIOD]),
    tasks: await q(`SELECT COUNT(*) n FROM tasks WHERE task_title LIKE 'Sample: %(Sample)' AND project_id = ANY($1)`, [await projectIds(db)]),
    calibration_sessions: await q(`SELECT COUNT(*) n FROM calibration_sessions WHERE company_id = $1 AND session_name LIKE 'Sample: %'`, [COMPANY]),
    increment_bands: await q(`SELECT COUNT(*) n FROM increment_bands WHERE company_id = $1 AND band_name LIKE 'Sample: %'`, [COMPANY]),
    increments: await q(`SELECT COUNT(*) n FROM increment_recommendations WHERE company_id = $1 AND justification LIKE 'Sample:%' AND cycle_id = ANY($2)`, [COMPANY, [c.past, c.current]]),
    promotions: await q(`SELECT COUNT(*) n FROM promotion_recommendations WHERE company_id = $1 AND justification LIKE 'Sample:%' AND cycle_id = ANY($2)`, [COMPANY, [c.past, c.current]]),
  };
}

async function remove(db) {
  const c = await cycles(db);
  const cyc = [c.past, c.current];
  await db.query(`DELETE FROM promotion_recommendations WHERE company_id = $1 AND justification LIKE 'Sample:%' AND cycle_id = ANY($2)`, [COMPANY, cyc]);
  await db.query(`DELETE FROM increment_recommendations WHERE company_id = $1 AND justification LIKE 'Sample:%' AND cycle_id = ANY($2)`, [COMPANY, cyc]);
  await db.query(`DELETE FROM increment_bands WHERE company_id = $1 AND band_name LIKE 'Sample: %'`, [COMPANY]);
  await db.query(`DELETE FROM calibration_adjustments WHERE session_id IN (SELECT id FROM calibration_sessions WHERE company_id = $1 AND session_name LIKE 'Sample: %')`, [COMPANY]);
  await db.query(`DELETE FROM calibration_sessions WHERE company_id = $1 AND session_name LIKE 'Sample: %'`, [COMPANY]);
  await db.query(`DELETE FROM tasks WHERE task_title LIKE 'Sample: %(Sample)' AND project_id = ANY($1)`, [await projectIds(db)]);
  await db.query(`DELETE FROM performance_goals WHERE employee_id = ANY($1) AND goal_title LIKE 'Sample: %' AND review_period = $2`, [PEOPLE, PERIOD]);
  const { rows } = await db.query(`SELECT id FROM performance_reviews WHERE employee_id = ANY($1) AND review_cycle_id = ANY($2)`, [PEOPLE, cyc]);
  const ids = rows.map((r) => r.id);
  await db.query(`DELETE FROM employee_salary_assignments WHERE employee_id = ANY($1) AND entry_mode = 'sample'`, [PEOPLE]);
  await db.query(`DELETE FROM performance_competencies WHERE review_id = ANY($1)`, [ids]);
  await db.query(`DELETE FROM performance_reviews WHERE id = ANY($1)`, [ids]);
}

// ── data ────────────────────────────────────────────────────────────────────
const PAST = { // FY 2025-26, completed: [self, manager/final, calibrated]
  [KARTHIK]: [3.5, 3.6, null, 'Ran Line 2 with two unplanned stoppages all year.', 'Changeover times still long on the old press.'],
  [PRIYA]:   [4.0, 4.2, 4.3, 'Incoming inspection reject rate down from 3.1 % to 1.4 %.', 'Supplier audits slipped by a month.'],
  [SURESH]:  [3.8, 3.4, null, 'Closed 140 AMC visits; two customers renewed because of it.', 'Repeat visits on the same fault were too high.'],
};

const GOALS = { // [title, category, unit, target, achieved, weight, kraName?]
  [KARTHIK]: [
    ['Sample: Projects delivered on the promised date', 'KRA', '%', 100, 82, 40, 'Sample: Projects delivered on the promised date (Sample)'],
    ['Sample: Line 2 OEE', 'Production', '%', 85, 78, 35],
    ['Sample: Safety observations logged', 'Safety', 'observations', 24, 20, 25],
  ],
  [PRIYA]: [
    ['Sample: Customer issues closed within SLA', 'KRA', '%', 95, 93, 30, 'Sample: Customer issues closed within SLA (Sample)'],
    ['Sample: Incoming inspection reject rate below 1 %', 'Quality', '%', 100, 96, 40],
    ['Sample: Supplier audits completed', 'Quality', 'audits', 8, 7, 30],
  ],
  [SURESH]: [
    ['Sample: Customer issues closed within SLA', 'KRA', '%', 95, 71, 40, 'Sample: Customer issues closed within SLA (Sample)'],
    ['Sample: AMC visits completed', 'Service', 'visits', 150, 96, 35],
    ['Sample: Repeat-fault visits below 5 %', 'Service', '%', 100, 40, 25],
  ],
};

const TASKS = { // [title, status, due, project index]
  [KARTHIK]: [['Commission Line 2 conveyor', 'done', '2026-06-15', 0], ['PLC panel wiring check', 'done', '2026-08-10', 0],
              ['Line 2 trial run report', 'done', '2026-09-20', 0], ['Spare parts list for Line 2', 'in_progress', '2026-11-10', 0]],
  [PRIYA]:   [['FAT checklist for Line 2', 'done', '2026-07-05', 0], ['Supplier audit — castings vendor', 'done', '2026-09-12', 0],
              ['Calibration of inspection gauges', 'review', '2026-11-20', 0]],
  [SURESH]:  [['AMC visit — customer site A', 'done', '2026-05-20', 1], ['AMC visit — customer site B', 'done', '2026-07-18', 1],
              ['Repeat fault root cause report', 'in_progress', '2026-09-30', 1], ['AMC visit — customer site C', 'todo', '2026-10-25', 1]],
};

async function add(db) {
  const c = await cycles(db);
  const s = await status(db);
  if (s.reviews || s.goals || s.tasks || s.calibration_sessions || s.increment_bands || s.increments || s.promotions) {
    throw new Error(`Sample top-up already there (${JSON.stringify(s)}). Run --remove first.`);
  }
  const [prj1, prj2] = await projectIds(db);
  const { rows: kras } = await db.query(`SELECT id, name FROM kra_definitions WHERE company_id = $1 AND name LIKE 'Sample:%'`, [COMPANY]);
  const kraId = (n) => kras.find((k) => k.name === n)?.id ?? null;

  // 1. Past cycle: completed reviews (history, bell curve, increments)
  const pastIds = {};
  for (const [emp, [self, fin, cal, ach, chal]] of Object.entries(PAST)) {
    const { rows: [r] } = await db.query(
      `INSERT INTO performance_reviews (employee_id, review_cycle_id, review_period, review_type, manager_id, company_id, status,
         self_rating, achievements, challenges, self_submitted_at, manager_rating, final_rating, overall_rating, manager_comments,
         manager_submitted_at, calibrated_rating, hr_comments, hr_submitted_at, created_at, updated_at)
       VALUES ($1,$2,'FY 2025-26 (sample)','annual',$3,$4,'completed',$5,$6,$7,'2026-04-08',$8::numeric,$8::numeric,COALESCE($9::numeric,$8::numeric),
               'Sample: steady year; see goals.', '2026-04-18', $9::numeric, 'Sample: approved.', '2026-04-28', '2026-04-01', '2026-04-28')
       RETURNING id`, [emp, c.past, MANAGER, COMPANY, self, ach, chal, fin, cal]);
    pastIds[emp] = r.id;
  }

  // 2. Goals (FY 2026-27), one from a KRA template each
  for (const [emp, list] of Object.entries(GOALS)) {
    for (const [title, cat, unit, target, achieved, weight, kra] of list) {
      const pct = Math.min(100, Math.round((achieved / target) * 100));
      await db.query(
        `INSERT INTO performance_goals (employee_id, review_period, goal_title, goal_description, target_value, achieved_value,
           weightage, priority, category, due_date, unit, goal_type, cycle_id, company_id, progress_pct, status, kra_definition_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'Medium',$8,'2027-03-31',$9,'individual',$10,$11,$12,$13,$14)`,
        [emp, PERIOD, title, 'Sample goal for the FY 2026-27 appraisal.', target, achieved, weight, cat, unit,
         c.current, COMPANY, pct, pct >= 100 ? 'achieved' : pct < 50 ? 'at_risk' : 'active', kra ? kraId(kra) : null]);
    }
  }

  // 3. Project tasks (task-completion mark)
  for (const [emp, list] of Object.entries(TASKS)) {
    for (const [title, st, due, p] of list) {
      await db.query(
        `INSERT INTO tasks (project_id, task_title, task_description, assigned_to, assignment_type, priority, status,
           start_date, due_date, progress, created_at, updated_at)
         VALUES ($1,$2,'Sample task for the performance default marks.',$3,'individual','medium',$4::varchar,
           ($5::date - 20), $5::date, $6, ($5::date - 20), CASE WHEN $4::text = 'done' THEN ($5::date - 2) ELSE NOW() END)`,
        [[prj1, prj2][p], `Sample: ${title} (Sample)`, emp, st, due, st === 'done' ? 100 : st === 'review' ? 90 : st === 'in_progress' ? 50 : 0]);
    }
  }

  // 4. Current cycle: one review per stage
  const insertCurrent = async (emp, fields) => {
    const cols = ['employee_id', 'review_cycle_id', 'review_period', 'review_type', 'manager_id', 'company_id', ...Object.keys(fields)];
    const vals = [emp, c.current, PERIOD, 'annual', MANAGER, COMPANY, ...Object.values(fields)];
    const { rows: [r] } = await db.query(
      `INSERT INTO performance_reviews (${cols.join(',')}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, vals);
    return r;
  };
  const self = (rating, ach, chal, learn, next) => ({
    self_rating: rating, achievements: ach, challenges: chal, learnings: learn, next_goals: next,
    self_comments: 'Sample self-review.', self_submitted_at: '2026-11-12',
  });
  // Karthik — manager has reviewed: waiting for the super admin
  const k = await insertCurrent(KARTHIK, {
    status: 'manager_submitted',
    ...self(3.5, 'Line 2 commissioned on time; OEE up from 71 % to 78 %.', 'Spare parts for the old press are slow to arrive.',
      'PLC basics course; trained two new operators.', 'OEE 85 %; cut changeover time by a third.'),
    manager_rating: 3.8, final_rating: 3.8, kra_score: 82, behavioral_score: 80,
    manager_comments: 'Sample: dependable on the line, good with new operators. Recommend the shift-lead track.',
    promotion_recommendation: false, salary_revision_percentage: 8, manager_submitted_at: '2026-11-20',
  });
  // Priya — approved by the super admin
  const p = await insertCurrent(PRIYA, {
    status: 'completed',
    ...self(4.0, 'Reject rate held below 1 % for six months; seven supplier audits.', 'One audit postponed by the supplier.',
      'Lead auditor training (ISO 9001).', 'Start the supplier scorecard; mentor one inspector.'),
    manager_rating: 4.3, final_rating: 4.3, overall_rating: 4.4, kra_score: 93, behavioral_score: 90,
    manager_comments: 'Sample: best quality year we have had; ready for a senior role.',
    promotion_recommendation: true, salary_revision_percentage: 12, manager_submitted_at: '2026-11-15',
    calibrated_rating: 4.4, hr_comments: 'Sample: approved, calibrated up for the supplier audit work.', hr_submitted_at: '2026-11-22',
  });
  // Suresh — the super admin sent it back to the manager
  const sres = await insertCurrent(SURESH, {
    status: 'self_submitted',
    ...self(4.0, '96 AMC visits so far; two renewals won.', 'Repeat-fault visits still high on older units.',
      'Started the drive-fault diagnosis course.', 'Repeat faults below 5 %; finish 150 visits.'),
    manager_rating: 4.0, final_rating: 4.0, manager_comments: 'Sample: good effort on visits.', manager_submitted_at: '2026-11-18',
    returned_at: '2026-11-21',
    return_note: 'Sample: the rating looks high against 40 % on repeat faults and 71 % within SLA — please look at the default marks again.',
  });
  // The manager's behaviour stars (1–5 per parameter) → 50 marks; + system 50 = /100.
  const STARS = {
    [k.id]: { job_knowledge: 4, quality: 4, communication: 3, team_coordination: 4, ownership: 4, customer_focus: 3, discipline_safety: 5 },
    [p.id]: { job_knowledge: 5, quality: 5, communication: 4, team_coordination: 4, ownership: 5, customer_focus: 4, discipline_safety: 4 },
    [sres.id]: { job_knowledge: 4, quality: 3, communication: 4, team_coordination: 4, ownership: 3, customer_focus: 5, discipline_safety: 4 },
  };
  for (const r of [k, p, sres]) {
    const card = await scorecardFor(r, db);
    const bm = behaviourMarks(card.behaviour_params, STARS[r.id]);
    const t = totalMarks(card.system_marks, bm.total);
    await db.query(
      `UPDATE performance_reviews SET system_rating = $2, scorecard = $3::jsonb, attendance_score = $4, attendance_summary = $5::jsonb,
              manager_marks = $6::jsonb, manager_marks_total = $7, system_marks_total = $8, total_marks = $9,
              manager_rating = $10, behavioral_score = $11 WHERE id = $1`,
      [r.id, t.rating, JSON.stringify({ ...card, manager_marks: bm.rows, manager_marks_total: bm.total, total_marks: t.total, suggested_rating: t.rating }),
       card.attendance?.score ?? null, JSON.stringify(card.attendance), JSON.stringify(bm.rows), bm.total, card.system_marks, t.total,
       Math.max(1, Math.round(bm.total) / 10), Math.round(bm.total * 2 * 100) / 100]);
  }
  // Priya: the super admin decided 12 % at final approval (not pushed to payroll).
  await db.query(`UPDATE performance_reviews SET approved_hike_pct = 12, hike_effective_date = '2027-04-01' WHERE id = $1`, [p.id]);
  // Earlier salary revisions (from joining, then a yearly hike), so Final
  // Approval and the Increment Dashboard show a salary history.
  const EARLIER = {
    [KARTHIK]: [['2024-09-02', 25000], ['2025-04-01', 27500]],
    [PRIYA]: [['2024-09-02', 26000], ['2025-04-01', 28000]],
    [SURESH]: [['2025-01-06', 27000]],
  };
  for (const emp of PEOPLE) {
    for (const [from, basic] of EARLIER[emp]) {
      await db.query(
        `INSERT INTO employee_salary_assignments (employee_id, structure_id, effective_from, basic_salary, special_allowance, company_id, entry_mode)
         SELECT $1, structure_id, $2::date, $3, 0, company_id, 'sample' FROM employee_salary_assignments
          WHERE employee_id = $1 AND entry_mode IS DISTINCT FROM 'sample' ORDER BY effective_from LIMIT 1
         ON CONFLICT (employee_id, effective_from) DO NOTHING`, [emp, from, basic]);
    }
  }
  // Competency scores (My Reviews → Competencies)
  for (const [r, list] of [[k, [['Technical skill', 3, 4], ['Safety', 4, 4], ['Teamwork', 4, 3], ['Problem solving', 3, 3]]],
                           [p, [['Technical skill', 4, 5], ['Attention to detail', 5, 5], ['Communication', 4, 4], ['Teamwork', 4, 4]]],
                           [sres, [['Technical skill', 4, null], ['Customer handling', 4, null], ['Problem solving', 3, null]]]]) {
    for (const [name, selfS, mgrS] of list) {
      await db.query(`INSERT INTO performance_competencies (review_id, employee_id, competency_name, self_score, manager_score, company_id)
                      VALUES ($1,$2,$3,$4,$5,$6)`, [r.id, r.employee_id, name, selfS, mgrS, COMPANY]);
    }
  }

  // 5. Calibration — one session in progress for the current cycle
  const { rows: [sess] } = await db.query(
    `INSERT INTO calibration_sessions (company_id, cycle_id, department, session_name, session_date, status, notes, bell_curve_target)
     VALUES ($1,$2,NULL,'Sample: FY 2026-27 calibration — Production, Quality, Service','2027-04-10','in_progress',
             'Sample: compare manager ratings across the three teams before approval.',
             '{"5":10,"4":20,"3":40,"2":20,"1":10}'::jsonb) RETURNING id`, [COMPANY, c.current]);
  await db.query(
    `INSERT INTO calibration_adjustments (session_id, review_id, employee_id, company_id, original_rating, proposed_rating, justification, adjusted_at)
     VALUES ($1,$2,$3,$4,3.8,3.6,'Sample: OEE target missed by 7 points; align with the Production average.', NOW())`,
    [sess.id, k.id, KARTHIK, COMPANY]);

  // 6. Increment bands + recommendations (from the FY 2025-26 ratings)
  for (const [name, from, to, min, max, def] of [
    ['Sample: Outstanding', 4.5, 5.0, 12, 18, 15], ['Sample: Exceeds', 3.75, 4.49, 9, 12, 10],
    ['Sample: Meets', 3.0, 3.74, 5, 8, 7], ['Sample: Below', 1.0, 2.99, 0, 3, 0]]) {
    await db.query(
      `INSERT INTO increment_bands (company_id, cycle_id, band_name, rating_from, rating_to, increment_pct_min, increment_pct_max, increment_pct_default, budget_pct, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,8,true)`, [COMPANY, c.past, name, from, to, min, max, def]);
  }
  const monthly = 30000;
  for (const [emp, pct, st, just, rej] of [
    [KARTHIK, 7, 'submitted', 'Sample: meets expectations (3.6) — Meets band default 7 %.', null],
    [PRIYA, 12, 'approved', 'Sample: rating 4.3 — Exceeds band, top of range for the audit work.', null],
    [SURESH, 9, 'rejected', 'Sample: manager proposed 9 % on a 3.4 rating.', 'Sample: above the Meets band (5–8 %) — resubmit within the band.'],
  ]) {
    const newMonthly = Math.round(monthly * (1 + pct / 100));
    await db.query(
      `INSERT INTO increment_recommendations (company_id, employee_id, review_id, cycle_id, current_ctc, recommended_increment_pct, recommended_new_ctc,
         final_increment_pct, final_new_ctc, effective_date, justification, status, submitted_by, approved_by, approved_at, rejection_reason,
         payroll_synced, current_annual_ctc, new_annual_ctc)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'2026-04-01',$10,$11,$12,$13,$14,$15,false,$16,$17)`,
      [COMPANY, emp, pastIds[emp], c.past, monthly, pct, newMonthly,
       st === 'approved' ? pct : null, st === 'approved' ? newMonthly : null, just, st, MANAGER,
       st === 'submitted' ? null : null, st === 'submitted' ? null : '2026-04-30', rej, monthly * 12, newMonthly * 12]);
  }

  // 7. Promotions — nothing is changed on the employee record
  await db.query(
    `INSERT INTO promotion_recommendations (company_id, employee_id, review_id, cycle_id, current_designation, proposed_designation,
       current_department, proposed_department, effective_date, justification, performance_rating, years_in_role, status, submitted_by)
     VALUES ($1,$2,$3,$4,'Quality Inspector','Senior Quality Inspector','Quality','Quality','2027-04-01',
       'Sample: two strong years (4.3, 4.4); leads supplier audits already.',4.4,2.2,'submitted',$5)`,
    [COMPANY, PRIYA, p.id, c.current, MANAGER]);
  await db.query(
    `INSERT INTO promotion_recommendations (company_id, employee_id, review_id, cycle_id, current_designation, proposed_designation,
       current_department, proposed_department, effective_date, justification, performance_rating, years_in_role, status, submitted_by, approved_at)
     VALUES ($1,$2,$3,$4,'Machine Operator','Line Lead — Line 2','Production','Production','2026-07-01',
       'Sample: ran Line 2 commissioning; approved last cycle, not yet processed.',3.6,1.8,'approved',$5,'2026-05-05')`,
    [COMPANY, KARTHIK, pastIds[KARTHIK], c.past, MANAGER]);
  void SUPER_ADMIN_USER;
}

const db = await pool.connect();
try {
  if (mode === '--status') console.log(await status(db));
  else if (mode === '--add' || mode === '--remove') {
    await db.query('BEGIN');
    if (mode === '--add') await add(db); else await remove(db);
    await db.query('COMMIT');
    console.log(mode === '--add' ? 'added' : 'removed', await status(db));
  } else {
    console.log('Usage: node scripts/samples/performance-sample-topup.mjs --add | --remove | --status');
  }
} catch (e) {
  await db.query('ROLLBACK').catch(() => {});
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  db.release();
  await pool.end();
}
