/**
 * finance-sample-data-2026-12-03.mjs — sample books so every Finance page has
 * something to show (owner, 3 Dec 26: "sample data is a must; I will delete it
 * all before going live").
 *
 * Adds, for company 1, all marked "(Sample)" and safe to run twice:
 *   1. Monthly income and spending by department, posted to the ledger through
 *      the normal posting code (journalRepo.postEntry: balanced, tagged with the
 *      department's cost centre):
 *        - last year  FY 2025-26, April–March, at about 88 % of this year's level
 *        - this year  FY 2026-27, April up to last month
 *      Sales (Sales / Service revenue), salaries + PF per department, materials,
 *      power, repairs, rent, phone, office, insurance, travel (some of it on the
 *      two sample projects), marketing, bank charges. Each line is paid from /
 *      received into 1001 Cash & Bank.
 *      FY 2025-26 is a closed, locked year: inside ONE transaction its period is
 *      opened and the lock date lifted, the sample entries are posted, and both
 *      are put back exactly as they were.
 *   2. A few expense claims (travel) for this year, for "travel against orders".
 *   3. Approved FY 2026-27 budgets for departments that have none, with
 *      quarterly amounts (about last year's spend + 5 %).
 *
 *   node scripts/finance-sample-data-2026-12-03.mjs            # dry run (rolls back)
 *   node scripts/finance-sample-data-2026-12-03.mjs --apply
 */
import pool from '../src/config/db.js';
import journalRepo from '../src/modules/finance/repositories/journal.repository.js';
import { departmentCostCentre } from '../src/modules/finance/services/costCentres.service.js';
import { getBudgetPool, setBudgetPool } from '../src/modules/finance/services/budgetPool.service.js';

const APPLY = process.argv.includes('--apply');
const CID = 1;
const pad = (n) => String(n).padStart(2, '0');

// Per month, this year's level (₹). [account code, amount, department, project?]
const PLAN = [
  ['4001', 2200000, 'Sales', null, 'revenue'], ['4002', 500000, 'Service', null, 'revenue'],
  ['5010', 240000, 'Production'], ['5011', 29000, 'Production'], ['5001', 900000, 'Production'],
  ['5021', 45000, 'Production'], ['5024', 20000, 'Production'],
  ['5010', 150000, 'Sales'], ['5011', 18000, 'Sales'], ['5026', 60000, 'Sales', 'PRJ-SAMPLE-01'], ['5042', 40000, 'Sales'],
  ['5010', 120000, 'Service'], ['5011', 14000, 'Service'], ['5026', 50000, 'Service', 'PRJ-SAMPLE-02'],
  ['5010', 100000, 'Engineering'], ['5011', 12000, 'Engineering'], ['5023', 10000, 'Engineering'],
  ['5010', 80000, 'Administration'], ['5011', 10000, 'Administration'], ['5020', 120000, 'Administration'],
  ['5022', 15000, 'Administration'], ['5023', 12000, 'Administration'], ['5025', 10000, 'Administration'], ['5024', 15000, 'Administration'],
  ['5010', 60000, 'Finance'], ['5011', 7000, 'Finance'], ['5030', 3000, 'Finance'],
  ['5010', 50000, 'HR'], ['5011', 6000, 'HR'],
];
// A little month-to-month movement, the same every run.
const wobble = (i, m) => 1 + (((i * 7 + m * 13) % 11) - 5) / 100;

async function accountsByCode(client) {
  const { rows } = await client.query(
    `SELECT DISTINCT ON (code) id, code FROM chart_of_accounts WHERE code = ANY($1) AND is_active = true
      ORDER BY code, (company_id IS NULL)`, [[...new Set(PLAN.map(p => p[0])), '1001']]);
  return Object.fromEntries(rows.map(r => [r.code, r.id]));
}

async function postMonth(client, acc, projects, cc, ym, level) {
  const ref = `sample:${ym}`;
  const { rows: [has] } = await client.query(
    `SELECT id FROM journal_entries WHERE reference_type = 'sample_finance' AND reference_id = $1 AND company_id = $2 AND deleted_at IS NULL`, [ref, CID]);
  if (has) return 0;
  const [y, m] = ym.split('-').map(Number);
  const date = `${ym}-${pad(new Date(y, m, 0).getDate())}`;
  const je = await journalRepo.createEntry(client, {
    entry_number: await journalRepo.getNextEntryNumber(client), entry_date: date, entry_type: 'Journal',
    reference_type: 'sample_finance', reference_id: ref, description: `Department income and spending ${ym} (Sample)`, company_id: CID,
  });
  let cash = 0;
  for (const [i, [code, amt, dept, proj, kind]] of PLAN.entries()) {
    const v = Math.round(amt * level * wobble(i, m));
    const isRev = kind === 'revenue';
    const line = await journalRepo.createLine(client, {
      journal_entry_id: je.id, account_id: acc[code], description: `${dept} — ${code} (Sample)`,
      debit: isRev ? 0 : v, credit: isRev ? v : 0, company_id: CID,
      project_id: proj ? projects[proj] ?? null : null,
    });
    await client.query('UPDATE journal_lines SET cost_center_id = $2 WHERE id = $1', [line.id, cc[dept]]);
    cash += isRev ? v : -v;
  }
  await journalRepo.createLine(client, {
    journal_entry_id: je.id, account_id: acc['1001'], description: 'Paid / received (Sample)',
    debit: cash > 0 ? cash : 0, credit: cash < 0 ? -cash : 0, company_id: CID,
  });
  await journalRepo.postEntry(client, je.id);
  return 1;
}

const client = await pool.connect();
try {
  await client.query('BEGIN');
  const acc = await accountsByCode(client);
  const { rows: pr } = await client.query(`SELECT id, project_code FROM projects WHERE company_id = $1 AND project_code IN ('PRJ-SAMPLE-01', 'PRJ-SAMPLE-02')`, [CID]);
  const projects = Object.fromEntries(pr.map(r => [r.project_code, r.id]));
  const cc = {};
  for (const d of new Set(PLAN.map(p => p[2]))) cc[d] = await departmentCostCentre(client, CID, d);

  // ── last year: open the closed, locked year inside this transaction only ──
  const { rows: [period] } = await client.query(
    `SELECT id, status, closed_at, closed_by FROM accounting_periods WHERE company_id = $1 AND start_date = '2025-04-01' AND end_date = '2026-03-31'`, [CID]);
  const { rows: [fin] } = await client.query(`SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'finance'`, [CID]);
  const lock = fin?.settings?.lock_date ?? null;
  if (period) await client.query(`UPDATE accounting_periods SET status = 'open' WHERE id = $1`, [period.id]);
  if (lock) await client.query(`UPDATE company_settings SET settings = settings - 'lock_date' WHERE company_id = $1 AND module = 'finance'`, [CID]);
  let n = 0;
  for (let i = 0; i < 12; i++) { const y = i < 9 ? 2025 : 2026; const m = ((3 + i) % 12) + 1; n += await postMonth(client, acc, projects, cc, `${y}-${pad(m)}`, 0.88); }
  if (period) await client.query(`UPDATE accounting_periods SET status = $2, closed_at = $3, closed_by = $4 WHERE id = $1`, [period.id, period.status, period.closed_at, period.closed_by]);
  if (lock) await client.query(`UPDATE company_settings SET settings = jsonb_set(settings, '{lock_date}', to_jsonb($2::text)) WHERE company_id = $1 AND module = 'finance'`, [CID, lock]);
  console.log(`FY 2025-26: ${n} month(s) posted; period and lock date restored (${period?.status}, ${lock})`);

  // ── this year up to last month ──
  const now = new Date(); let m2 = 0;
  for (let d = new Date(2026, 3, 1); d < new Date(now.getFullYear(), now.getMonth(), 1); d.setMonth(d.getMonth() + 1)) {
    m2 += await postMonth(client, acc, projects, cc, `${d.getFullYear()}-${pad(d.getMonth() + 1)}`, 1);
  }
  console.log(`FY 2026-27: ${m2} month(s) posted`);

  // ── travel claims this year ──
  const { rows: emps } = await client.query(
    `SELECT id, TRIM(CONCAT(first_name, ' ', COALESCE(last_name, ''))) AS name, department, company_email FROM employees
      WHERE company_id = $1 AND deleted_at IS NULL AND office_id IN ('EMP043', 'EMP002', 'EMP041')`, [CID]);
  let c = 0;
  for (const [i, e] of emps.entries()) {
    for (let k = 0; k < 3; k++) {
      const num = `EC-SMPL-${e.id}-${k + 1}`;
      const { rows: [x] } = await client.query(`SELECT id FROM expense_claims WHERE claim_number = $1`, [num]);
      if (x) continue;
      const amt = 4500 + i * 2500 + k * 1200;
      await client.query(
        `INSERT INTO expense_claims (claim_number, employee_id, employee_name, employee_email, department, claim_date, expense_date, category, expense_type,
                                     amount, total_amount, status, description, company_id, project_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6,'Travel','Travel',$7,$7,'Mgmt Approved',$8,$9,$10,NOW())`,
        [num, e.id, e.name, e.company_email, e.department, `2026-${pad(6 + k * 2)}-1${i}`, amt,
         `Customer visit (Sample)`, CID, e.department === 'Service' ? projects['PRJ-SAMPLE-02'] ?? null : null]);
      c += 1;
    }
  }
  console.log(`Expense claims: ${c} added`);

  // ── approved FY 2026-27 budgets with quarters ──
  let b = 0;
  for (const dept of ['Sales', 'Service', 'Engineering', 'Administration', 'Finance', 'HR']) {
    const { rows: [has] } = await client.query(
      `SELECT id FROM budgets WHERE company_id = $1 AND financial_year = '2026-2027' AND LOWER(department) = LOWER($2) AND deleted_at IS NULL`, [CID, dept]);
    if (has) continue;
    const monthly = PLAN.filter(p => p[2] === dept && p[4] !== 'revenue').reduce((t, p) => t + p[1], 0);
    const annual = Math.round(monthly * 12 * 0.88 * 1.05 / 1000) * 1000;   // last year's level + 5 %
    const q = Math.round(annual / 4);
    const { rows: [nb] } = await client.query(
      `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id, approved_at, notes, alert_pct)
       VALUES ($1, '2026-2027', $2, 'annual', $3, 'approved', $4, NOW(), 'Sample — last year''s spend plus 5 %', 90) RETURNING id`,
      [`${dept} FY 2026-27 (Sample)`, dept, q * 4, CID]);
    void nb;   // quarters: a quarter of the total each (no line items)
    b += 1;
  }
  console.log(`Budgets: ${b} added`);
  // Earlier runs gave each sample budget one line keyed by code only (spent showed ₹0): drop it.
  await client.query(`DELETE FROM budget_line_items WHERE description = 'All department spending (Sample)' AND company_id = $1`, [CID]);

  // ── last year's (FY 2025-26) budgets, closed — for the year-end comparison ──
  // Set at about last year's spend; Administration a little under, so it shows an overspend.
  let lb = 0;
  for (const dept of ['Production', 'Sales', 'Service', 'Engineering', 'Administration', 'Finance', 'HR']) {
    const { rows: [has] } = await client.query(
      `SELECT id FROM budgets WHERE company_id = $1 AND financial_year = '2025-2026' AND LOWER(department) = LOWER($2) AND deleted_at IS NULL`, [CID, dept]);
    if (has) continue;
    const monthly = PLAN.filter(p => p[2] === dept && p[4] !== 'revenue').reduce((t, p) => t + p[1], 0);
    const factor = dept === 'Administration' ? 0.92 : 1.04;
    const total = Math.round(monthly * 12 * 0.88 * factor / 1000) * 1000;
    await client.query(
      `INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, status, company_id, approved_at, closed_at, notes, alert_pct)
       VALUES ($1, '2025-2026', $2, 'annual', $3, 'closed', $4, '2025-04-01', '2026-03-31', 'Sample — last year''s budget', 90)`,
      [`${dept} FY 2025-26 (Sample)`, dept, total, CID]);
    lb += 1;
  }
  console.log(`Last year's budgets: ${lb} added`);

  // ── The older Production sample budget covered only repairs and power
  // (₹3.30 L) while Production also carries salaries and materials. Under
  // option 1 a budget covers everything: add a running-costs line so its total
  // is a full-cost budget (≈ last year's spend + 5 %).
  const { rows: [prod] } = await client.query(
    `SELECT id, total_amount FROM budgets WHERE company_id = $1 AND financial_year = '2026-2027' AND department = 'Production'
        AND name = 'Production FY 2026-27 (Sample)' AND deleted_at IS NULL`, [CID]);
  if (prod) {
    const { rows: [has] } = await client.query(`SELECT id FROM budget_line_items WHERE budget_id = $1 AND description LIKE 'Salaries, materials%'`, [prod.id]);
    if (!has) {
      const target = Math.round(PLAN.filter(p => p[2] === 'Production').reduce((t, p) => t + p[1], 0) * 12 * 0.88 * 1.05 / 1000) * 1000;
      const add = Math.max(0, target - Number(prod.total_amount));
      const q = Math.round(add / 4);
      const { rows: [acct] } = await client.query(`SELECT id FROM chart_of_accounts WHERE code = '5001' AND is_active ORDER BY (company_id IS NULL) LIMIT 1`);
      await client.query(
        `INSERT INTO budget_line_items (budget_id, category, account_code, account_id, description, q1_amount, q2_amount, q3_amount, q4_amount, company_id, updated_at)
         VALUES ($1, 'Operating', '5001', $2, 'Salaries, materials and other running costs (Sample)', $3, $3, $3, $3, $4, NOW())`, [prod.id, acct?.id ?? null, q, CID]);
      await client.query(`UPDATE budgets SET total_amount = total_amount + $2, updated_at = NOW() WHERE id = $1`, [prod.id, q * 4]);
      console.log(`Production sample budget: + ₹${q * 4} running costs`);
    }
  }

  // ── FY 2026-27 spending plan (option 1): planned sales ₹3.2 Cr, 15 % target
  // profit, department shares of planned sales, 30 % of last year's profit as
  // the growth fund. Only when the year has no department shares yet.
  const plan = await getBudgetPool(CID, '2026-2027', client);
  if (!plan.split_set) {
    await setBudgetPool(CID, {
      financial_year: '2026-2027', planned_revenue: 32000000, target_profit_pct: 15, pct: 30,
      departments: { Production: 48, Sales: 10, Administration: 10, Service: 7, Engineering: 5, Finance: 3, HR: 2 },
    }, null, client);
    console.log('Spending plan: set (sample)');
  } else console.log('Spending plan: already set');

  await client.query(APPLY ? 'COMMIT' : 'ROLLBACK');
  console.log(APPLY ? 'Applied.' : 'Dry run — rolled back. Re-run with --apply.');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
