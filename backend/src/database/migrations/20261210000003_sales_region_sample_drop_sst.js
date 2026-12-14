/**
 * 20261210000003 — regional manager sample; old "SST" test target removed
 * (10 Dec 26).
 *
 * 1. Owner: "remove the SST if it is wrong". sales_targets row "SST" was a test
 *    business-unit target of ₹5 Cr for FY 2026-27 (no owner, no manager). As a
 *    whole-company figure it overrode the salespeople's targets everywhere
 *    (Sales Targets headline, Command Center, Break-even). Deleted; the full
 *    row is saved to backups/sales_targets_sst_2026-12-10.json and down()
 *    puts it back.
 *
 * 2. Owner: "many regional managers — can they be given targets?" A region
 *    target now belongs to a regional manager and counts everyone under them.
 *    Sample, marked (Sample):
 *      Meena Iyer (Sample)  Regional Manager — South  → reports to the CEO
 *        Ravi Kumar (Sample) Sales Manager             → now reports to Meena
 *          Deepa, Arun (Sample)                        → unchanged, under Ravi
 *      Region target "South": ₹30 L a month, FY 2026-27 (Ravi's team ₹25 L +
 *      room for Meena's own sales). Login inactive, unusable password.
 */
import fs from 'fs';
import path from 'path';

const BACKUP = path.resolve(process.cwd(), 'backups', 'sales_targets_sst_2026-12-10.json');
const NOTE = '(Sample) target — shows how targets work';
const MEENA = { office: 'EMP9004', first: 'Meena', last: 'Iyer (Sample)', email: 'meena.iyer.sample@example.com' };

export async function up(knex) {
  const company = 1;
  const sst = (await knex.raw(
    `SELECT * FROM sales_targets WHERE company_id = $1::int AND business_unit = 'SST' AND owner_id IS NULL AND manager_id IS NULL`, [company])).rows;
  if (sst.length) {
    if (!fs.existsSync(BACKUP)) { fs.mkdirSync(path.dirname(BACKUP), { recursive: true }); fs.writeFileSync(BACKUP, JSON.stringify(sst, null, 2)); }
    await knex.raw(`DELETE FROM sales_targets WHERE id = ANY($1::int[])`, [sst.map(r => r.id)]);
  }

  const ravi = (await knex.raw(`SELECT id FROM employees WHERE office_id = 'EMP9001'`)).rows[0]?.id;
  if (!ravi) return;   // sample team not present
  let meena = (await knex.raw(`SELECT id FROM employees WHERE office_id = $1::varchar`, [MEENA.office])).rows[0]?.id;
  if (!meena) {
    meena = (await knex.raw(
      `INSERT INTO employees (office_id, first_name, last_name, company_email, department, designation, status, joining_date, company_id, reporting_manager_id)
       VALUES ($1::varchar, $2::varchar, $3::varchar, $4::varchar, 'Sales', 'Regional Manager — South', 'Active', DATE '2024-04-01', $5::int,
               (SELECT id FROM employees WHERE id = 1 AND company_id = $5::int))
       RETURNING id`, [MEENA.office, MEENA.first, MEENA.last, MEENA.email, company])).rows[0].id;
  }
  await knex.raw(
    `INSERT INTO users (email, name, role, department, password_hash, is_active, company_id, employee_id)
     SELECT $1::varchar, $2::varchar, 'employee', 'Sales', '!sample-login-disabled', FALSE, $3::int, $4::int
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE employee_id = $4::int OR LOWER(email) = LOWER($1::varchar))`,
    [MEENA.email, `${MEENA.first} ${MEENA.last}`, company, meena]);
  await knex.raw(`UPDATE employees SET reporting_manager_id = $1::int WHERE id = $2::int`, [meena, ravi]);

  for (const m of [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3]) {
    await knex.raw(
      `INSERT INTO sales_targets (company_id, manager_id, target_type, region, period_type, period_year, period_value, target_amount, currency, notes)
       SELECT $1::int, $2::int, 'regional', 'South', 'monthly', 2026, $3::int, 3000000, 'INR', $4::text
        WHERE NOT EXISTS (SELECT 1 FROM sales_targets WHERE company_id = $1::int AND manager_id = $2::int
                            AND period_type = 'monthly' AND period_year = 2026 AND period_value = $3::int)`,
      [company, meena, m, NOTE]);
  }
}

export async function down(knex) {
  const meena = (await knex.raw(`SELECT id FROM employees WHERE office_id = $1::varchar`, [MEENA.office])).rows[0]?.id;
  if (meena) {
    await knex.raw(`DELETE FROM sales_targets WHERE manager_id = $1::int AND notes = $2::text`, [meena, NOTE]);
    await knex.raw(`UPDATE employees SET reporting_manager_id = (SELECT id FROM employees WHERE id = 1) WHERE office_id = 'EMP9001' AND reporting_manager_id = $1::int`, [meena]);
    await knex.raw(`DELETE FROM users WHERE employee_id = $1::int AND password_hash = '!sample-login-disabled'`, [meena]);
    await knex.raw(`DELETE FROM employees WHERE id = $1::int`, [meena]);
  }
  if (fs.existsSync(BACKUP)) {
    for (const r of JSON.parse(fs.readFileSync(BACKUP, 'utf8'))) {
      const cols = Object.keys(r).filter(k => r[k] !== null);
      await knex.raw(`INSERT INTO sales_targets (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ON CONFLICT (id) DO NOTHING`,
        cols.map(k => r[k]));
    }
  }
}
