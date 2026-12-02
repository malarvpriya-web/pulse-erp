/**
 * Finance → Tax & Compliance: seed junk → valid samples (01 Dec 26).
 *
 * Every TDS / TCS / Form 16A / Form 27D / GST-filing row was seed output with
 * values the code never writes (section 'SEED section 1', quarter 'SEED ',
 * financial_year 'SEED finan', status 'active'), so the rows matched no filter
 * and fed no return. Per the keep-samples rule one valid "(Sample)" row stays
 * per tab; duplicates are removed; the GST filing row is removed (a fake
 * "filed" period would mislead the dashboard). Each change is written to
 * audit_logs with the old row. One transaction; --apply to commit.
 *
 *   node scripts/tax_seed_cleanup_2026-12-01.mjs           # dry run
 *   node scripts/tax_seed_cleanup_2026-12-01.mjs --apply
 */
import 'dotenv/config';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const c = new pg.Client({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
await c.connect();

const audit = (action, table, id, oldRow, newRow, companyId) => c.query(
  `INSERT INTO audit_logs (user_id, module_name, action_type, reference_id, reference_type, old_data_json, new_data_json, company_id)
   VALUES (NULL, 'finance', $1, $2, $3, $4, $5, $6) RETURNING id`,
  [action, String(id), table, oldRow ? JSON.stringify(oldRow) : null, newRow ? JSON.stringify(newRow) : null, companyId ?? null]);
const log = [];
const rows = async (sql, p) => (await c.query(sql, p)).rows;

async function update(table, id, set, params) {
  const [old] = await rows(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!old) return;
  const [neu] = await rows(`UPDATE ${table} SET ${set} WHERE id = $1 RETURNING *`, [id, ...params]);
  const a = await audit('seed_repair', table, id, old, neu, old.company_id);
  log.push(`repair ${table}#${id} (audit ${a.rows[0].id})`);
}
async function remove(table, id) {
  const [old] = await rows(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!old) return;
  await c.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  const a = await audit('seed_delete', table, id, old, null, old.company_id);
  log.push(`delete ${table}#${id} (audit ${a.rows[0].id})`);
}

try {
  await c.query('BEGIN');
  const SEED = `(section LIKE 'SEED%' OR quarter LIKE 'SEED%' OR financial_year LIKE 'SEED%')`;

  // ── TDS: deductee 1 is fine; its one transaction becomes a deposited 194C sample.
  const tdsT = await rows(`SELECT id FROM tds_transactions WHERE ${SEED} ORDER BY id`);
  for (const [i, t] of tdsT.entries()) {
    if (i === 0) {
      await update('tds_transactions', t.id, `deductee_id = 1, employee_id = NULL, payroll_month = NULL, payroll_year = NULL, bill_id = NULL, party_id = NULL,
        section = '194C', payment_date = '2026-08-10', payment_amount = 125000, tds_rate = 2, tds_amount = 2500, surcharge = 0, education_cess = 0, total_tds = 2500,
        deposited = true, challan_number = '13103', bsr_code = '0510002', challan_date = '2026-09-07', quarter = 'Q2', financial_year = '2026-2027'`, []);
    } else await remove('tds_transactions', t.id);
  }
  const f16 = await rows(`SELECT id FROM form16a_records WHERE ${SEED.replace('section LIKE \'SEED%\' OR ', '')} OR status = 'active' ORDER BY id DESC`);
  for (const [i, f] of f16.entries()) {
    if (i === 0) {
      const cert = {
        certificate_number: '16A/2026-2027/Q2/1', financial_year: '2026-2027', quarter: 'Q2',
        deductor_details: { name: 'Manifest Electra', address: 'Durgai Nagar, Srivilliputtur, Tamil Nadu, 626125', tan: null, pan: null },
        deductee: { name: 'Tata Consultancy Services (Sample)', pan: 'AADCT2345K' }, section: '194C',
        payment_wise_table: [{ sno: 1, payment_date: '2026-08-10', amount_paid: 125000, tds_deducted: 2500, tds_deposited: 2500, date_of_deposit: '2026-09-07', challan_number: '13103', bsr_code: '0510002' }],
        total_payment: 125000, total_tds: 2500, generated_at: '2026-12-01T00:00:00.000Z', sample: true,
      };
      await update('form16a_records', f.id, `deductee_id = 1, company_id = 1, financial_year = '2026-2027', quarter = 'Q2', certificate_number = '16A/2026-2027/Q2/1',
        issued_date = '2026-12-01', total_payment = 125000, total_tds = 2500, status = 'issued', certificate_data = $2`, [JSON.stringify(cert)]);
    } else await remove('form16a_records', f.id);
  }

  // ── TCS: collectee 21 → a 206C(1) scrap buyer; its transaction → deposited sample.
  const tcsC = await rows(`SELECT id, party_id FROM tcs_collectees WHERE section LIKE 'SEED%' ORDER BY id`);
  for (const [i, col] of tcsC.entries()) {
    if (i === 0) await update('tcs_collectees', col.id, `section = '206C(1)-scrap', collectee_type = 'company', threshold_limit = 0, rate_with_pan = 1, rate_without_pan = 5`, []);
    else await remove('tcs_collectees', col.id);
  }
  const keepCol = tcsC[0];
  const tcsT = await rows(`SELECT id FROM tcs_transactions WHERE ${SEED} ORDER BY id`);
  for (const [i, t] of tcsT.entries()) {
    if (i === 0 && keepCol) {
      await update('tcs_transactions', t.id, `collectee_id = $2, party_id = $3, invoice_id = NULL, section = '206C(1)-scrap', receipt_date = '2026-08-10',
        receipt_amount = 125000, tcs_rate = 1, tcs_amount = 1250, surcharge = 0, education_cess = 0, total_tcs = 1250,
        deposited = true, challan_number = '13104', bsr_code = '0510002', challan_date = '2026-09-07', quarter = 'Q2', financial_year = '2026-2027'`,
      [keepCol.id, keepCol.party_id]);
    } else await remove('tcs_transactions', t.id);
  }
  const f27 = await rows(`SELECT id FROM form27d_records WHERE financial_year LIKE 'SEED%' OR quarter LIKE 'SEED%' OR status = 'active' ORDER BY id DESC`);
  for (const [i, f] of f27.entries()) {
    if (i === 0 && keepCol) {
      const cert = {
        certificate_number: `27D/2026-2027/Q2/${keepCol.id}`, financial_year: '2026-2027', quarter: 'Q2',
        collector_details: { name: 'Manifest Electra', address: 'Durgai Nagar, Srivilliputtur, Tamil Nadu, 626125', tan: null, pan: null },
        collectee: { name: 'Aurora Systems (Sample)', pan: 'AABCU9000A' }, section: '206C(1)-scrap',
        receipt_wise_table: [{ sno: 1, receipt_date: '2026-08-10', amount_received: 125000, tcs_collected: 1250, tcs_deposited: 1250, date_of_deposit: '2026-09-07', challan_number: '13104', bsr_code: '0510002' }],
        total_receipt: 125000, total_tcs: 1250, generated_at: '2026-12-01T00:00:00.000Z', sample: true,
      };
      await update('form27d_records', f.id, `collectee_id = $2, company_id = 1, financial_year = '2026-2027', quarter = 'Q2', certificate_number = $3,
        issued_date = '2026-12-01', total_receipt = 125000, total_tcs = 1250, status = 'issued', certificate_data = $4`,
      [keepCol.id, cert.certificate_number, JSON.stringify(cert)]);
    } else await remove('form27d_records', f.id);
  }

  // ── GST filing junk ('SEED p' period).
  for (const g of await rows(`SELECT id FROM gst_filings WHERE period !~ '^[0-9]{6}$' ORDER BY id`)) await remove('gst_filings', g.id);

  console.log(log.join('\n') || 'nothing to do');
  if (APPLY) { await c.query('COMMIT'); console.log(`\nAPPLIED ${log.length} change(s).`); }
  else { await c.query('ROLLBACK'); console.log(`\nDRY RUN — ${log.length} change(s) would be made. Re-run with --apply.`); }
} catch (e) {
  await c.query('ROLLBACK');
  console.error('FAILED, rolled back:', e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
