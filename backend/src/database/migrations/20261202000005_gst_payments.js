/**
 * 20261202000005 — GST payments (2 Dec 26, Tax & Compliance → GST).
 *
 * GST had no payment screen: the month's tax could only leave the books
 * through a hand-made voucher. A GST payment now records, for one return
 * period (MMYYYY), what GSTR-3B says is due — the liability per head, the
 * input credit set off against it (Section 49 order) and the cash paid — with
 * the challan (CPIN) and the bank's CIN, and posts ONE journal:
 *   Dr 2012 / 2010 / 2011 output payable (the month's liability)
 *   Cr 1022 / 1020 / 1021 input credit used
 *   Cr the bank's ledger (the cash part)
 * It needs a super-admin-approved Daily Payment Request line (source_type
 * 'gst', source_id = the period). Cancelling reverses the journal and gives
 * the approval back. One live payment per company per period.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS gst_payments (
      id                  SERIAL PRIMARY KEY,
      company_id          INTEGER NOT NULL REFERENCES companies(id),
      period              VARCHAR(6) NOT NULL CHECK (period ~ '^[0-9]{6}$'),
      liability_igst      NUMERIC(14,2) NOT NULL DEFAULT 0,
      liability_cgst      NUMERIC(14,2) NOT NULL DEFAULT 0,
      liability_sgst      NUMERIC(14,2) NOT NULL DEFAULT 0,
      itc_igst            NUMERIC(14,2) NOT NULL DEFAULT 0,
      itc_cgst            NUMERIC(14,2) NOT NULL DEFAULT 0,
      itc_sgst            NUMERIC(14,2) NOT NULL DEFAULT 0,
      cash_igst           NUMERIC(14,2) NOT NULL DEFAULT 0,
      cash_cgst           NUMERIC(14,2) NOT NULL DEFAULT 0,
      cash_sgst           NUMERIC(14,2) NOT NULL DEFAULT 0,
      cash_total          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (cash_total >= 0),
      cpin                VARCHAR(20),
      cin                 VARCHAR(30),
      paid_on             DATE NOT NULL,
      bank_account_id     INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL,
      journal_entry_id    UUID REFERENCES journal_entries(id) ON DELETE SET NULL,
      payment_request_line_id INTEGER REFERENCES daily_payment_request_lines(id) ON DELETE SET NULL,
      notes               TEXT,
      created_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      cancelled_at        TIMESTAMPTZ,
      cancelled_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancel_reason       TEXT,
      reversal_journal_id UUID REFERENCES journal_entries(id) ON DELETE SET NULL
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS gst_payments_one_live_uidx ON gst_payments (company_id, period) WHERE cancelled_at IS NULL`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS gst_payments`);
}
