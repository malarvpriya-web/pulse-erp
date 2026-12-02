/**
 * 20261125000001 — Annual appraisal flow (Performance review, 2026-11-25).
 *
 * Owner: every year before appraisal the cycle is sent to every employee and
 * manager; the employee writes up last year's achievements, the manager
 * reviews, and it comes back to the super admin for the final decision. Marks
 * for attendance, leave, goals and task completion are given by default
 * (shared/performanceScorecard.js).
 *
 *  - performance_reviews.system_rating / scorecard: the default marks the
 *    manager saw, saved with the manager's review.
 *  - performance_reviews.returned_at / return_note: the super admin sent the
 *    review back to the manager, and why.
 *  - review_cycles.launched_at / launched_count: when the cycle was sent out.
 *  - One live review per employee per cycle (launching twice adds no copies).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE performance_reviews
      ADD COLUMN IF NOT EXISTS system_rating NUMERIC(3,1),
      ADD COLUMN IF NOT EXISTS scorecard JSONB,
      ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS return_note TEXT`);
  await knex.raw(`
    ALTER TABLE review_cycles
      ADD COLUMN IF NOT EXISTS launched_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS launched_count INTEGER`);
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_performance_reviews_cycle_employee
      ON performance_reviews (review_cycle_id, employee_id)
      WHERE deleted_at IS NULL AND review_cycle_id IS NOT NULL`);
}

export async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS uq_performance_reviews_cycle_employee');
  await knex.raw(`ALTER TABLE review_cycles DROP COLUMN IF EXISTS launched_at, DROP COLUMN IF EXISTS launched_count`);
  await knex.raw(`
    ALTER TABLE performance_reviews
      DROP COLUMN IF EXISTS system_rating, DROP COLUMN IF EXISTS scorecard,
      DROP COLUMN IF EXISTS returned_at, DROP COLUMN IF EXISTS return_note`);
}
