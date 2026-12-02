// Budget Management junk cleanup + one proper sample — 1 Dec 26 audit.
//
// Junk (seed rows, never real):
//   budget_line_items 21  "Reviewed and found acceptable…", account BLI-02992 (no such
//                         account), ₹5,00,000 on a ₹10,000 budget
//   budget_actuals    21  dated 10 Aug 26 but stored as month 1, tagged Production
//                         against an HR budget
//   budget_alerts     21  points at line item 1, which does not exist
// Kept: budget 1 "Test (Sample)" (draft, HR) — the page's proposal sample.
// Added: one approved sample with line items on real expense accounts, so the
//   Budget vs Actual and Forecast tabs have something to show.
//
// Every deleted row is written to audit_logs before deletion.
//   node scripts/budget_cleanup_and_sample_2026-12-01.mjs          # dry run
//   node scripts/budget_cleanup_and_sample_2026-12-01.mjs --apply  # do it
import pool from '../src/config/db.js';

const APPLY = process.argv.includes('--apply');
const COMPANY = 1;
const FY = '2026-2027';
const SAMPLE_NAME = 'Production FY 2026-27 (Sample)';

const c =await pool.connect();
try {
  await c.query('BEGIN');
  const junk = {
    budget_line_items: (await c.query(`SELECT * FROM budget_line_items WHERE id = 21 AND account_code = 'BLI-02992'`)).rows,
    budget_actuals:    (await c.query(`SELECT * FROM budget_actuals WHERE id = 21 AND budget_id = 1`)).rows,
    budget_alerts:     (await c.query(`SELECT * FROM budget_alerts WHERE id = 21 AND budget_id = 1`)).rows,
  };
  for (const [t, rows] of Object.entries(junk)) console.log(`${t}: ${rows.length} junk row(s)`, rows.map(r => r.id));

  // Children first (actuals → line item FK).
  for (const t of ['budget_alerts', 'budget_actuals', 'budget_line_items']) {
    const rows = junk[t];
    if (!rows.length) continue;
    const { rows: [a] } = await c.query(
      `INSERT INTO audit_logs (user_id, module_name, action_type, reference_type, old_data_json, company_id, created_at)
       VALUES (NULL, 'finance', 'DELETE', $1, $2, $3, NOW()) RETURNING id`,
      [`seed_cleanup:${t}`, JSON.stringify(rows), COMPANY]);
    await c.query(`DELETE FROM ${t} WHERE id = ANY($1::int[])`, [rows.map(r => r.id)]);
    console.log(`  deleted ${t} (audit ${a.id})`);
  }

  // Sample: approved, Production, two lines on real expense accounts.
  const { rows: [exists] } = await c.query(
    `SELECT id FROM budgets WHERE company_id = $1 AND financial_year = $2 AND LOWER(department) = 'production' AND deleted_at IS NULL`, [COMPANY, FY]);
  if (exists) {
    console.log(`sample: Production already has budget ${exists.id} for ${FY} — not adding`);
  } else {
    const acc = async (code) => (await c.query(
      `SELECT id::text AS id, code, name, sub_type FROM chart_of_accounts WHERE code = $1 AND LOWER(account_type) = 'expense'
          AND (company_id IS NULL OR company_id = $2) ORDER BY company_id NULLS LAST LIMIT 1`, [code, COMPANY])).rows[0];
    const lines = [
      [await acc('5024'), 'Machine maintenance (Sample)', [50000, 50000, 50000, 50000]],
      [await acc('5021'), 'Shop-floor power (Sample)', [30000, 30000, 35000, 35000]],
    ].filter(l => l[0]);
    const total = lines.reduce((s, l) => s + l[2].reduce((a, v) => a + v, 0), 0);
    const { rows: [b] } = await c.query(`
      INSERT INTO budgets (name, financial_year, department, budget_type, total_amount, notes, status, alert_pct,
                           created_by, submitted_by, submitted_at, approved_by, approved_at, company_id)
      VALUES ($1,$2,'Production','annual',$3,$4,'approved',90, 903, 903, NOW(), 848, NOW(), $5) RETURNING id`,
      [SAMPLE_NAME, FY, total, 'Sample budget — shows how an approved budget with line items is tracked against the ledger.', COMPANY]);
    for (const [a, desc, q] of lines) {
      await c.query(`
        INSERT INTO budget_line_items (budget_id, category, sub_category, account_code, account_id, description,
                                       q1_amount, q2_amount, q3_amount, q4_amount, company_id, updated_at)
        VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,$8,$9,$10,$11,NOW())`, [b.id, a.name, a.sub_type, a.code, a.id, desc, ...q, COMPANY]);
    }
    console.log(`sample: added budget ${b.id} "${SAMPLE_NAME}" ₹${total} with ${lines.length} line(s)`);
  }

  if (APPLY) { await c.query('COMMIT'); console.log('APPLIED'); }
  else { await c.query('ROLLBACK'); console.log('DRY RUN — nothing changed. Re-run with --apply.'); }
} catch (e) {
  await c.query('ROLLBACK').catch(() => {});
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  c.release();
  await pool.end();
}
