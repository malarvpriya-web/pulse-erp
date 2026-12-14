/**
 * Production follow-up, 12 Dec 2026 (owner's instruction).
 *
 *   1. BOMs pick only from the Item Master, so the last BOM rows that were not
 *      linked to an item are linked:
 *        - BOM-2026-001 "SST": the product "SST" and its component "Transformer"
 *          were never in the Item Master. Both are added there (SST = Finished
 *          Good / make; Transformer = Component / buy, cost 50,000 from the BOM
 *          line) and the BOM header and line are linked to them.
 *        - BH-01008-SEED00008 "Control Panel" sample pointed at item 1 (Office
 *          Paper A4). It is relinked to CP-1000 Control Panel 400A.
 *   2. The 130 test-fixture companies (every company but 1 whose name carries a
 *      test marker: ZZ…, IOTE2E_…, IOTP4_…, …_<timestamp>) are DEACTIVATED, not
 *      deleted, together with their 6 active test logins (admin_a/b_ZZGEN_…).
 *      Reversible: set is_active back to true from the backup.
 *
 * Every touched row is written to backups/production_followup_2026-12-12.json first.
 *
 *   node scripts/production_followup_2026-12-12.mjs           # dry run
 *   node scripts/production_followup_2026-12-12.mjs --apply
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');
const FIXTURE_COMPANIES = `(SELECT id FROM companies WHERE id <> 1 AND name ~ '(ZZ|IOTE2E_|IOTP4_|_[0-9]{10,})')`;

const client = new pg.Client({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
await client.connect();
const backup = { taken_at: new Date().toISOString() };
try {
  await client.query('BEGIN');

  backup.bom_headers = (await client.query(`SELECT * FROM bom_headers WHERE company_id = 1 AND id IN (3, 609)`)).rows;
  backup.bom_lines = (await client.query(`SELECT * FROM bom_lines WHERE bom_id = 3`)).rows;
  backup.companies = (await client.query(`SELECT id, name, is_active FROM companies WHERE id IN ${FIXTURE_COMPANIES} AND is_active`)).rows;
  backup.users = (await client.query(
    `SELECT id, email, company_id, is_active FROM users
      WHERE is_active AND (company_id IN ${FIXTURE_COMPANIES}
         OR id IN (SELECT user_id FROM user_scope WHERE company_id IN ${FIXTURE_COMPANIES}))`)).rows;
  // Never deactivate a login that can also reach the real company.
  const realScope = (await client.query(
    `SELECT DISTINCT user_id FROM user_scope WHERE company_id = 1 AND user_id = ANY($1)`,
    [backup.users.map(u => u.id)])).rows.map(r => r.user_id);
  backup.users = backup.users.filter(u => !realScope.includes(u.id) && u.company_id !== 1);

  // 1. Item Master entries for the SST BOM (re-use if already there).
  const ensureItem = async (code, name, type, makeBuy, cost) => {
    const { rows: [hit] } = await client.query(
      `SELECT id FROM inventory_items WHERE company_id = 1 AND deleted_at IS NULL
         AND (lower(item_code) = lower($1) OR lower(item_name) = lower($2)) LIMIT 1`, [code, name]);
    if (hit) return { id: hit.id, created: false };
    const { rows: [it] } = await client.query(
      `INSERT INTO inventory_items (company_id, item_code, item_name, item_type, unit_of_measure,
                                    standard_cost, make_or_buy, current_stock, is_active, description)
       VALUES (1, $1, $2, $3, 'Nos', $4, $5, 0, true, 'Added 12 Dec 2026 to link BOM-2026-001 (SST) — check details')
       RETURNING id`, [code, name, type, cost, makeBuy]);
    return { id: it.id, created: true };
  };
  const sst = await ensureItem('SST-001', 'SST', 'Finished Good', 'make', 0);
  const trf = await ensureItem('TRF-001', 'Transformer', 'Component', 'buy', 50000);
  backup.items_created = { sst, trf };

  await client.query(`UPDATE bom_headers SET product_id = $1, product_name = 'SST', updated_at = NOW() WHERE id = 3 AND company_id = 1`, [sst.id]);
  await client.query(`UPDATE bom_lines SET component_id = $1, component_name = 'Transformer', unit = 'Nos' WHERE bom_id = 3 AND component_id IS NULL AND component_name = 'Transformer'`, [trf.id]);
  await client.query(`UPDATE bom_headers SET product_id = 418, product_name = 'Control Panel 400A', updated_at = NOW() WHERE id = 609 AND company_id = 1 AND product_id = 1`);

  // 2. Deactivate the test-fixture companies and their test logins.
  const c = await client.query(`UPDATE companies SET is_active = false, updated_at = NOW() WHERE id = ANY($1)`, [backup.companies.map(r => r.id)]);
  const u = await client.query(`UPDATE users SET is_active = false WHERE id = ANY($1)`, [backup.users.map(r => r.id)]);

  const left = (await client.query(
    `SELECT count(*)::int n FROM bom_lines l JOIN bom_headers h ON h.id = l.bom_id WHERE l.component_id IS NULL`)).rows[0].n;
  const leftH = (await client.query(`SELECT count(*)::int n FROM bom_headers WHERE product_id IS NULL`)).rows[0].n;
  console.log(APPLY ? 'APPLYING' : 'DRY RUN (add --apply)');
  console.log({ items: backup.items_created, companies_deactivated: c.rowCount, logins_deactivated: u.rowCount,
                unlinked_lines_left: left, unlinked_headers_left: leftH });

  if (APPLY) {
    const file = path.resolve(process.cwd(), 'backups/production_followup_2026-12-12.json');
    fs.writeFileSync(file, JSON.stringify(backup, null, 1));
    await client.query('COMMIT');
    console.log('backup:', file);
  } else {
    await client.query('ROLLBACK');
  }
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('FAILED, nothing changed:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
