/**
 * 20261203000010 — Marketing Target Accounts hand off to CRM (3 Dec 26).
 *
 * The Marketing "Pursuit List" (renamed Target Accounts — CRM's Pursuits is a
 * different thing) could be marked "converted" without anything appearing in
 * CRM. Create enquiry now writes a lead with the row's campaign and records it
 * here, so the hand-off is a real link.
 *
 * Also: all 5 live rows carried status 'active', which is not one of the page's
 * stages (targeted / contacted / engaged / converted / dropped), so every stage
 * counter read 0. 'active' → 'targeted'; the column defaults to 'targeted'.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE marketing_pursuit_list ADD COLUMN IF NOT EXISTS lead_id INTEGER
    REFERENCES leads(id) ON DELETE SET NULL`);
  await knex.raw(`UPDATE marketing_pursuit_list SET status = 'targeted'
     WHERE status IS NULL OR LOWER(status) NOT IN ('targeted','contacted','engaged','converted','dropped')`);
  await knex.raw(`ALTER TABLE marketing_pursuit_list ALTER COLUMN status SET DEFAULT 'targeted'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE marketing_pursuit_list DROP COLUMN IF EXISTS lead_id`);
}
