/**
 * 20261210000002 — sample sales team with targets (10 Dec 26).
 *
 * Owner: "most of the data are sample data; add sample data so I can see how
 * targets work — for each salesperson, for the team (manager), and monthly".
 * The company had no one in Sales and no order credited to a salesperson, so
 * every "achieved" read ₹0. This adds, all marked (Sample):
 *
 *   Ravi Kumar (Sample)        Sales Manager   → reports to the CEO (employee 1)
 *     Deepa Srinivasan (Sample) Sales Executive → reports to Ravi
 *     Arun Prakash (Sample)     Sales Executive → reports to Ravi
 *   Logins exist only so orders can be credited (sales_orders.created_by is a
 *   users.id); they are INACTIVE with an unusable password — no one can sign in.
 *
 *   FY 2026-27 targets — showing each period kind:
 *     Deepa  monthly    ₹12 L a month
 *     Arun   quarterly  ₹30 L a quarter (₹10 L a month)
 *     Ravi   yearly     ₹36 L (₹3 L a month — a manager sells too)
 *     Ravi's team  monthly ₹25 L a month (= the three above added up)
 *
 *   This year's reference orders that had NO creator (SO-REF-*, SO-OPEN-*,
 *   TRC-SO-9001) are credited to them, so achieved has something to show.
 *   Only rows with created_by IS NULL are touched; down() puts NULL back.
 */
const PEOPLE = [
  { office: 'EMP9001', first: 'Ravi', last: 'Kumar (Sample)', desig: 'Sales Manager', email: 'ravi.kumar.sample@example.com', mgr: null },
  { office: 'EMP9002', first: 'Deepa', last: 'Srinivasan (Sample)', desig: 'Sales Executive', email: 'deepa.srinivasan.sample@example.com', mgr: 'EMP9001' },
  { office: 'EMP9003', first: 'Arun', last: 'Prakash (Sample)', desig: 'Sales Executive', email: 'arun.prakash.sample@example.com', mgr: 'EMP9001' },
];
const ORDERS = {
  'EMP9002': ['SO-REF-20260406-5', 'SO-REF-20260512-4', 'SO-REF-20260815-1', 'SO-OPEN-1002'],
  'EMP9003': ['SO-REF-20260605-3', 'SO-REF-20260710-2', 'SO-OPEN-1001', 'TRC-SO-9001'],
  'EMP9001': ['SO-OPEN-1003'],
};
const FY = 2026;
const NOTE = '(Sample) target — shows how targets work';

export async function up(knex) {
  const company = 1;
  const ceo = (await knex.raw(`SELECT id FROM employees WHERE id = 1 AND company_id = $1`, [company])).rows[0]?.id ?? null;
  const ids = {};
  for (const p of PEOPLE) {
    let row = (await knex.raw(`SELECT id FROM employees WHERE office_id = $1`, [p.office])).rows[0];
    if (!row) {
      row = (await knex.raw(
        `INSERT INTO employees (office_id, first_name, last_name, company_email, department, designation, status, joining_date, company_id, reporting_manager_id)
         VALUES ($1, $2, $3, $4, 'Sales', $5, 'Active', DATE '2025-04-01', $6, $7) RETURNING id`,   // name is a generated column
        [p.office, p.first, p.last, p.email, p.desig, company, p.mgr ? ids[p.mgr] : ceo])).rows[0];
    }
    ids[p.office] = row.id;
    await knex.raw(
      `INSERT INTO users (email, name, role, department, password_hash, is_active, company_id, employee_id)
       SELECT $1::varchar, $2::varchar, 'employee', 'Sales', '!sample-login-disabled', FALSE, $3::int, $4::int
        WHERE NOT EXISTS (SELECT 1 FROM users WHERE employee_id = $4::int OR LOWER(email) = LOWER($1::varchar))`,
      [p.email, `${p.first} ${p.last}`, company, row.id]);
  }

  for (const [office, list] of Object.entries(ORDERS)) {
    await knex.raw(
      `UPDATE sales_orders SET created_by = (SELECT id FROM users WHERE employee_id = $1 ORDER BY id LIMIT 1)
        WHERE order_number = ANY($2::text[]) AND created_by IS NULL AND company_id = $3`,
      [ids[office], list, company]);
  }

  const add = async (owner, manager, type, period, value, amount, teamName = null) => {
    await knex.raw(
      `INSERT INTO sales_targets (company_id, owner_id, manager_id, target_type, team_name, period_type, period_year, period_value, target_amount, currency, notes)
       SELECT $1::int, $2::int, $3::int, $4::varchar, $5::varchar, $6::varchar, $7::int, $8::int, $9::numeric, 'INR', $10::text
        WHERE NOT EXISTS (SELECT 1 FROM sales_targets WHERE company_id = $1::int AND owner_id IS NOT DISTINCT FROM $2::int
                            AND manager_id IS NOT DISTINCT FROM $3::int AND period_type = $6::varchar AND period_year = $7::int AND period_value = $8::int)`,
      [company, owner, manager, type, teamName, period, FY, value, amount, NOTE]);
  };
  const MONTHS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
  for (const mth of MONTHS) await add(ids['EMP9002'], null, 'individual', 'monthly', mth, 1200000);
  for (const q of [1, 2, 3, 4]) await add(ids['EMP9003'], null, 'individual', 'quarterly', q, 3000000);
  await add(ids['EMP9001'], null, 'individual', 'annual', FY, 3600000);
  for (const mth of MONTHS) await add(null, ids['EMP9001'], 'team', 'monthly', mth, 2500000, 'Sales Team (Sample)');
}

export async function down(knex) {
  const offices = PEOPLE.map(p => p.office);
  const emp = (await knex.raw(`SELECT id FROM employees WHERE office_id = ANY($1::text[])`, [offices])).rows.map(r => r.id);
  if (!emp.length) return;
  await knex.raw(`DELETE FROM sales_targets WHERE notes = $1 AND (owner_id = ANY($2::int[]) OR manager_id = ANY($2::int[]))`, [NOTE, emp]);
  await knex.raw(`UPDATE sales_orders SET created_by = NULL WHERE created_by IN (SELECT id FROM users WHERE employee_id = ANY($1::int[]))
                    AND order_number = ANY($2::text[])`, [emp, Object.values(ORDERS).flat()]);
  await knex.raw(`DELETE FROM users WHERE employee_id = ANY($1::int[]) AND password_hash = '!sample-login-disabled'`, [emp]);
  await knex.raw(`DELETE FROM employees WHERE id = ANY($1::int[])`, [emp]);
}
