/**
 * 20261209000051 — promotions apply to quotation / order lines (9 Dec 26).
 *
 * Promotions are now read by priceLookup.service.js (a seasonal "% off" lowers
 * the line's starting price). The seeded rows could not be read: type
 * "Standard" / "General" / … (the form offers seasonal / bogo / bundle) and a
 * "discount" of 125000 %, usage already past max_usage, and conditions that
 * name a status field promotions do not have. They become seasonal 5–12.5 %
 * offers on every item (conditions {}); their dates are unchanged (they ended
 * in Sep–Oct, so they do not apply today). Before-images:
 * backups/sales_promotions_2026-12-09.json. Type and % are pinned by CHECKs.
 *
 * conditions (the form now edits these as fields, not raw JSON):
 *   { item_ids?: string[], customer_ids?: string[], min_qty?: number }
 */
import fs from 'fs';
import path from 'path';

const BACKUP = path.resolve(process.cwd(), 'backups', 'sales_promotions_2026-12-09.json');

export async function up(knex) {
  if (!fs.existsSync(BACKUP)) {
    const { rows } = await knex.raw(`SELECT * FROM promotions`);
    fs.mkdirSync(path.dirname(BACKUP), { recursive: true });
    fs.writeFileSync(BACKUP, JSON.stringify(rows, null, 2));
  }
  await knex.raw(`
    WITH s AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS n FROM promotions
                WHERE LOWER(type) NOT IN ('seasonal', 'bogo', 'bundle'))
    UPDATE promotions p
       SET type = 'seasonal',
           discount_value = (ARRAY[5, 7.5, 10, 12.5, 10])[((s.n - 1) % 5) + 1],
           usage_count = 0, max_usage = 100,
           conditions = '{}'::jsonb
      FROM s WHERE s.id = p.id`);
  await knex.raw(`UPDATE promotions SET type = LOWER(type) WHERE type <> LOWER(type)`);
  await knex.raw(`UPDATE promotions SET discount_value = LEAST(discount_value, 100) WHERE type = 'seasonal' AND discount_value > 100`);
  await knex.raw(`ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_type_check`);
  await knex.raw(`ALTER TABLE promotions ADD CONSTRAINT promotions_type_check CHECK (type IN ('seasonal', 'bogo', 'bundle'))`);
  await knex.raw(`ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_pct_check`);
  await knex.raw(`ALTER TABLE promotions ADD CONSTRAINT promotions_pct_check
                  CHECK (type <> 'seasonal' OR (discount_value >= 0 AND discount_value <= 100))`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_type_check`);
  await knex.raw(`ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_pct_check`);
  // Values: restore from backups/sales_promotions_2026-12-09.json by hand.
}
