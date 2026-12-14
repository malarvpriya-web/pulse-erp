/**
 * 20261203000007 — drop four tables no code reads (3 Dec 26, owner: "drop after backup").
 *
 *   email_sequence_steps     twin of crm_email_sequence_steps (the live one)
 *   sales_commission_rules   twin of commission_plans (the live one)
 *   sales_funnel_snapshots   the funnel is computed live by /sales-funnel/*
 *   sales_alerts             Command Center alerts are computed live
 *
 * Each held 5 seeded rows and nothing else; no FK points at them and no view
 * depends on them. Rows backed up to backups/crm_sales_dedupe_2026-12-03.json.
 */
export async function up(knex) {
  for (const t of ['email_sequence_steps', 'sales_commission_rules', 'sales_funnel_snapshots', 'sales_alerts']) {
    await knex.raw(`DROP TABLE IF EXISTS ${t}`);
  }
}

export async function down() {
  // Irreversible by design; recreate from the JSON backup if ever needed.
}
