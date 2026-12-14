/**
 * Production test-data cleanup — 12 Dec 26 module check (owner: "fix everything").
 *
 * Removes rows that tests, verification runs and the nightly MRP job left in the
 * live database. KEEPS every SEED and "(Sample)" row (owner rule: keep sample data
 * on every page) and the reference dataset TRC-PO-* / BOM-CP-1000 family.
 *
 *   1. demand_forecasts written by vitest and by the SCA-VERIFY verification run
 *      (10,920 rows, all on CP-1000). System-generated forecasts stay.
 *   2. mrp_runs / crp_runs of the test-fixture companies (every company but 1 whose
 *      name carries a test marker: ZZ…, IOTE2E_…, IOTP4_…, …_<timestamp>),
 *      written by the nightly MRP job because those companies were active.
 *   3. company-1 crp_runs from test bursts, keeping the latest 5 and every run a
 *      scenario or a kept MRP run points at.
 *   4. production orders ZZTEST_* and WO_TENANT_* and the BOMs DIAG BOM ×2 and
 *      ZZTEST_* SO Product.
 *   5. Company records are NOT touched (130 test-fixture companies stay active —
 *      a cross-module decision). The nightly MRP job now skips companies with no
 *      planning data, so they stop producing runs.
 *   6. The 5 SEED subcontract orders pointed at production orders 1–5, which never
 *      existed. Their link is cleared (they are standalone job-work samples).
 *
 * Children are deleted before parents by walking the live foreign-key graph, and
 * every touched row is written to backups/production_test_data_cleanup_2026-12-12.json.
 * It refuses if a delete would reach a protected table.
 *
 *   node scripts/production_test_data_cleanup_2026-12-12.mjs           # dry run
 *   node scripts/production_test_data_cleanup_2026-12-12.mjs --apply
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');

const PROTECTED = new Set([
  'stock_ledger', 'inventory_fifo_layers', 'inventory_fifo_consumption', 'journal_entries',
  'journal_lines', 'ledger_entries', 'invoices', 'bills', 'payments', 'employees', 'users',
  'companies', 'purchase_orders', 'purchase_requests', 'sales_orders', 'goods_receipt_notes',
  'amc_contracts', 'warranty_registrations', 'commissioning_reports',
]);

const FIXTURE_COMPANIES = `(SELECT id FROM companies WHERE id <> 1 AND name ~ '(ZZ|IOTE2E_|IOTP4_|_[0-9]{10,})')`;

const PLAN = [
  ['demand_forecasts', `created_by_name IN ('vitest','SCA-VERIFY')`],
  ['mrp_runs',         `company_id IN ${FIXTURE_COMPANIES}`],
  ['crp_runs',         `company_id IN ${FIXTURE_COMPANIES}`],
  ['crp_runs',         `company_id = 1
                        AND id NOT IN (SELECT id FROM crp_runs WHERE company_id = 1 ORDER BY id DESC LIMIT 5)
                        AND id NOT IN (SELECT crp_run_id FROM planning_scenarios WHERE crp_run_id IS NOT NULL)
                        AND id NOT IN (SELECT crp_run_id FROM mrp_runs WHERE crp_run_id IS NOT NULL)`],
  ['production_orders', `production_order_no LIKE 'ZZTEST\\_%' OR production_order_no LIKE 'WO\\_TENANT\\_%'
                         OR product_name LIKE 'ZZTEST\\_%'`],
  ['bom_headers',       `product_name = 'DIAG BOM' OR product_name LIKE 'ZZTEST\\_%'`],
];

const UPDATES = [
  ['subcontract_orders', `production_order_id IS NOT NULL
                          AND production_order_id NOT IN (SELECT id FROM production_orders)`, `production_order_id = NULL`],
];

const client = new pg.Client({
  host: process.env.DB_HOST, port: process.env.DB_PORT, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
});
await client.connect();

async function children(table) {
  const { rows } = await client.query(`
    SELECT c.conrelid::regclass::text AS child, a.attname AS col, pa.attname AS pcol
      FROM pg_constraint c
      JOIN pg_attribute a  ON a.attrelid = c.conrelid  AND a.attnum = c.conkey[1]
      JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
     WHERE c.contype = 'f' AND c.confrelid = $1::regclass`, [table]);
  return rows;
}

const backup = { taken_at: new Date().toISOString(), deleted: {}, updated: {} };
const order = [];   // [table, where] in delete order (children first)

async function collect(table, where, depth = 0) {
  if (depth > 6) throw new Error(`FK walk too deep at ${table}`);
  const { rows } = await client.query(`SELECT * FROM ${table} WHERE ${where}`);
  if (!rows.length) return;
  for (const ch of await children(table)) {
    if (ch.child === table) continue;
    const ids = rows.map(r => r[ch.pcol]).filter(v => v != null);
    if (!ids.length) continue;
    const cw = `${ch.col} = ANY(ARRAY[${ids.map(v => `'${String(v).replace(/'/g, "''")}'`).join(',')}]::text[]::${await colType(table, ch.pcol)}[])`;
    const { rows: [{ n }] } = await client.query(`SELECT COUNT(*)::int AS n FROM ${ch.child} WHERE ${cw}`);
    if (!n) continue;
    if (PROTECTED.has(ch.child)) throw new Error(`REFUSING: ${n} ${ch.child} row(s) reference ${table} rows in the plan`);
    await collect(ch.child, cw, depth + 1);
  }
  (backup.deleted[table] ||= []).push(...rows);
  order.push([table, where, rows.length]);
}

const typeCache = {};
async function colType(table, col) {
  const k = `${table}.${col}`;
  if (!typeCache[k]) {
    const { rows: [r] } = await client.query(`
      SELECT format_type(a.atttypid, a.atttypmod) AS t FROM pg_attribute a
       WHERE a.attrelid = $1::regclass AND a.attname = $2`, [table, col]);
    typeCache[k] = r.t;
  }
  return typeCache[k];
}

try {
  await client.query('BEGIN');
  for (const [t, w] of PLAN) await collect(t, w);
  for (const [t, w, set] of UPDATES) {
    const { rows } = await client.query(`SELECT * FROM ${t} WHERE ${w}`);
    backup.updated[t] = { set, rows };
  }

  console.log(APPLY ? 'APPLYING' : 'DRY RUN (add --apply to delete)');
  for (const [t, , n] of order) console.log(`  delete ${String(n).padStart(6)}  ${t}`);
  for (const [t, u] of Object.entries(backup.updated)) console.log(`  update ${String(u.rows.length).padStart(6)}  ${t}  SET ${u.set}`);

  if (APPLY) {
    const file = path.resolve(process.cwd(), 'backups', 'production_test_data_cleanup_2026-12-12.json');
    fs.writeFileSync(file, JSON.stringify(backup, null, 1));
    console.log(`  backup → ${file}`);
    for (const [t, w] of order) await client.query(`DELETE FROM ${t} WHERE ${w}`);
    for (const [t, w, set] of UPDATES) await client.query(`UPDATE ${t} SET ${set} WHERE ${w}`);
    await client.query('COMMIT');
    console.log('  committed');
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
