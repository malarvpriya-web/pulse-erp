// Journals whose source document no longer exists (27 Nov 26, finance audit).
// Seven entries in company 1 pointed at invoices / receipts / payments that were
// deleted (test rows), leaving ₹10,00,500 of phantom revenue in the ledger.
// Backs them up to backups/, writes one audit row, then deletes lines + entries.
//   node scripts/finance_orphan_journals_2026-11-27.mjs [--apply]
import fs from 'fs'; import path from 'path'; import pg from 'pg'; import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(process.cwd(), '.env'), quiet: true });
const APPLY = process.argv.includes('--apply');
const c = new pg.Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
await c.connect();
const ORPHANS = `
  SELECT je.id FROM journal_entries je
   WHERE je.deleted_at IS NULL AND (
     (je.reference_type = 'invoice' AND NOT EXISTS (SELECT 1 FROM invoices x WHERE x.id::text = je.reference_id::text AND x.deleted_at IS NULL)) OR
     (je.reference_type = 'receipt' AND NOT EXISTS (SELECT 1 FROM receipts x WHERE x.id::text = je.reference_id::text)) OR
     (je.reference_type = 'payment' AND NOT EXISTS (SELECT 1 FROM payments x WHERE x.id::text = je.reference_id::text)) OR
     (je.reference_type = 'bill'    AND NOT EXISTS (SELECT 1 FROM bills x WHERE x.id::text = je.reference_id::text)))`;
try {
  await c.query('BEGIN');
  const ids = (await c.query(ORPHANS)).rows.map(r => r.id);
  const entries = (await c.query(`SELECT * FROM journal_entries WHERE id = ANY($1::uuid[])`, [ids])).rows;
  const lines = (await c.query(`SELECT * FROM journal_lines WHERE entry_id = ANY($1::uuid[])`, [ids])).rows;
  console.table(entries.map(e => ({ no: e.entry_number, ref: `${e.reference_type} ${e.reference_id}`, amount: e.total_debit })));
  // Nothing else may point at them.
  const refs = (await c.query(`SELECT 'invoices' t, COUNT(*)::int n FROM invoices WHERE journal_entry_id = ANY($1::uuid[])
    UNION ALL SELECT 'bills', COUNT(*)::int FROM bills WHERE journal_entry_id = ANY($1::uuid[])
    UNION ALL SELECT 'reversals', COUNT(*)::int FROM journal_entries WHERE reversal_of_id = ANY($1::uuid[])`, [ids])).rows;
  if (refs.some(r => r.n)) throw new Error('still referenced: ' + JSON.stringify(refs));
  if (APPLY && ids.length) {
    fs.mkdirSync('backups', { recursive: true });
    fs.writeFileSync('backups/finance_orphan_journals_2026-11-27.json', JSON.stringify({ entries, lines }, null, 1));
    await c.query(`INSERT INTO audit_logs (user_id, module_name, action_type, reference_type, old_data_json, company_id, created_at)
                   VALUES (NULL, 'finance', 'DELETE', 'orphan_journal_cleanup', $1, 1, NOW())`, [JSON.stringify({ entries, lines })]);
    await c.query(`DELETE FROM journal_lines WHERE entry_id = ANY($1::uuid[])`, [ids]);
    await c.query(`DELETE FROM journal_entries WHERE id = ANY($1::uuid[])`, [ids]);
    await c.query('COMMIT'); console.log(`APPLIED: ${ids.length} journals, ${lines.length} lines removed; backup in backups/`);
  } else { await c.query('ROLLBACK'); console.log(`DRY RUN: ${ids.length} journals, ${lines.length} lines would go.`); }
} catch (e) { await c.query('ROLLBACK'); console.error('FAILED:', e.message); process.exitCode = 1; }
await c.end();
