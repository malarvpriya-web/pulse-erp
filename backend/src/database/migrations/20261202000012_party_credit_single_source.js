/**
 * 20261202000012 — one credit limit per customer (2 Dec 26, owner decision).
 *
 * A customer's credit lived in three places that disagreed:
 *   parties.credit_limit          — Customers & Suppliers; the invoice gate read it
 *   customer_credit_settings      — Sales → Credit Control wrote and read it
 *   credit_limits                 — the quotation → order gates and /credit-check
 *                                   read it (seed rows whose customer_name did not
 *                                   even match the party, e.g. "Cobalt Energy" on
 *                                   Epsilon Tech's party)
 * e.g. Epsilon Tech: ₹3,00,000 on the party, ₹2,75,000 and ON HOLD in credit_limits.
 *
 * The owner chose the party's limit as the only one. This migration:
 *   1. gives the party the credit hold it lacked (credit_hold, reason, when, who);
 *   2. makes "no limit" NULL instead of 0, so 0 can mean a real cash-only limit
 *      (the rule Credit Control already used). Every 0 today is the column
 *      default — nobody set it — so 0 → NULL changes no decision;
 *   3. marks the two other tables retired. Their rows are left as they were
 *      (owner: no clean-up now); no code reads or writes them any more, and
 *      none of their values are copied — the party's figures are the truth.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE parties
    ADD COLUMN IF NOT EXISTS credit_hold        BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS credit_hold_reason TEXT,
    ADD COLUMN IF NOT EXISTS credit_hold_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS credit_hold_by     INTEGER`);
  await knex.raw(`ALTER TABLE parties ALTER COLUMN credit_limit DROP DEFAULT`);
  await knex.raw(`UPDATE parties SET credit_limit = NULL WHERE credit_limit = 0`);
  await knex.raw(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_parties_credit_limit_nonneg') THEN
      ALTER TABLE parties ADD CONSTRAINT chk_parties_credit_limit_nonneg CHECK (credit_limit IS NULL OR credit_limit >= 0);
    END IF; END $$`);
  await knex.raw(`COMMENT ON COLUMN parties.credit_limit IS
    'The ONLY customer credit limit (2 Dec 26). NULL = no limit; 0 = cash only. Read through finance/services/partyCredit.service.js.'`);
  await knex.raw(`COMMENT ON TABLE customer_credit_settings IS
    'RETIRED 2 Dec 26 — credit limit, terms and hold live on parties (credit_limit, payment_terms, credit_hold). Not read or written by the application.'`);
  await knex.raw(`COMMENT ON TABLE credit_limits IS
    'RETIRED 2 Dec 26 — credit limit, terms and hold live on parties (credit_limit, payment_terms, credit_hold). Not read or written by the application.'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE parties DROP CONSTRAINT IF EXISTS chk_parties_credit_limit_nonneg`);
  await knex.raw(`UPDATE parties SET credit_limit = 0 WHERE credit_limit IS NULL`);
  await knex.raw(`ALTER TABLE parties ALTER COLUMN credit_limit SET DEFAULT 0`);
  await knex.raw(`ALTER TABLE parties DROP COLUMN IF EXISTS credit_hold, DROP COLUMN IF EXISTS credit_hold_reason,
    DROP COLUMN IF EXISTS credit_hold_at, DROP COLUMN IF EXISTS credit_hold_by`);
  await knex.raw(`COMMENT ON TABLE customer_credit_settings IS NULL`);
  await knex.raw(`COMMENT ON TABLE credit_limits IS NULL`);
}
