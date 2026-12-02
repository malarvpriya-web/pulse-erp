/**
 * 20261202000002 — payments.bank_account_id (2 Dec 26, Finance → Payables).
 *
 * A supplier payment now names the bank account it left from (the journal's
 * credit side is that account's ledger, and a bank book line is written for
 * reconciliation). The payment row had nowhere to keep it, so a bill's payment
 * history could not say which account paid.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE payments DROP COLUMN IF EXISTS bank_account_id`);
}
