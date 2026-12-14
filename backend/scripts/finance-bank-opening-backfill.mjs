/**
 * finance-bank-opening-backfill.mjs — post the opening balance of every bank
 * account created before 1 Dec 26 (Finance review, 2 Dec 26; owner approved).
 *
 * Since 1 Dec 26 POST /finance/bank-accounts posts a new account's opening
 * balance to the books (bank ledger Dr / 3005 Opening Balance Equity Cr). Older
 * accounts never got that entry, so the books showed Cash & Bank at −₹5,000
 * while the bank held money. This posts the same entry, through the same
 * helper (cashLedger.postTwoLine → posting guards), dated the account's
 * creation date. Idempotent: an account with an opening journal is skipped.
 *
 *   node scripts/finance-bank-opening-backfill.mjs            # dry run
 *   node scripts/finance-bank-opening-backfill.mjs --apply
 */
import pool from '../src/config/db.js';
import { resolveCashLedger, accountByCode, postTwoLine, OPENING_EQUITY_CODE } from '../src/modules/finance/services/cashLedger.service.js';

const apply = process.argv.includes('--apply');
const { rows } = await pool.query(
  `SELECT ba.id, ba.company_id, ba.account_name, ba.opening_balance, to_char(ba.created_at, 'YYYY-MM-DD') AS opened
     FROM bank_accounts ba
    WHERE ba.deleted_at IS NULL AND COALESCE(ba.opening_balance, 0) <> 0
      AND NOT EXISTS (SELECT 1 FROM journal_entries je
                       WHERE je.reference_type = 'bank_account' AND je.reference_id = ba.id::text AND je.deleted_at IS NULL)`);
for (const ba of rows) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const bank = await resolveCashLedger(client, ba.company_id, ba.id);
    const equity = await accountByCode(client, OPENING_EQUITY_CODE, ba.company_id);
    const amt = Number(ba.opening_balance);
    const r = await postTwoLine(client, {
      companyId: ba.company_id, date: ba.opened, entryType: 'OpeningBalance',
      referenceType: 'bank_account', referenceId: ba.id,
      description: `Opening balance — ${ba.account_name}`,
      debit: amt > 0 ? bank : equity, credit: amt > 0 ? equity : bank, amount: Math.abs(amt),
    });
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    console.log(`${apply ? 'posted' : 'would post'} ${ba.account_name}: ${amt} on ${ba.opened} → ${bank.code}`, r.skipped ? r : '');
  } catch (e) {
    await client.query('ROLLBACK');
    console.log(`FAILED ${ba.account_name}: ${e.message}`);
  } finally { client.release(); }
}
if (!rows.length) console.log('Nothing to post.');
await pool.end();
