/**
 * offerCalculator.service.js — the salary calculator HR uses when negotiating
 * with a candidate (owner, 9 Dec 26; replaces the "New Package" / "50% of Gross
 * as Basic" Excel sheets).
 *
 * HR enters ONE figure — the monthly Basic, the monthly Gross, or the take-home
 * the candidate expects — and everything else follows:
 *   split     Basic = basic_pct_of_gross of Gross, never below the minimum wage
 *             of the chosen skill category; HRA = hra_pct_of_basic of Basic (never
 *             more than what is left); the rest = the balance allowance.
 *   statutory employee/employer PF, ESI, PT, LWF and gratuity come from the
 *             payroll engine itself (ctcService.contractBreakdown, with the
 *             statutory rules and payroll settings in force), so an offer and the
 *             first payslip cannot disagree.
 *   benefits  earned leave and bonus as set here (the sheet's "Annual Benefits").
 *   hike      against the candidate's last fixed / variable / take-home.
 *   sales     for a salesperson: variable pay and suggested target from the
 *             commission rules (Sales → Settings → Commission rules).
 *
 * The percentages are company settings (company_settings module 'salary_offer'),
 * changed by an admin / HR head on the calculator's Settings tab — never typed
 * per offer. The same settings price every new salary in payroll (see "ONE split"
 * below): the calculator shows exactly what payroll will store and pay.
 */
import pool from '../shared/db.js';
import { loadRuleRows, resolveRules } from './statutoryRules.js';
import { contractBreakdown, resolvePolicy } from './ctcService.js';
import { normalizePayrollSettings } from './payrollSettings.js';
import { computePT } from './payrollEngine.js';
import { incentiveRule, variablePayAmount, businessToday } from '../sales/services/salesIncentive.service.js';

export class OfferCalcError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** The owner's sheet (12-Jun-26 / 11-Nov-26). */
export const DEFAULT_OFFER_SETTINGS = Object.freeze({
  basic_pct_of_gross: 50,
  hra_pct_of_basic: 50,
  balance_label: 'Retaining Allowance',
  // Tamil Nadu minimum wages 2026-27 (the sheet), the floor for Basic + DA.
  min_wages: [
    { label: 'Unskilled', amount: 16137 },
    { label: 'Semi Skilled', amount: 17296 },
    { label: 'Skilled', amount: 18570 },
    { label: 'Highly Skilled', amount: 19773 },
  ],
  el_days_per_month: 1.3,
  el_base: 'gross',          // gross | basic — one day's pay = base ÷ el_divisor
  el_divisor: 30,
  bonus_pct: 8.33,
  bonus_base: 'basic',       // basic | gross
  include_el: true,
  include_bonus: true,
});

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r0 = (n) => Math.round(num(n));
const isPct = (v) => Number.isFinite(v) && v >= 0 && v <= 100;

/** Check and complete settings; returns { settings, errors }. */
export function normalizeOfferSettings(body = {}, old = {}) {
  const s = { ...DEFAULT_OFFER_SETTINGS, ...(old || {}), ...(body || {}) };
  const e = [];
  for (const k of ['basic_pct_of_gross', 'hra_pct_of_basic', 'bonus_pct']) {
    s[k] = Number(s[k]); if (!isPct(s[k])) e.push(`${k} must be a percentage from 0 to 100`);
  }
  if (!(s.basic_pct_of_gross > 0)) e.push('Basic must be more than 0% of gross');
  s.el_days_per_month = Number(s.el_days_per_month);
  if (!(Number.isFinite(s.el_days_per_month) && s.el_days_per_month >= 0 && s.el_days_per_month <= 5)) e.push('Earned leave must be 0 to 5 days a month');
  s.el_divisor = Number(s.el_divisor);
  if (![26, 30, 31].includes(s.el_divisor)) e.push('One day’s pay must be the monthly figure ÷ 26, 30 or 31');
  if (!['gross', 'basic'].includes(s.el_base)) e.push('Earned leave base must be gross or basic');
  if (!['gross', 'basic'].includes(s.bonus_base)) e.push('Bonus base must be gross or basic');
  s.include_el = s.include_el !== false; s.include_bonus = s.include_bonus !== false;
  s.balance_label = String(s.balance_label || '').trim().slice(0, 60) || DEFAULT_OFFER_SETTINGS.balance_label;
  if (!Array.isArray(s.min_wages)) e.push('Minimum wages must be a list');
  else {
    s.min_wages = s.min_wages.map((w) => ({ label: String(w?.label || '').trim().slice(0, 40), amount: Number(w?.amount) }));
    s.min_wages.forEach((w, i) => {
      if (!w.label) e.push(`Minimum wage ${i + 1}: enter a name`);
      if (!(Number.isFinite(w.amount) && w.amount >= 0 && w.amount <= 500000)) e.push(`Minimum wage ${i + 1}: enter a monthly amount`);
    });
  }
  return { settings: s, errors: e };
}

export async function loadOfferSettings(companyId, client = pool) {
  const { rows } = await client.query(
    `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'salary_offer' LIMIT 1`, [companyId]);
  return normalizeOfferSettings({}, rows[0]?.settings || {}).settings;
}

export async function saveOfferSettings(companyId, body, client = pool) {
  const old = await loadOfferSettings(companyId, client);
  const { settings, errors } = normalizeOfferSettings(body, old);
  if (errors.length) throw new OfferCalcError(400, errors.join('; '));
  await client.query(
    `INSERT INTO company_settings (company_id, module, settings) VALUES ($1, 'salary_offer', $2::jsonb)
     ON CONFLICT (company_id, module) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
    [companyId, JSON.stringify(settings)]);
  await syncSplitStructure(companyId, settings, client);
  return settings;
}

/* ─── ONE split for offers AND payroll (owner, 10 Dec 26: "payroll and the CTC
 * both are same — entered once") ────────────────────────────────────────────
 * The company's salary split lives here (Salary Calculator → Settings). Saving
 * it keeps a company salary structure "Salary Calculator split" in step and
 * makes it the company's default, so every new salary (accepted offer, new hire,
 * manual entry, increment) is priced by the functions below — the calculator a
 * candidate is shown and the salary payroll stores are the same calculation.
 * The structure is marked (component field `source: 'salary_calculator'`);
 * Payroll → Salary Structure refuses to edit its lines, so the two cannot drift.
 * Employees already on another structure keep it (every revision names its
 * structure), so nobody's current pay changes. */
export const SPLIT_SOURCE = 'salary_calculator';
export const SPLIT_STRUCTURE_NAME = 'Salary Calculator split';

export const isSplitStructure = (components) =>
  Array.isArray(components) && components.some((c) => c?.source === SPLIT_SOURCE);

export function splitStructureComponents(s) {
  return [
    // "percentage_of_ctc" in a structure is a share of the MONTHLY GROSS (payroll engine).
    { name: 'Basic', type: 'earning', calculation_type: 'percentage_of_ctc', value: s.basic_pct_of_gross, is_taxable: true, is_pf_applicable: true, source: SPLIT_SOURCE },
    { name: 'HRA', type: 'earning', calculation_type: 'percentage_of_basic', value: s.hra_pct_of_basic, is_taxable: false, is_pf_applicable: false, source: SPLIT_SOURCE },
    { name: s.balance_label, type: 'earning', calculation_type: 'balancing', value: 0, is_taxable: true, is_pf_applicable: false, source: SPLIT_SOURCE },
  ];
}

/** Create or update the company's split structure and make it the company default. */
export async function syncSplitStructure(companyId, s, client = pool) {
  const components = JSON.stringify(splitStructureComponents(s));
  const { rows: [cur] } = await client.query(
    `SELECT id FROM salary_structures WHERE company_id = $1 AND components @> $2::jsonb ORDER BY id LIMIT 1`,
    [companyId, JSON.stringify([{ source: SPLIT_SOURCE }])]);
  let id;
  if (cur) {
    await client.query(`UPDATE salary_structures SET components = $2::jsonb, is_default = true, updated_at = NOW() WHERE id = $1`, [cur.id, components]);
    id = cur.id;
  } else {
    ({ rows: [{ id }] } = await client.query(
      `INSERT INTO salary_structures (name, description, is_default, components, company_id)
       VALUES ($1, $2, true, $3::jsonb, $4) RETURNING id`,
      [SPLIT_STRUCTURE_NAME, 'Set in Recruitment → Offer & Onboarding → Salary Calculator → Settings. New salaries use it; change it there, not here.', components, companyId]));
  }
  await client.query(`UPDATE salary_structures SET is_default = false WHERE company_id = $1 AND id <> $2 AND is_default`, [companyId, id]);
  return id;
}

/** Everything the split calculation needs for one company, employee and date. */
export async function splitContext(companyId, { asOf, emp = null, client = pool, s = null, settings = null, ruleRows = null } = {}) {
  const st = s || await loadOfferSettings(companyId, client);
  let ps = settings;
  if (!ps) {
    const { rows } = await client.query(`SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'payroll' LIMIT 1`, [companyId]);
    ps = normalizePayrollSettings(rows[0]?.settings || {}).settings;
  }
  const rr = ruleRows || await loadRuleRows(client, companyId);
  const { values: rules } = resolveRules(asOf, rr);
  let e = emp;
  if (!e) {
    const { rows: [co] } = await client.query(`SELECT state FROM companies WHERE id = $1`, [companyId]);
    e = { id: null, state: co?.state || null, work_state: co?.state || null };
  }
  return { s: st, minWage: 0, settings: ps, rules, policy: resolvePolicy(asOf, rr).value, asOf, emp: e };
}

export const minWageFor = (s, skill) => (skill ? s.min_wages.find((w) => w.label === skill) || null : null);

/** Basic / HRA / balance for a monthly gross under the settings. */
export function splitGross(gross, s, minWage = 0) {
  const g = r0(gross);
  const basic = Math.min(g, Math.max(r0((g * s.basic_pct_of_gross) / 100), r0(minWage)));
  const hra = Math.min(g - basic, r0((basic * s.hra_pct_of_basic) / 100));
  return { gross: g, basic, hra, balance: g - basic - hra };
}

const annualPT = (gross, ctx) => (ctx.settings.pt_enabled === false ? 0
  : Math.min([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].reduce((t, mo) => t + computePT(gross, ctx.emp.state || ctx.emp.work_state, ctx.rules['pt.slabs'], mo), 0), 2500));

/**
 * The contract for one monthly gross — the SAME object payroll stores on a
 * salary revision (ctcService shape: monthly.components are what payroll pays)
 * plus the benefits the company counts in CTC (earned leave, bonus).
 */
export function splitBreakdown(gross, ctx) {
  const { s, minWage } = ctx;
  const sp = splitGross(gross, s, minWage);
  const components = [
    { name: 'Basic', type: 'earning', calculation_type: 'fixed', value: sp.basic, is_pf_applicable: true },
    { name: 'HRA', type: 'earning', calculation_type: 'fixed', value: sp.hra, is_pf_applicable: false },
    { name: s.balance_label, type: 'earning', calculation_type: 'fixed', value: sp.balance, is_pf_applicable: false },
  ];
  // The HRA toggle in payroll settings must not drop HRA from the company's own split.
  const c = contractBreakdown({ basicMonthly: sp.basic, structureComponents: components, emp: ctx.emp,
    settings: { ...ctx.settings, enable_hra: true }, rules: ctx.rules, policy: ctx.policy, asOf: ctx.asOf });
  // A zero line is not a pay line.
  c.monthly.components = c.monthly.components.filter((l) => l.name === 'Basic' || num(l.amount) > 0);
  const elBase = s.el_base === 'basic' ? sp.basic : sp.gross;
  const el = s.include_el ? r0((elBase / s.el_divisor) * s.el_days_per_month) : 0;
  const bonus = s.include_bonus ? r0(((s.bonus_base === 'basic' ? sp.basic : sp.gross) * s.bonus_pct) / 100) : 0;
  c.annual.earned_leave = el * 12;
  c.annual.bonus = bonus * 12;
  c.annual.ctc += c.annual.earned_leave + c.annual.bonus;
  c.monthly_ctc_equivalent = Math.round(c.annual.ctc / 12);
  c.monthly.benefits = { earned_leave: el, bonus };
  c.monthly.pt_average = r0(annualPT(sp.gross, ctx) / 12);
  c.split = { basic: sp.basic, hra: sp.hra, balance: sp.balance, balance_label: s.balance_label, min_wage: r0(minWage) || null };
  return c;
}

/** Lowest gross whose take-home (PT averaged over the year) reaches the target. */
function grossForTakeHome(target, ctx) {
  const th = (g) => { const c = splitBreakdown(g, ctx); return c.monthly.gross - c.monthly.employee.pf - c.monthly.employee.esi - c.monthly.pt_average; };
  let lo = Math.max(1, r0(target)), hi = Math.max(lo + 1, r0(target * 2));
  while (th(hi) < target && hi < 10000000) hi *= 2;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (th(mid) >= target) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** Largest gross whose annual CTC does not pass the target (CTC drops at the ESI edge, so both sides are searched). */
function grossForAnnualCtc(target, ctx) {
  const at = (g) => splitBreakdown(g, ctx);
  const hi = Math.max(1, Math.ceil(target / 12));
  let lastCovered = 0;
  if (at(1).esi_covered) {
    let a = 1, b = hi;
    while (a <= b) { const mid = Math.floor((a + b) / 2); if (at(mid).esi_covered) { lastCovered = mid; a = mid + 1; } else b = mid - 1; }
  }
  const maxWithin = (a, b) => {
    let best = 0;
    while (a <= b) { const mid = Math.floor((a + b) / 2); if (at(mid).annual.ctc <= target) { best = mid; a = mid + 1; } else b = mid - 1; }
    return best;
  };
  const g = Math.max(maxWithin(lastCovered + 1, hi), lastCovered ? maxWithin(1, lastCovered) : 0);
  if (!g) throw new OfferCalcError(422, 'Annual CTC is too small for the salary split');
  return g;
}

/** Monthly gross for an entry: from = basic | gross | take_home (monthly ₹) | annual_ctc (₹ a year). */
export function grossForEntry(from, amount, ctx) {
  if (from === 'gross') return r0(amount);
  if (from === 'basic') return Math.max(r0(amount), r0((amount * 100) / ctx.s.basic_pct_of_gross));
  if (from === 'annual_ctc') return grossForAnnualCtc(num(amount), ctx);
  return grossForTakeHome(num(amount), ctx);
}

const pctChange = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : null);

/**
 * input: { from: 'basic'|'gross'|'take_home', amount (monthly ₹), skill (min-wage label or ''),
 *          is_sales, current_fixed_annual, current_variable_annual, current_take_home_monthly }
 */
export async function computeOffer(companyId, input = {}, client = pool) {
  if (companyId == null) throw new OfferCalcError(400, 'Company context required');
  const from = ['basic', 'gross', 'take_home'].includes(input.from) ? input.from : 'gross';
  const amount = num(input.amount);
  if (!(amount > 0)) throw new OfferCalcError(400, 'Enter the monthly amount');
  if (amount > 2000000) throw new OfferCalcError(422, `₹${amount.toLocaleString('en-IN')} a month looks like a yearly figure. Enter the MONTHLY amount.`);

  const asOf = businessToday();
  const ctx = await splitContext(companyId, { asOf, client });
  const s = ctx.s;
  const wage = minWageFor(s, input.skill);
  ctx.minWage = wage?.amount || 0;

  const c = splitBreakdown(grossForEntry(from, amount, ctx), ctx);
  const m = c.monthly;
  const mo = {
    basic: c.split.basic, hra: c.split.hra, balance: c.split.balance, gross: m.gross,
    employer_pf: r0(c.annual.employer_pf / 12), employer_esi: r0(c.annual.employer_esi / 12), employer_lwf: r0(c.annual.employer_lwf / 12),
    gratuity: r0(c.annual.gratuity / 12), el: m.benefits.earned_leave, bonus: m.benefits.bonus,
    // PT averaged over the year: Tamil Nadu takes it twice a year (August, January).
    employee_pf: r0(m.employee.pf), employee_esi: r0(m.employee.esi), pt: m.pt_average,
    pf_wage: r0(m.code_wages),
  };
  mo.take_home = mo.gross - mo.employee_pf - mo.employee_esi - mo.pt;
  mo.ctc = c.monthly_ctc_equivalent;
  // Per year: the contract's own annual figures (what payroll stores), not month × 12.
  const annual = Object.fromEntries(Object.entries(mo).map(([k, v]) => [k, v * 12]));
  Object.assign(annual, { gross: c.annual.gross, employer_pf: c.annual.employer_pf, employer_esi: c.annual.employer_esi,
    employer_lwf: c.annual.employer_lwf, gratuity: c.annual.gratuity, el: c.annual.earned_leave, bonus: c.annual.bonus, ctc: c.annual.ctc });
  annual.pt = r0(annualPT(mo.gross, ctx));
  annual.take_home = annual.gross - annual.employee_pf - annual.employee_esi - annual.pt;

  const notes = [];
  if (from === 'basic' && mo.basic !== r0(amount)) notes.push(`Basic is ₹${mo.basic.toLocaleString('en-IN')}, not the ₹${r0(amount).toLocaleString('en-IN')} entered, because of the minimum wage.`);
  if (wage && mo.basic <= wage.amount) notes.push(`Basic is held at the ${wage.label} minimum wage ₹${wage.amount.toLocaleString('en-IN')}.`);
  if (c.esi_covered) notes.push('ESI applies at this salary (employee 0.75%, employer 3.25%).');
  const minPay = num(ctx.rules['wages.minimum_monthly']);
  if (minPay > 0 && mo.gross < minPay) notes.push(`Gross is below the company's lowest full-month pay ₹${minPay.toLocaleString('en-IN')}.`);

  // Sales: variable pay and target from the commission rules.
  let sales = null;
  if (input.is_sales) {
    const rule = await incentiveRule(companyId, asOf);
    if (rule.method === 'variable_pay' && (rule.variable_bands || []).length) {
      const basis = rule.salary_basis || 'ctc';
      // Same "fixed" the commission rules use (salesIncentive annualSalary): CTC there = gross + employer PF/ESI/LWF.
      const fixedFor = { basic: mo.basic * 12, gross: c.annual.gross, ctc: c.annual.gross + c.annual.employer_pf + c.annual.employer_esi + c.annual.employer_lwf };
      const fixed = fixedFor[basis] ?? fixedFor.ctc;
      const v = variablePayAmount(rule, { pct: 100, fixed });
      const pays = [rule.min_pct - 1, rule.min_pct, 80, 100, 150, 200].filter((p, i, a) => p >= 0 && a.indexOf(p) === i).sort((a, b) => a - b)
        .map((p) => ({ pct: p, amount: variablePayAmount(rule, { pct: p, fixed }).amount, sales: v.variable.suggested_target != null ? r0((v.variable.suggested_target * p) / 100) : null }));
      sales = { rule_set: true, basis, fixed_for_variable: r0(fixed), variable_pct: v.variable.variable_pct, variable_annual: v.variable.variable,
        variable_monthly: r0(v.variable.variable / 12), suggested_target: v.variable.suggested_target, min_pct: rule.min_pct, cap_pct: rule.cap_pct ?? null, pays };
    } else sales = { rule_set: false };
  }

  const variableAnnual = sales?.rule_set ? sales.variable_annual : 0;
  const curFixed = num(input.current_fixed_annual), curVar = num(input.current_variable_annual), curTh = num(input.current_take_home_monthly);
  const hike = {
    current_fixed_annual: r0(curFixed), current_variable_annual: r0(curVar), current_total_annual: r0(curFixed + curVar),
    current_take_home_monthly: r0(curTh),
    new_fixed_annual: annual.ctc, new_variable_annual: variableAnnual, new_total_annual: annual.ctc + variableAnnual,
    fixed_pct: pctChange(annual.ctc, curFixed),
    total_pct: pctChange(annual.ctc + variableAnnual, curFixed + curVar),
    take_home_pct: pctChange(mo.take_home, curTh),
  };

  return { from, entered: r0(amount), skill: wage?.label || null, min_wage: wage?.amount ?? null, settings: s,
    monthly: mo, annual, esi_covered: !!c.esi_covered, sales, hike, notes, as_of: asOf,
    payroll_components: c.monthly.components };
}
