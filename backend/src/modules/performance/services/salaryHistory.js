/**
 * Salary history for the super admin's hike decision (owner, 2026-11-26:
 * "review all the past years' salary and hiked percentage and amount").
 *
 *   revisions   every employee_salary_assignments row, oldest first, with its
 *               annual CTC (stored, or worked out from the Basic by the CTC
 *               engine) and the change from the revision before — amount and %
 *   increments  past increment_recommendations (appraisal hikes): cycle, %,
 *               amount, status, whether Finance has pushed it to payroll
 *   current     the annual CTC in force today
 *   suggestion  the manager's suggested hike and the increment band for the
 *               rating (Increment Planning → Bands), when one is set
 */
import { currentAnnualCtc } from '../../payroll/salaryProposals.service.js';

const iso = (d) => (d == null ? null : d instanceof Date ? d.toLocaleDateString('en-CA') : String(d).slice(0, 10));
const money = (v) => (v == null ? null : Math.round(Number(v)));

export async function salaryHistoryFor(db, review) {
  const companyId = review.company_id;
  const employeeId = review.employee_id;
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;

  const { rows: [emp] } = await db.query(
    `SELECT id, name, office_id, designation, department, joining_date::text AS joining_date
       FROM employees WHERE id = $1`, [employeeId]);

  const { rows: revs } = await db.query(
    `SELECT a.id, a.effective_from::text AS effective_from, a.basic_salary, a.annual_ctc, a.proposal_id
       FROM employee_salary_assignments a
      WHERE a.employee_id = $1
      ORDER BY a.effective_from, a.created_at`, [employeeId]);

  const revisions = [];
  let prev = null; let prevBasic = null;
  for (const r of revs) {
    let annual = r.annual_ctc != null ? Number(r.annual_ctc) : null;
    let basis = annual != null ? 'stored' : null;
    if (annual == null) {
      const c = await currentAnnualCtc({ company_id: companyId, employee_id: employeeId, on_date: r.effective_from, client: db }).catch(() => null);
      if (c?.annual_ctc != null) { annual = c.annual_ctc; basis = c.basis; }
    }
    // The change is on annual CTC when both revisions have one; otherwise on
    // the monthly Basic (an old revision the CTC engine cannot price).
    const basic = r.basic_salary != null ? Number(r.basic_salary) : null;
    let change = null; let base = null; let changeOn = null;
    if (revisions.length && prev != null && annual != null && revisions[revisions.length - 1].annual_ctc != null) {
      change = annual - prev; base = prev; changeOn = 'annual_ctc';
    } else if (revisions.length && prevBasic != null && basic != null) {
      change = basic - prevBasic; base = prevBasic; changeOn = 'basic_monthly';
    }
    revisions.push({
      effective_from: r.effective_from,
      basic_monthly: money(basic),
      annual_ctc: money(annual),
      basis,
      change_amount: change == null ? null : money(change),
      change_pct: change == null || !base ? null : Math.round((change / base) * 10000) / 100,
      change_on: changeOn,
      from_proposal: r.proposal_id != null,
    });
    if (annual != null) prev = annual;
    if (basic != null) prevBasic = basic;
  }

  const { rows: incs } = await db.query(
    `SELECT ir.id, ir.status, ir.effective_date::text AS effective_date, ir.approved_at,
            COALESCE(ir.final_increment_pct, ir.recommended_increment_pct) AS pct,
            COALESCE(ir.current_annual_ctc, ir.current_ctc) AS before_ctc,
            COALESCE(ir.final_new_ctc, ir.new_annual_ctc, ir.recommended_new_ctc) AS after_ctc,
            ir.proposal_id, ir.payroll_synced, ir.review_id, rc.name AS cycle_name
       FROM increment_recommendations ir
       LEFT JOIN review_cycles rc ON rc.id = ir.cycle_id
      WHERE ir.employee_id = $1 AND ir.company_id = $2
      ORDER BY COALESCE(ir.effective_date, ir.created_at::date) DESC`, [employeeId, companyId]);
  const increments = incs.map((i) => ({
    id: i.id,
    cycle: i.cycle_name,
    status: i.status,
    pct: i.pct == null ? null : Number(i.pct),
    amount: i.before_ctc != null && i.after_ctc != null ? money(i.after_ctc - i.before_ctc) : null,
    before_ctc: money(i.before_ctc),
    after_ctc: money(i.after_ctc),
    effective_date: i.effective_date,
    pushed_to_payroll: i.proposal_id != null || !!i.payroll_synced,
    this_review: String(i.review_id) === String(review.id),
  }));

  const cur = await currentAnnualCtc({ company_id: companyId, employee_id: employeeId, on_date: today, client: db }).catch(() => null);

  const rating = Number(review.calibrated_rating ?? review.final_rating);
  let band = null;
  if (Number.isFinite(rating)) {
    const { rows: [b] } = await db.query(
      `SELECT band_name, increment_pct_min, increment_pct_max, increment_pct_default
         FROM increment_bands
        WHERE company_id = $1 AND is_active AND $2::numeric BETWEEN rating_from AND rating_to
          AND (cycle_id IS NULL OR cycle_id = $3::int)
        ORDER BY (cycle_id IS NOT NULL) DESC, rating_from DESC LIMIT 1`,
      [companyId, rating, review.review_cycle_id ?? null]);
    if (b) band = { name: b.band_name, min: Number(b.increment_pct_min), max: Number(b.increment_pct_max), default: Number(b.increment_pct_default) };
  }

  // Average of the hikes actually given (approved / processed), for context.
  const given = increments.filter((i) => ['approved', 'processed'].includes(i.status) && !i.this_review && i.pct != null);
  return {
    employee: emp ? { ...emp, joining_date: iso(emp.joining_date) } : null,
    current_annual_ctc: money(cur?.annual_ctc),
    current_basis: cur?.basis || null,
    current_reason: cur?.reason || null,
    revisions,
    increments,
    average_past_hike_pct: given.length ? Math.round((given.reduce((a, i) => a + i.pct, 0) / given.length) * 100) / 100 : null,
    manager_suggested_pct: Number(review.salary_revision_percentage) > 0 ? Number(review.salary_revision_percentage) : null,
    band,
    rating: Number.isFinite(rating) ? rating : null,
  };
}
