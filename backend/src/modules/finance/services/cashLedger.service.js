/**
 * cashLedger.service.js — which ledger account money in a bank account sits in,
 * and one way to post a two-line cash journal (01 Dec 26).
 *
 * Before this, every cash posting hard-coded its own pair: receipts used
 * whatever chart id the request carried (the screen sent none, so the lines had
 * no account), invoice mark-paid / gateway receipts used 1001/1002 with no
 * company on the entry, bank opening balances used 1001 / 3001 (Share Capital),
 * and PDC clearing posted nothing. All of them now resolve the bank side here:
 *
 *   1. the company's Finance-APPROVED payment mapping for that bank account
 *      (the same ledger batch processing pays from), else
 *   2. 1001 Cash & Bank, the shared default.
 *
 * Posting goes through journalRepo (balanced lines, open period, lock date) and
 * is idempotent on (reference_type, reference_id): a retry posts nothing.
 */
import journalRepo from '../repositories/journal.repository.js';
import { getPaymentGlMapping } from './paymentGlMapping.service.js';

export const CASH_DEFAULT_CODE = '1001';
// Accounts Receivable is 1010 — the account invoices debit (invoice.service.js),
// credit notes and forex use. It was '1002', which the default chart defines as
// a BANK account, so every receipt and invoice mark-paid credited a bank ledger
// (or, on the older live chart, a second unused "Accounts Receivable") and the
// receivable never came down (Finance review, 2 Dec 26).
export const AR_CODE = '1010';
export const AP_CODE = '2001';
export const BANK_CHARGES_CODE = '5030';
export const OPENING_EQUITY_CODE = '3005';

/** A chart account usable by this company: its own row first, else the shared chart. */
export async function accountByCode(client, code, companyId) {
  const { rows: [a] } = await client.query(
    `SELECT id, code, name FROM chart_of_accounts
      WHERE code = $1 AND is_active = true AND (company_id = $2 OR company_id IS NULL)
      ORDER BY (company_id IS NULL) LIMIT 1`, [code, companyId ?? null]);
  return a || null;
}

/**
 * The ledger account of one of the company's bank accounts — the approved
 * mapping's, else 1001. A bank account of another company is refused.
 * @returns {Promise<{id:string, code:string, name:string, source:'mapping'|'default'}>}
 */
export async function resolveCashLedger(client, companyId, bankAccountId = null) {
  if (bankAccountId != null && bankAccountId !== '') {
    if (!/^\d+$/.test(String(bankAccountId))) throw Object.assign(new Error('Bank account not found'), { status: 422 });
    const { rows: [ba] } = await client.query(
      `SELECT id FROM bank_accounts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`,
      [bankAccountId, companyId ?? null]);
    if (!ba) throw Object.assign(new Error('The bank account is not a bank account of this company'), { status: 422 });
    if (companyId != null) {
      const mapping = await getPaymentGlMapping(companyId, client);
      const led = mapping.status === 'approved' ? mapping.bankLedgers?.[String(bankAccountId)] : null;
      if (led?.id) return { id: led.id, code: led.code, name: led.name, source: 'mapping' };
    }
  }
  const def = await accountByCode(client, CASH_DEFAULT_CODE, companyId);
  if (!def) throw Object.assign(new Error(`Account ${CASH_DEFAULT_CODE} (Cash & Bank) is missing from the chart of accounts`), { status: 422 });
  return { ...def, source: 'default' };
}

/** Accounts payable: the approved mapping's payable account, else 2001. */
export async function resolvePayable(client, companyId) {
  if (companyId != null) {
    const mapping = await getPaymentGlMapping(companyId, client);
    if (mapping.status === 'approved' && mapping.payable?.id) return mapping.payable;
  }
  const ap = await accountByCode(client, AP_CODE, companyId);
  if (!ap) throw Object.assign(new Error(`Account ${AP_CODE} (Accounts Payable) is missing from the chart of accounts`), { status: 422 });
  return ap;
}

/**
 * Post Dr `debit` / Cr `credit` for `amount`, once per (referenceType, referenceId).
 * `debit` / `credit` are chart rows ({ id }) or codes.
 * @returns {Promise<{ journal_entry_id: string, entry_number?: string, skipped?: boolean }>}
 */
export async function postTwoLine(client, {
  companyId, date, entryType, referenceType, referenceId, description,
  debit, credit, amount, userId = null,
}) {
  const amt = Math.round((parseFloat(amount) || 0) * 100) / 100;
  if (!(amt > 0)) return { skipped: true, reason: 'zero amount' };

  const { rows: [existing] } = await client.query(
    `SELECT id FROM journal_entries WHERE reference_type = $1 AND reference_id = $2
        AND ($3::int IS NULL OR company_id = $3) LIMIT 1`,
    [referenceType, String(referenceId), companyId ?? null]);
  if (existing) return { skipped: true, reason: 'already_posted', journal_entry_id: existing.id };

  const acct = async (a) => (typeof a === 'string' ? accountByCode(client, a, companyId) : a);
  const dr = await acct(debit);
  const cr = await acct(credit);
  if (!dr?.id || !cr?.id) throw Object.assign(new Error('A ledger account for this posting is missing from the chart of accounts'), { status: 422 });

  const entryNumber = await journalRepo.getNextEntryNumber(client);
  const entry = await journalRepo.createEntry(client, {
    entry_number: entryNumber,
    entry_date: date,
    entry_type: entryType,
    reference_type: referenceType,
    reference_id: String(referenceId),
    description,
    created_by: userId,
    company_id: companyId ?? null,
  });
  await journalRepo.createLine(client, { journal_entry_id: entry.id, account_id: dr.id, description, debit: amt, credit: 0, company_id: companyId ?? null });
  await journalRepo.createLine(client, { journal_entry_id: entry.id, account_id: cr.id, description, debit: 0, credit: amt, company_id: companyId ?? null });
  const posted = await journalRepo.postEntry(client, entry.id);
  return { journal_entry_id: posted.id, entry_number: entryNumber };
}

/**
 * The bank-side book line that reconciliation matches against. 'Credit' =
 * money in, 'Debit' = money out (see bankAccount.repository autoMatch).
 */
export async function recordBankLine(client, { bankAccountId, date, direction, amount, reference, description, journalEntryId }) {
  if (!bankAccountId) return null;
  const { rows: [acct] } = await client.query(`SELECT current_balance FROM bank_accounts WHERE id = $1 FOR UPDATE`, [bankAccountId]);
  if (!acct) return null;
  const amt = parseFloat(amount);
  const after = parseFloat(acct.current_balance || 0) + (direction === 'Credit' ? amt : -amt);
  const { rows: [t] } = await client.query(
    `INSERT INTO bank_transactions (bank_account_id, transaction_date, transaction_type, amount, balance_after, reference_number, description, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [bankAccountId, date, direction, amt, after, reference || null, description || null, journalEntryId || null]);
  await client.query(`UPDATE bank_accounts SET current_balance = $1, updated_at = NOW() WHERE id = $2`, [after, bankAccountId]);
  return t;
}
