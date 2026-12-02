/**
 * Increment dashboard (owner, 2026-11-26: "how much we were spending, how much
 * increment happened next year, and after the increment how much it became —
 * for all the years … how much it increased and by what percentage").
 *
 * Financial years run 1 Apr – 31 Mar. For each year:
 *   cost_at_start   annual CTC of everyone employed on 1 Apr (salary in force)
 *   increments      salary revisions effective in the year that RAISED an
 *                   existing salary: count, before, after, amount, %
 *   cost_at_end     annual CTC of everyone employed on 31 Mar (or today for
 *                   the running year) — includes joiners and leavers
 *   planned         hikes approved at Final Approval that are not in payroll
 *                   yet (no approved salary revision), by their effective year
 * Plus per-department and per-employee figures, and each employee's CTC at
 * the end of every year.
 *
 * Annual CTC is the stored figure, or worked out from the Basic by the CTC
 * engine (the same as payroll), cached per structure / Basic / date. A
 * revision the engine cannot price falls back to Basic × 12 and is flagged.
 */
import { computeCtc } from '../../payroll/salaryProposals.service.js';

const iso = (d) => (d == null ? null : d instanceof Date ? d.toLocaleDateString('en-CA') : String(d).slice(0, 10));
const money = (v) => (v == null ? null : Math.round(Number(v)));
const pct = (a, b) => (b ? Math.round((a / b) * 10000) / 100 : null);
const fyOf = (date) => { const [y, m] = date.split('-').map(Number); return m >= 4 ? y : y - 1; };
const fyLabel = (y) => `FY ${String(y).slice(2)}-${String(y + 1).slice(2)}`;
const GONE = ['exited', 'resigned', 'terminated', 'relieved', 'absconded', 'separated', 'left'];

export async function incrementDashboard(db, companyId) {
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d;

  const { rows: emps } = await db.query(
    `SELECT id, name, office_id, department, designation, joining_date::text AS joining_date,
            exit_date::text AS exit_date, status
       FROM employees WHERE company_id = $1`, [companyId]);
  const empById = new Map(emps.map((e) => [e.id, e]));

  const { rows: revs } = await db.query(
    `SELECT a.employee_id, a.structure_id, a.effective_from::text AS effective_from, a.basic_salary, a.annual_ctc, a.proposal_id
       FROM employee_salary_assignments a JOIN employees e ON e.id = a.employee_id
      WHERE e.company_id = $1
      ORDER BY a.employee_id, a.effective_from, a.created_at`, [companyId]);

  // Annual CTC per revision.
  const cache = new Map();
  let estimated = 0;
  async function annualOf(r) {
    if (r.annual_ctc != null) return { v: Number(r.annual_ctc), est: false };
    const key = `${r.structure_id}|${r.basic_salary}|${r.effective_from}`;
    if (!cache.has(key)) {
      let v = null;
      try {
        const c = await computeCtc({ company_id: companyId, structure_id: r.structure_id, employee_id: r.employee_id,
          effective_from: r.effective_from, basic_monthly: Number(r.basic_salary), client: db });
        v = c?.breakdown?.annual?.ctc ?? null;
      } catch { v = null; }
      cache.set(key, v);
    }
    const v = cache.get(key);
    return v != null ? { v: Number(v), est: false } : { v: null, est: true };
  }

  // employee → revisions [{ from, annual, est, basic }]
  const byEmp = new Map();
  for (const r of revs) {
    const a = await annualOf(r);
    if (!byEmp.has(r.employee_id)) byEmp.set(r.employee_id, []);
    byEmp.get(r.employee_id).push({ from: r.effective_from, annual: a.v, est: a.est, basic: Number(r.basic_salary || 0), proposal: r.proposal_id != null });
  }
  // A revision the engine cannot price (e.g. before the statutory rules on
  // record) is estimated from the same employee's nearest priced revision:
  // its CTC-to-Basic ratio × this Basic. Never Basic × 12 next to a priced
  // year — that would show a jump that never happened.
  for (const list of byEmp.values()) {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].annual != null) continue;
      let ref = null;
      for (let d = 1; d < list.length && !ref; d += 1) {
        ref = [list[i + d], list[i - d]].find((x) => x && !x.est && x.annual != null && x.basic > 0) || null;
      }
      list[i].annual = ref ? Math.round(list[i].basic * (ref.annual / ref.basic)) : list[i].basic * 12;
      estimated += 1;
    }
  }

  const employedOn = (e, d) => (!e.joining_date || e.joining_date <= d)
    && !(e.exit_date && e.exit_date < d)
    && !(GONE.includes(String(e.status || '').toLowerCase()) && !e.exit_date && d >= today);
  const inForce = (list, d) => { let cur = null; for (const x of list) { if (x.from <= d) cur = x; else break; } return cur; };

  const firstFy = fyOf(revs.reduce((m, r) => (r.effective_from < m ? r.effective_from : m), today));
  const currentFy = fyOf(today);

  // Planned: approved hikes not yet in payroll.
  const { rows: planned } = await db.query(
    `SELECT ir.id, ir.employee_id, ir.effective_date::text AS effective_date,
            COALESCE(ir.final_increment_pct, ir.recommended_increment_pct) AS pct,
            COALESCE(ir.current_annual_ctc, ir.current_ctc) AS before_ctc,
            COALESCE(ir.final_new_ctc, ir.new_annual_ctc, ir.recommended_new_ctc) AS after_ctc,
            ir.proposal_id, p.status AS proposal_status
       FROM increment_recommendations ir
       LEFT JOIN salary_revision_proposals p ON p.id = ir.proposal_id
      WHERE ir.company_id = $1 AND ir.status = 'approved' AND NOT ir.payroll_synced`, [companyId]);
  const lastFy = Math.max(currentFy, ...planned.filter((p) => p.effective_date).map((p) => fyOf(p.effective_date)));

  const years = [];
  const yearEmployees = {};
  for (let fy = firstFy; fy <= lastFy; fy += 1) {
    const start = `${fy}-04-01`;
    const endFull = `${fy + 1}-03-31`;
    const end = endFull < today ? endFull : today;
    const future = start > today;
    let costStart = 0; let headStart = 0; let costEnd = 0; let headEnd = 0;
    const rows = [];
    const dept = new Map();
    for (const [empId, list] of byEmp) {
      const e = empById.get(empId);
      if (!e) continue;
      if (!future && employedOn(e, start)) { const s = inForce(list, start); if (s) { costStart += s.annual; headStart += 1; } }
      if (!future && employedOn(e, end)) { const s = inForce(list, end); if (s) { costEnd += s.annual; headEnd += 1; } }
      for (let i = 1; i < list.length; i += 1) {
        const x = list[i]; const prev = list[i - 1];
        if (x.from < start || x.from > endFull || x.annual <= prev.annual) continue;
        const amount = x.annual - prev.annual;
        rows.push({
          employee_id: empId, name: e.name, office_id: e.office_id, department: e.department || '—', designation: e.designation,
          effective_from: x.from, before: money(prev.annual), after: money(x.annual), amount: money(amount),
          pct: pct(amount, prev.annual), estimated: x.est || prev.est, from_appraisal: x.proposal, status: 'in_payroll',
        });
      }
    }
    for (const p of planned) {
      if (!p.effective_date || fyOf(p.effective_date) !== fy) continue;
      const e = empById.get(p.employee_id); if (!e) continue;
      // From the salary actually in force on the hike date × the hike % — the
      // figures stored on older increment rows mix monthly and annual amounts.
      const list = byEmp.get(p.employee_id) || [];
      const base = inForce(list, p.effective_date)?.annual ?? (p.before_ctc != null ? Number(p.before_ctc) : null);
      const before = base;
      const after = base != null && p.pct != null ? base * (1 + Number(p.pct) / 100) : (p.after_ctc != null ? Number(p.after_ctc) : null);
      rows.push({
        employee_id: p.employee_id, name: e.name, office_id: e.office_id, department: e.department || '—', designation: e.designation,
        effective_from: p.effective_date, before: money(before), after: money(after),
        amount: before != null && after != null ? money(after - before) : null, pct: p.pct == null ? null : Number(p.pct),
        estimated: false, from_appraisal: true, status: p.proposal_id ? (p.proposal_status === 'draft' ? 'with_finance' : 'proposal') : 'approved',
      });
    }
    const done = rows.filter((r) => r.status === 'in_payroll');
    const plan = rows.filter((r) => r.status !== 'in_payroll');
    const sum = (list, k) => list.reduce((a, r) => a + (r[k] || 0), 0);
    for (const r of rows) {
      const d = dept.get(r.department) || { department: r.department, count: 0, before: 0, amount: 0, planned_amount: 0 };
      if (r.status === 'in_payroll') { d.count += 1; d.before += r.before || 0; d.amount += r.amount || 0; } else d.planned_amount += r.amount || 0;
      dept.set(r.department, d);
    }
    years.push({
      fy, label: fyLabel(fy), start, end, running: !future && endFull > today, future,
      headcount_start: future ? null : headStart, cost_at_start: future ? null : money(costStart),
      headcount_end: future ? null : headEnd, cost_at_end: future ? null : money(costEnd),
      increments: done.length,
      increment_before: money(sum(done, 'before')),
      increment_amount: money(sum(done, 'amount')),
      increment_after: money(sum(done, 'after')),
      // On the salaries that were raised, and on the whole salary bill at 1 Apr.
      increment_pct: pct(sum(done, 'amount'), sum(done, 'before')),
      payroll_impact_pct: future ? null : pct(sum(done, 'amount'), costStart),
      avg_hike_pct: done.length ? Math.round((done.reduce((a, r) => a + (r.pct || 0), 0) / done.length) * 100) / 100 : null,
      planned_count: plan.length,
      planned_amount: money(sum(plan, 'amount')),
      departments: [...dept.values()].map((d) => ({ ...d, before: money(d.before), amount: money(d.amount), planned_amount: money(d.planned_amount), pct: pct(d.amount, d.before) }))
        .sort((a, b) => (b.amount + b.planned_amount) - (a.amount + a.planned_amount)),
    });
    yearEmployees[fy] = rows.sort((a, b) => (b.amount || 0) - (a.amount || 0));
  }

  // Each employee's CTC at the end of every year (31 Mar, or today).
  const employees = [];
  for (const [empId, list] of byEmp) {
    const e = empById.get(empId); if (!e) continue;
    const byYear = {};
    for (const y of years) {
      if (y.future) continue;
      const s = employedOn(e, y.end) ? inForce(list, y.end) : null;
      byYear[y.fy] = s ? money(s.annual) : null;
    }
    const first = list[0]; const last = list[list.length - 1];
    employees.push({
      employee_id: empId, name: e.name, office_id: e.office_id, department: e.department || '—', designation: e.designation,
      joining_date: iso(e.joining_date), by_year: byYear,
      first_ctc: money(first.annual), current_ctc: money(inForce(list, today)?.annual ?? null),
      total_growth_pct: pct((inForce(list, today)?.annual ?? last.annual) - first.annual, first.annual),
      revisions: list.length,
    });
  }
  employees.sort((a, b) => a.name.localeCompare(b.name));

  const cur = years.find((y) => y.fy === currentFy) || years[years.length - 1] || null;
  return {
    today, current_fy: currentFy, years, year_employees: yearEmployees, employees,
    estimated_revisions: estimated,
    summary: cur ? {
      current_cost: cur.cost_at_end, headcount: cur.headcount_end,
      this_year_increment: cur.increment_amount, this_year_pct: cur.increment_pct,
      planned_amount: years.reduce((a, y) => a + (y.planned_amount || 0), 0),
      planned_count: years.reduce((a, y) => a + y.planned_count, 0),
      total_increment_all_years: years.reduce((a, y) => a + (y.increment_amount || 0), 0),
    } : null,
  };
}
