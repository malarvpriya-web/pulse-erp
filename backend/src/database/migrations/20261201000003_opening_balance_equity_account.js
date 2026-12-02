/**
 * 20261201000003 — 3005 Opening Balance Equity (1 Dec 26, Finance → Payments).
 *
 * A new bank account's opening balance was posted Dr 1001 / Cr 3001 on the
 * belief that 3001 was "Opening Balance Equity". In this chart 3001 is Share
 * Capital, so every opening balance inflated share capital. Openings now credit
 * 3005, a shared Equity account under 3000, which Finance clears into capital
 * or reserves once the opening trial balance is complete.
 *
 * No bank opening entry had been posted when this ran, so nothing is moved.
 *
 * receipts.bank_account_id — the bank account a customer receipt was paid
 * into. Its journal debits that account's ledger, and a book line is written
 * for reconciliation. Before, the receipt journal's debit line took a chart id
 * from the request, which no screen sent, so receipts posted with no account.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS bank_account_id INTEGER REFERENCES bank_accounts(id)`);
  await knex.raw(`
    INSERT INTO chart_of_accounts (code, name, account_type, sub_type, parent_id, is_active, description, company_id)
    SELECT '3005', 'Opening Balance Equity', 'Equity', 'opening', p.id, true,
           'Offset of opening balances (bank accounts and other ledgers) until Finance moves them to capital or reserves', NULL
      FROM (SELECT (SELECT id FROM chart_of_accounts WHERE code = '3000' LIMIT 1) AS id) p
     WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE code = '3005')
  `);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE receipts DROP COLUMN IF EXISTS bank_account_id`);
  await knex.raw(`
    DELETE FROM chart_of_accounts c
     WHERE c.code = '3005'
       AND NOT EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.account_id = c.id)
  `);
}
