/**
 * 20261126000002 — Appraisal out of 100 + the super admin's hike (owner, 26 Nov 26).
 *
 *  performance_reviews
 *    manager_marks        the manager's 1–5 stars and marks per behaviour
 *                         parameter (communication, team coordination, …)
 *    manager_marks_total  those marks, out of 50
 *    system_marks_total   goals / tasks / attendance / leave / training, out of 50
 *    total_marks          the two together, out of 100
 *    approved_hike_pct    the hike the super admin decided at final approval
 *    hike_effective_date  from when
 *    increment_id         the increment_recommendations row sent to Finance
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE performance_reviews
      ADD COLUMN IF NOT EXISTS manager_marks        JSONB,
      ADD COLUMN IF NOT EXISTS manager_marks_total  NUMERIC(5,1),
      ADD COLUMN IF NOT EXISTS system_marks_total   NUMERIC(5,1),
      ADD COLUMN IF NOT EXISTS total_marks          NUMERIC(5,1),
      ADD COLUMN IF NOT EXISTS approved_hike_pct    NUMERIC(5,2),
      ADD COLUMN IF NOT EXISTS hike_effective_date  DATE,
      ADD COLUMN IF NOT EXISTS increment_id         INTEGER`);
}

export async function down(knex) {
  await knex.raw(`
    ALTER TABLE performance_reviews
      DROP COLUMN IF EXISTS manager_marks,
      DROP COLUMN IF EXISTS manager_marks_total,
      DROP COLUMN IF EXISTS system_marks_total,
      DROP COLUMN IF EXISTS total_marks,
      DROP COLUMN IF EXISTS approved_hike_pct,
      DROP COLUMN IF EXISTS hike_effective_date,
      DROP COLUMN IF EXISTS increment_id`);
}
