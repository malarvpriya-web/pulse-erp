/**
 * 20261130000002 — "Auto-draft purchase requests at reorder point" switch.
 *
 * Procurement Settings → MRP Rules showed "Auto-suggest PR from MRP", backed by
 * no column at all (30 Nov 26 audit): it never saved, and reorderPr.cron.js
 * drafted requisitions for every company regardless. It is now a real
 * per-company switch, ON by default (today's behaviour).
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE procurement_settings ADD COLUMN IF NOT EXISTS auto_draft_reorder_prs BOOLEAN NOT NULL DEFAULT TRUE`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE procurement_settings DROP COLUMN IF EXISTS auto_draft_reorder_prs`);
}
