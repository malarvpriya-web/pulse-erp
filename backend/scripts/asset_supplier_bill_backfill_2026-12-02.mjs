/**
 * Fixed Assets → supplier bills backfill (02 Dec 26, owner decision).
 *
 * Every asset that was "bought on credit" before this change has an
 * AssetPurchase voucher crediting AP 2001 but no supplier bill, so the AP
 * ledger is higher than Payables by exactly those amounts (₹85,000 — the Dell
 * laptop sample IT-LAP-001). For each such asset this raises the approved
 * bill the new Add Asset flow would have raised, with the existing voucher as
 * its journal (no new posting):
 *   · supplier = a party matching fa.vendor by name; created as a Supplier
 *     party if none exists (the laptop's "Sample Computers Pvt Ltd" wasn't one);
 *   · bill_number = fa.invoice_number (or the asset code when blank);
 *   · bill_date = purchase date, due = + the supplier's terms (30 by default);
 *   · fa.supplier_id / fa.bill_id set.
 * Every change goes to audit_logs. One transaction; --apply to commit.
 *
 *   node scripts/asset_supplier_bill_backfill_2026-12-02.mjs           # dry run
 *   node scripts/asset_supplier_bill_backfill_2026-12-02.mjs --apply
 */
import 'dotenv/config';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const c = new pg.Client({
  host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD,
});
await c.connect();
const audit = (action, id, table, oldRow, newRow, companyId) => c.query(
  `INSERT INTO audit_logs (user_id, module_name, action_type, reference_id, reference_type, old_data_json, new_data_json, company_id)
   VALUES (NULL, 'finance', $1, $2, $3, $4, $5, $6) RETURNING id`,
  [action, String(id), table, oldRow ? JSON.stringify(oldRow) : null, newRow ? JSON.stringify(newRow) : null, companyId ?? null]);
const one = async (sql, p) => (await c.query(sql, p)).rows[0];
const ymd = (v) => (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  : String(v).slice(0, 10));
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };

try {
  await c.query('BEGIN');
  const { rows: assets } = await c.query(
    `SELECT fa.*, je.id AS je_id, je.entry_number, je.created_by AS je_by, jl.credit AS ap_credit
       FROM fixed_assets fa
       JOIN journal_entries je ON je.reference_type = 'fixed_asset' AND je.reference_id = fa.id::text
            AND je.entry_type = 'AssetPurchase' AND je.status = 'posted' AND je.deleted_at IS NULL
       JOIN journal_lines jl ON jl.entry_id = je.id AND jl.account_code = '2001' AND jl.credit > 0
      WHERE fa.bill_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.journal_entry_id = je.id AND b.deleted_at IS NULL)`);
  console.log(`${assets.length} credit-purchased asset(s) without a bill`);

  for (const a of assets) {
    const vendorName = String(a.vendor || '').trim() || `Supplier for ${a.asset_code}`;
    let party = await one(
      `SELECT id, name, payment_terms FROM parties WHERE LOWER(TRIM(name)) = LOWER($1) AND deleted_at IS NULL
          AND (company_id = $2 OR company_id IS NULL) ORDER BY (party_type = 'Supplier') DESC LIMIT 1`, [vendorName, a.company_id]);
    if (!party) {
      const { n } = await one(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace(party_code, '\\D', '', 'g'), '')::int), 0) + 1 AS n
           FROM parties WHERE party_code ~ '^SUPP-\\d+$'`);
      party = await one(
        `INSERT INTO parties (party_code, party_type, name, payment_terms, is_active, company_id, notes)
         VALUES ($1, 'Supplier', $2, 30, true, $3, $4) RETURNING id, name, payment_terms`,
        [`SUPP-${String(n).padStart(3, '0')}`, vendorName, a.company_id,
         `Created 02 Dec 26 for the supplier bill of fixed asset ${a.asset_code}.`]);
      await audit('CREATE', party.id, 'parties', null, party, a.company_id);
      console.log(`  + supplier ${party.name}`);
    }
    const cost = Number(a.ap_credit);
    const date = ymd(a.purchase_date);
    const terms = Number.isInteger(party.payment_terms) ? party.payment_terms : 30;
    let number = String(a.invoice_number || '').trim() || a.asset_code;
    const clash = await one(`SELECT 1 AS x FROM bills WHERE LOWER(bill_number) = LOWER($1) AND company_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL`, [number, a.company_id]);
    if (clash) number = `${number}/${a.asset_code}`;
    const bill = await one(
      `INSERT INTO bills
         (bill_number, party_name, supplier_id, bill_date, due_date, amount, subtotal, tax_amount, total_amount,
          paid_amount, balance, net_payable, status, approval_status, approved_by, approved_at, journal_entry_id,
          created_by, company_id, payment_terms, reference, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$6,0,$6,0,$6,$6,'approved','Approved',$7,NOW(),$8,$7,$9,$10,$11,$12)
       RETURNING *`,
      [number, party.name, party.id, date, addDays(date, terms), cost, a.je_by, a.je_id, a.company_id, terms, a.asset_code,
       `Raised from Fixed Assets — ${a.name} (${a.asset_code}). Backfilled 02 Dec 26: its journal is asset purchase voucher ${a.entry_number}.`]);
    await c.query(`INSERT INTO bill_items (bill_id, description, quantity, unit_price, tax_rate, amount) VALUES ($1,$2,1,$3,0,$3)`,
      [bill.id, `Fixed asset — ${a.name} (${a.asset_code})`, cost]);
    await audit('CREATE', bill.id, 'bills', null, bill, a.company_id);
    const old = { supplier_id: a.supplier_id, bill_id: a.bill_id, vendor: a.vendor };
    await c.query(`UPDATE fixed_assets SET supplier_id = $2, bill_id = $3, vendor = $4, updated_at = NOW() WHERE id = $1`,
      [a.id, party.id, bill.id, party.name]);
    await audit('UPDATE', a.id, 'fixed_assets', old, { supplier_id: party.id, bill_id: bill.id, vendor: party.name }, a.company_id);
    console.log(`  ${a.asset_code}: bill ${bill.bill_number} ₹${cost} (journal ${a.entry_number}), due ${addDays(date, terms)}`);
  }

  if (APPLY) { await c.query('COMMIT'); console.log('APPLIED'); }
  else { await c.query('ROLLBACK'); console.log('dry run — rolled back (pass --apply)'); }
} catch (e) {
  await c.query('ROLLBACK').catch(() => {});
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally { await c.end(); }
