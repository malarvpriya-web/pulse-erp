/**
 * 20261202000014 — every income and expense line belongs to a department
 * (2 Dec 26, Finance review; owner: department required on bills, invoices and
 * journals, "keep it easy").
 *
 * Found: 0 of 226 journal lines carried a cost centre and the company had one
 * (sample) cost centre, so Budget vs Actual, the Forecast and every department
 * filter showed ₹0 spent.
 *
 *   1. bills, invoices and journal_entries get cost_center_id (the document's
 *      department). journalRepo.postEntry() copies it onto the Revenue /
 *      Expense lines it posts (costCentres.service.js).
 *   2. One cost centre per department (code DEPT-<NAME>, category Departments)
 *      for every company that has finance documents: each master department,
 *      every department used on a fixed asset, and "General".
 *   3. Existing lines are tagged once:
 *        depreciation / asset opening / asset disposal → the asset's department;
 *        everything else on a Revenue / Expense account → General.
 *      Fixed assets get the cost centre of their department.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const CODE = (expr) => `'DEPT-' || LEFT(REGEXP_REPLACE(UPPER(${expr}), '[^A-Z0-9]+', '', 'g'), 20)`;

export async function up(knex) {
  for (const t of ['bills', 'invoices', 'journal_entries']) {
    await knex.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS cost_center_id INTEGER REFERENCES cost_centers(id) ON DELETE SET NULL`);
    await knex.raw(`CREATE INDEX IF NOT EXISTS idx_${t}_cost_center ON ${t} (cost_center_id)`);
  }
  await knex.raw(`COMMENT ON COLUMN bills.cost_center_id IS 'Department (cost centre) the bill is spent for; its expense lines are tagged with it when it posts.'`);
  await knex.raw(`COMMENT ON COLUMN invoices.cost_center_id IS 'Department (cost centre) the sale belongs to; its revenue line is tagged with it when it posts.'`);
  await knex.raw(`COMMENT ON COLUMN journal_entries.cost_center_id IS 'Department of a manual journal; Revenue / Expense lines without their own cost centre take it.'`);

  // 2. a cost centre per department, for companies with finance activity
  await knex.raw(`
    WITH cos AS (
      SELECT DISTINCT company_id FROM journal_entries WHERE company_id IS NOT NULL
      UNION SELECT DISTINCT company_id FROM bills WHERE company_id IS NOT NULL
      UNION SELECT DISTINCT company_id FROM invoices WHERE company_id IS NOT NULL
    ), depts AS (
      SELECT TRIM(name) AS name, id AS dept_id FROM master_departments WHERE is_active = true AND TRIM(COALESCE(name, '')) <> ''
      UNION SELECT 'General', NULL
    ), asset_depts AS (
      SELECT DISTINCT fa.company_id, TRIM(fa.department) AS name FROM fixed_assets fa
       WHERE fa.company_id IS NOT NULL AND TRIM(COALESCE(fa.department, '')) <> ''
    ), wanted AS (
      SELECT c.company_id, d.name, d.dept_id FROM cos c CROSS JOIN depts d
      UNION
      SELECT a.company_id, a.name, (SELECT md.id FROM master_departments md WHERE LOWER(TRIM(md.name)) = LOWER(a.name) LIMIT 1)
        FROM asset_depts a
    )
    INSERT INTO cost_centers (company_id, code, name, department, department_id, category, description, is_active)
    SELECT DISTINCT ON (w.company_id, ${CODE('w.name')})
           w.company_id, ${CODE('w.name')}, w.name, w.name, w.dept_id, 'Departments',
           'Created automatically — every department has its own cost centre', true
      FROM wanted w
     WHERE NOT EXISTS (SELECT 1 FROM cost_centers cc
                        WHERE cc.company_id = w.company_id AND cc.is_active = true
                          AND LOWER(TRIM(cc.department)) = LOWER(w.name) AND cc.code LIKE 'DEPT-%')
    ON CONFLICT (company_id, code) DO NOTHING`);

  // 3a. fixed assets → their department's cost centre
  await knex.raw(`
    UPDATE fixed_assets fa SET cost_center_id = cc.id
      FROM cost_centers cc
     WHERE fa.cost_center_id IS NULL AND cc.company_id = fa.company_id AND cc.code LIKE 'DEPT-%'
       AND LOWER(TRIM(cc.department)) = LOWER(TRIM(fa.department))`);

  // 3b. asset postings → the asset's cost centre
  await knex.raw(`
    UPDATE journal_lines jl SET cost_center_id = fa.cost_center_id
      FROM journal_entries je, fixed_assets fa, chart_of_accounts c
     WHERE jl.entry_id = je.id AND c.id = jl.account_id AND jl.cost_center_id IS NULL
       AND LOWER(c.account_type) IN ('revenue', 'expense')
       AND je.reference_type IN ('depreciation', 'fixed_asset', 'asset_disposal')
       AND je.reference_id ~ '^[0-9]+$' AND fa.id = je.reference_id::int
       AND fa.cost_center_id IS NOT NULL`);

  // 3c. every other untagged income / expense line → General
  await knex.raw(`
    UPDATE journal_lines jl SET cost_center_id = g.id
      FROM journal_entries je, chart_of_accounts c, cost_centers g
     WHERE jl.entry_id = je.id AND c.id = jl.account_id AND jl.cost_center_id IS NULL
       AND LOWER(c.account_type) IN ('revenue', 'expense')
       AND g.company_id = je.company_id AND g.code = 'DEPT-GENERAL'`);
  await knex.raw(`
    UPDATE bills b SET cost_center_id = g.id FROM cost_centers g
     WHERE b.cost_center_id IS NULL AND g.company_id = b.company_id AND g.code = 'DEPT-GENERAL'`);
  await knex.raw(`
    UPDATE invoices i SET cost_center_id = g.id FROM cost_centers g
     WHERE i.cost_center_id IS NULL AND g.company_id = i.company_id AND g.code = 'DEPT-GENERAL'`);
}

export async function down(knex) {
  for (const t of ['bills', 'invoices', 'journal_entries']) {
    await knex.raw(`DROP INDEX IF EXISTS idx_${t}_cost_center`);
    await knex.raw(`ALTER TABLE ${t} DROP COLUMN IF EXISTS cost_center_id`);
  }
  // The DEPT-* cost centres and line tags stay: they are real classifications.
}
