// Finance seed-data cleanup — 2026-11-27.
//
// The finance tables were full of generated seed rows (amounts 125000, 162500,
// 200000…, "SEED …" names, filler notes such as "Reviewed and found acceptable").
// None of it was real business, and none of it was in the ledger, so every report
// disagreed with every list. Owner rule: wipe junk, but keep 1 "(Sample)" row per
// page.
//
// For each table: keep the lowest id as the sample (renamed "… (Sample)"), delete
// the rest. NO ACTION / RESTRICT / CASCADE FKs are re-pointed at the kept sample
// first; SET NULL FKs are left to the database.
// Every deleted row is written to backups/ and to audit_logs before deletion.
//
//   node scripts/finance_seed_cleanup_2026-11-27.mjs          # dry run
//   node scripts/finance_seed_cleanup_2026-11-27.mjs --apply  # do it
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');

// [table, junk WHERE clause (null = every row), keep a sample?]
// Parents before children, so children re-pointed at a parent's sample are then
// de-duplicated when their own turn comes.
const PLAN = [
  ['invoices',              'id BETWEEN 1 AND 32', true],
  ['bills',                 'id BETWEEN 1 AND 21', true],
  ['payments',              null, true],
  ['receipts',              null, true],
  ['customer_payments',     null, true],
  ['bank_accounts',         null, true],
  ['budgets',               null, true],
  ['tds_deductees',         null, true],
  ['tcs_collectees',        null, true],
  ['payment_gateway_orders', null, true],
  ['payment_batches',       null, true],
  ['bank_transactions',     null, true],
  ['credit_notes',          null, true],
  ['debit_notes',           null, true],
  ['rcm_self_invoices',     null, true],
  ['cost_centers',          null, true],
  ['budget_line_items',     null, true],
  ['budget_actuals',        null, true],
  ['budget_alerts',         null, true],
  ['bank_statement_lines',  null, true],
  ['pdc_register',          null, true],
  ['payment_batch_items',   null, true],
  ['payment_transactions',  null, true],
  ['receipt_allocations',   null, true],
  ['payment_allocations',   null, true],
  ['credit_note_items',     null, true],
  ['debit_note_items',      null, true],
  ['gst_invoices',          null, true],
  ['gst_purchase_invoices', null, true],
  ['gst_filings',           null, true],
  ['tds_transactions',      null, true],
  ['tcs_transactions',      null, true],
  ['forex_revaluations',    null, true],
  ['recurring_vouchers',    null, true],
  ['eway_bills',            null, true],
  ['tally_ledgers',         null, true],
  ['vendor_bank_details',   null, true],
  // Test rows only; the six FA-00x assets stay as the register's samples.
  ['fixed_assets',          "asset_code IN ('FA-SMOKE-01','__TEST_ASSET__')", false],
];
const NAME_COLS = ['name', 'party_name', 'account_name', 'collectee_name', 'deductee_name',
  'supplier_name', 'bank_name', 'ledger_name', 'title'];

const c = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT,
  database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await c.connect();

const backup = {};
const summary = [];
try {
  await c.query('BEGIN');
  for (const [table, where, keepSample] of PLAN) {
    const { rows: cols } = await c.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1`, [table]);
    if (!cols.length) { summary.push([table, 'missing']); continue; }
    const { rows } = await c.query(`SELECT * FROM "${table}" ${where ? `WHERE ${where}` : ''} ORDER BY id`);
    if (!rows.length) { summary.push([table, 0, 0]); continue; }
    const keep = keepSample ? rows[0] : null;
    const junk = rows.filter(r => r !== keep);
    const junkIds = junk.map(r => r.id);
    backup[table] = { kept: keep, deleted: junk };

    // Re-point blocking FKs at the sample (or refuse if there is no sample).
    const { rows: fks } = await c.query(`
      SELECT conrelid::regclass::text AS child, a.attname AS col, confdeltype
        FROM pg_constraint k
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
       WHERE k.contype = 'f' AND k.confrelid = $1::regclass AND array_length(k.conkey, 1) = 1`, [table]);
    for (const fk of fks) {
      // CASCADE children are re-pointed too, so they survive to be de-duplicated
      // in their own turn instead of cascading into FKs that would block.
      if (!['a', 'r', 'c'].includes(fk.confdeltype) || !junkIds.length) continue;
      if (fk.child === table) continue;
      const target = keep ? keep.id : null;
      const r = await c.query(
        `UPDATE ${fk.child} SET "${fk.col}" = $1 WHERE "${fk.col}" = ANY($2)`, [target, junkIds]);
      if (r.rowCount) summary.push([`  ${fk.child}.${fk.col} -> sample`, r.rowCount]);
    }

    if (junkIds.length) {
      await c.query(
        `INSERT INTO audit_logs (user_id, module_name, action_type, reference_type, old_data_json, company_id, created_at)
         VALUES (NULL, 'finance', 'DELETE', $1, $2, 1, NOW())`,
        [`seed_cleanup:${table}`, JSON.stringify(junk)]);
      await c.query(`DELETE FROM "${table}" WHERE id = ANY($1)`, [junkIds]);
    }

    // Rename the kept row to a clear sample.
    if (keep) {
      const nameCol = NAME_COLS.find(n => cols.some(x => x.column_name === n));
      if (nameCol && keep[nameCol] != null && !String(keep[nameCol]).includes('(Sample)')) {
        const clean = String(keep[nameCol]).replace(/^SEED\s+/i, '').replace(/-SEED\d+$/i, '').trim();
        await c.query(`UPDATE "${table}" SET "${nameCol}" = $1 WHERE id = $2`, [`${clean} (Sample)`, keep.id]);
      }
    }
    summary.push([table, junkIds.length, keep ? `kept #${keep.id}` : '']);
  }

  // The ₹0 seed bill BILL-2026-0001 had a ₹0 journal; it went with its bill.
  const { rowCount: je } = await c.query(`
    UPDATE journal_entries SET deleted_at = NOW()
     WHERE deleted_at IS NULL AND reference_type = 'bill' AND COALESCE(total_debit,0) = 0
       AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.journal_entry_id = journal_entries.id)`);
  summary.push(['journal_entries (₹0 orphan, soft-deleted)', je]);

  if (APPLY) {
    const dir = path.resolve(process.cwd(), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'finance_seed_cleanup_2026-11-27.json');
    fs.writeFileSync(file, JSON.stringify(backup, null, 1));
    await c.query('COMMIT');
    console.log('APPLIED. Backup:', file);
  } else {
    await c.query('ROLLBACK');
    console.log('DRY RUN (rolled back). Re-run with --apply.');
  }
} catch (e) {
  await c.query('ROLLBACK');
  console.error('FAILED, rolled back:', e.message);
  process.exitCode = 1;
}
console.table(summary);
await c.end();
