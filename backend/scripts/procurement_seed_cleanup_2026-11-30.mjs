/**
 * Procurement junk cleanup — 30 Nov 26 audit (owner: "fix all, keep samples").
 *
 * Removes SEED generator rows, test leftovers and duplicate auto-drafted
 * requisitions from the procurement tables. KEEPS:
 *   - the PO0006 / PO0007 chain (PR0008/PR0009 → PO → GRN0005-0007 → stock →
 *     3-way match → bill): a complete, working flow whose GRNs posted stock;
 *     it is relabelled "(Sample)" instead of deleted;
 *   - PR0010 (approved, ready to convert) and the newest reorder auto-draft;
 *   - the SCA reference dataset (PO-REF-*, TRC-GRN-*, Bharat Copper / Siemens /
 *     Polycab / Rittal) — realistic, and the supply-chain analytics read it;
 *   - RFQ-2026-003 and every "(Sample)" row.
 * New "(Sample)" rows are added afterwards by scripts/samples/procurement-sample-data.mjs.
 *
 * Children are deleted before parents by walking the live foreign-key graph.
 * Every touched row is written to backups/procurement_seed_cleanup_2026-11-30.json.
 * It refuses outright if a delete would reach stock, accounting, billing, people
 * or company tables.
 *
 *   node scripts/procurement_seed_cleanup_2026-11-30.mjs           # dry run
 *   node scripts/procurement_seed_cleanup_2026-11-30.mjs --apply
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');

const SEED = `(seed|reviewed and found acceptable|pending confirmation from the site team|completed on schedule with no deviations|minor observation logged|verified against the reference document|test value qa|qa value|automated test data)`;
const seedRow = (t) => `row_to_json(${t})::text ~* '${SEED}'`;

const KEEP_PR = [9, 10, 11, 18644];

const PLAN = [
  // converted-suggestion history of the requisitions removed below (the FK is
  // SET NULL, so they would otherwise survive pointing at nothing).
  ['purchase_suggestions',     `status = 'converted_to_pr' AND (converted_to_pr_id IS NULL OR converted_to_pr_id <> ALL(ARRAY[${KEEP_PR.join(',')}]))`],
  ['purchase_requests',        `id <> ALL(ARRAY[${KEEP_PR.join(',')}])`],
  ['purchase_orders',          `po_number LIKE 'PO\\_FAIL\\_%'`],
  ['vendors',                  `id = 6 AND vendor_name = 'test'`],
  ['goods_receipt_notes',      `grn_number LIKE '%SEED%'`],
  ['vendor_registrations',     seedRow('vendor_registrations')],
  ['return_to_vendor',         seedRow('return_to_vendor')],
  ['approved_vendor_list',     seedRow('approved_vendor_list')],
  ['ncr_reports',              seedRow('ncr_reports')],
  ['local_purchase_requests',  seedRow('local_purchase_requests')],
  ['vendor_capa',              seedRow('vendor_capa')],
  ['vendor_contacts',          seedRow('vendor_contacts')],
  ['supplier_quality_snapshots', seedRow('supplier_quality_snapshots')],
  ['item_vendor_prices',       `${seedRow('item_vendor_prices')} OR (warehouse_id IS NOT NULL AND unit_price::text LIKE '%50.5000')`],
  ['vendor_risk_assessments',  seedRow('vendor_risk_assessments')],
  ['quality_inspections',      seedRow('quality_inspections')],
  ['price_history',            seedRow('price_history')],
  // 70/78/86 repeating, one per vendor incl. the 'test' vendor: generator output.
  ['vendor_scorecards',        `id BETWEEN 28 AND 32`],
  // alternating all-true / all-false per vendor id: generator output.
  ['vendor_strategic_flags',   `id BETWEEN 21 AND 25`],
  // four identical capacity rows — keep the first.
  ['supplier_capacity',        `id IN (2,3,4)`],
  // MRP Workbench history written by test runs: keep company 1's two newest.
  ['mrp_runs',                 `NOT (company_id = 1 AND id IN (SELECT id FROM mrp_runs WHERE company_id = 1 ORDER BY id DESC LIMIT 2))`],
];

// A delete that would reach any of these is a mistake in the plan, not junk.
const FORBIDDEN = new Set([
  'stock_ledger', 'inventory_batches', 'journal_entries', 'journal_entry_lines', 'journal_lines',
  'bills', 'invoices', 'payments', 'employees', 'users', 'companies', 'inventory_items', 'warehouses',
  'three_way_matches',
]);

const pool = new pg.Pool({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
const client = await pool.connect();

const { rows: fks } = await client.query(`
  SELECT cl.relname AS child, a.attname AS col, pcl.relname AS parent, pa.attname AS pcol, c.confdeltype AS ondelete
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_class pcl ON pcl.oid = c.confrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
   WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
     AND cl.relnamespace = 'public'::regnamespace`);
const childrenOf = (t) => fks.filter(f => f.parent === t);

const backup = {};
const order = [];   // [table, ids] in delete order (children first)
const seen = new Map();

async function collect(table, ids, trail) {
  if (!ids.length) return;
  const have = seen.get(table) ?? new Set();
  const fresh = ids.filter(id => !have.has(String(id)));
  if (!fresh.length) return;
  fresh.forEach(id => have.add(String(id)));
  seen.set(table, have);
  if (FORBIDDEN.has(table)) {
    throw new Error(`REFUSED: plan reaches ${table} (${fresh.length} rows) via ${trail.join(' → ')}`);
  }
  for (const f of childrenOf(table)) {
    if (f.ondelete === 'n') continue;  // SET NULL — the row survives, just unlinked
    const { rows } = await client.query(
      `SELECT ${f.child === 'audit_logs' ? 'id' : 'id'} FROM ${f.child} WHERE ${f.col}::text = ANY($1::text[])`,
      [fresh.map(String)]).catch(() => ({ rows: [] }));
    await collect(f.child, rows.map(r => r.id), [...trail, `${f.child}.${f.col}`]);
  }
  const { rows } = await client.query(`SELECT * FROM ${table} WHERE id::text = ANY($1::text[])`, [fresh.map(String)]);
  (backup[table] ??= []).push(...rows);
  order.push([table, fresh]);
}

try {
  await client.query('BEGIN');
  for (const [table, where] of PLAN) {
    const { rows } = await client.query(`SELECT id FROM ${table} WHERE ${where}`);
    await collect(table, rows.map(r => r.id), [table]);
  }

  const summary = {};
  for (const [t, ids] of order) summary[t] = (summary[t] ?? 0) + ids.length;
  console.table(summary);

  if (!APPLY) {
    await client.query('ROLLBACK');
    console.log('Dry run — nothing deleted. Re-run with --apply.');
  } else {
    fs.mkdirSync('backups', { recursive: true });
    fs.writeFileSync('backups/procurement_seed_cleanup_2026-11-30.json', JSON.stringify(backup, null, 1));
    for (const [t, ids] of order) {
      await client.query(`DELETE FROM ${t} WHERE id::text = ANY($1::text[])`, [ids.map(String)]);
    }
    // The kept chain is test-born: label it so nobody mistakes it for business.
    await client.query(`UPDATE purchase_requests SET notes = '(Sample) Office chairs for the design team' WHERE id = 9`);
    await client.query(`UPDATE purchase_requests SET notes = '(Sample) Cloud credits top-up' WHERE id = 10`);
    await client.query(`UPDATE purchase_orders SET notes = CASE id WHEN 12 THEN '(Sample) Office chairs for the design team' ELSE '(Sample) Cloud credits top-up' END WHERE id IN (12, 13)`);
    await client.query('COMMIT');
    console.log('Applied. Backup: backups/procurement_seed_cleanup_2026-11-30.json');
  }
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(e.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
