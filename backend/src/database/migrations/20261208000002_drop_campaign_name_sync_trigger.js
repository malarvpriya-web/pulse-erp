/**
 * 20261208000002 — drop the campaign name/type mirror trigger (8 Dec 26).
 *
 * trg_marketing_campaigns_sync_names (20260904000006) copied name ⇄
 * campaign_name and type ⇄ campaign_type. 20261208000001 dropped the two
 * duplicate columns, so the trigger failed on every INSERT / UPDATE of a
 * campaign ("record new has no field campaign_name"). Nothing is left to mirror.
 */
export async function up(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_marketing_campaigns_sync_names ON marketing_campaigns`);
  await knex.raw(`DROP FUNCTION IF EXISTS marketing_campaigns_sync_names()`);
}

export async function down() {
  // The columns it mirrored are gone (20261208000001 down re-adds them empty);
  // re-creating the trigger alone would only break writes again.
}
