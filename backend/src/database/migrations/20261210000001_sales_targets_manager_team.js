/**
 * 20261210000001 — a team target belongs to a manager (10 Dec 26).
 *
 * Owner: "sales targets are given to each salesperson and to the team, for the
 * manager". A team target was only a typed team name: tied to no one, yearly
 * only, and credited with every order in the company. Now a team target can
 * name its manager (sales_targets.manager_id); the team is that manager and
 * everyone who reports to them, directly or through others
 * (employees.reporting_manager_id), and only their orders count. Any period:
 * month, quarter or year.
 *
 * One team target per manager per period (partial unique index, like the
 * per-person uq_sales_targets_v2).
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS manager_id INTEGER REFERENCES employees(id)`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_targets_team_manager
                    ON sales_targets (company_id, manager_id, period_type, period_year, period_value)
                 WHERE manager_id IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS uq_sales_targets_team_manager`);
  await knex.raw(`ALTER TABLE sales_targets DROP COLUMN IF EXISTS manager_id`);
}
