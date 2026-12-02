/**
 * 20261125000002 — One goal system (Performance review, 2026-11-25).
 *
 * Goals & KPIs, KRA Management and OKR Management were three separate goal
 * systems. Owner: "decide best for me". Goals & KPIs is the one an employee's
 * appraisal is scored on, so it stays the only place goals live:
 *  - KRA Management becomes the library of role KRA templates; a manager adds
 *    a template to someone's goals and the goal remembers which KRA it came
 *    from (kra_definition_id), so KRA reports read goals.
 *  - employee_kras (per-employee KRA scoring, never had a screen) and OKR
 *    objectives / key results are retired. All three tables were empty on
 *    2026-11-25; they are left in place, not dropped.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE performance_goals
      ADD COLUMN IF NOT EXISTS kra_definition_id INTEGER REFERENCES kra_definitions(id) ON DELETE SET NULL`);
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_performance_goals_kra_definition
      ON performance_goals (kra_definition_id) WHERE kra_definition_id IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_performance_goals_kra_definition');
  await knex.raw('ALTER TABLE performance_goals DROP COLUMN IF EXISTS kra_definition_id');
}
