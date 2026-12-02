/**
 * 20261202000004 — Daily Payment Request (2 Dec 26, Finance).
 *
 * Owner's rule: every day Finance lists what it wants to pay — supplier bills,
 * expense claims, advances, loans, salary, F&F, stipends, TDS/TCS, PF/ESI/PT/LWF,
 * GST and anything else — each with a reason and an amount, and the super admin
 * (management) approves line by line. Nothing is paid unless its line is
 * approved: every pay endpoint calls dailyPaymentRequest.service consumeApproval().
 *
 *   daily_payment_requests        one per company per day
 *   daily_payment_request_lines   one per thing to pay; source_type + source_id
 *                                 name the record the pay endpoint will pay
 *                                 (NULL source_id for GST / other, paid through
 *                                 a payment voucher that names the line)
 *
 * Line life: draft → pending (submitted) → approved | rejected; approved → paid
 * (paid_amount reaches approved_amount) or cancelled (withdrawn / revoked).
 *
 * journal_entries / pdc_register carry the line a manual payment voucher or an
 * issued cheque pays, so the approval is used once.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS daily_payment_requests (
      id             SERIAL PRIMARY KEY,
      company_id     INTEGER NOT NULL REFERENCES companies(id),
      request_number VARCHAR(30) NOT NULL,
      request_date   DATE NOT NULL,
      status         VARCHAR(20) NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'submitted', 'decided')),
      notes          TEXT,
      created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      submitted_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      submitted_at   TIMESTAMPTZ,
      decided_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at     TIMESTAMPTZ,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT daily_payment_requests_one_per_day UNIQUE (company_id, request_date)
    )`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS daily_payment_request_lines (
      id               SERIAL PRIMARY KEY,
      request_id       INTEGER NOT NULL REFERENCES daily_payment_requests(id) ON DELETE CASCADE,
      company_id       INTEGER NOT NULL REFERENCES companies(id),
      source_type      VARCHAR(30) NOT NULL,
      source_id        VARCHAR(60),
      payee_name       VARCHAR(200) NOT NULL,
      reference        VARCHAR(200),
      due_date         DATE,
      amount           NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      approved_amount  NUMERIC(14,2),
      reason           TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      status           VARCHAR(20) NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'pending', 'approved', 'rejected', 'paid', 'cancelled')),
      decision_note    TEXT,
      decided_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      decided_at       TIMESTAMPTZ,
      paid_amount      NUMERIC(14,2) NOT NULL DEFAULT 0,
      paid_at          TIMESTAMPTZ,
      paid_reference   VARCHAR(200),
      paid_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
      cancel_reason    TEXT,
      created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

  await knex.raw(`CREATE INDEX IF NOT EXISTS dprl_request_idx ON daily_payment_request_lines (request_id)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS dprl_source_idx ON daily_payment_request_lines (company_id, source_type, source_id, status)`);
  // One live line per record (a part-paid bill gets a new line once its last one is paid or cancelled).
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS dprl_one_live_line_uidx
        ON daily_payment_request_lines (company_id, source_type, source_id)
     WHERE source_id IS NOT NULL AND status IN ('draft', 'pending', 'approved')`);

  await knex.raw(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS payment_request_line_id INTEGER REFERENCES daily_payment_request_lines(id) ON DELETE SET NULL`);
  await knex.raw(`ALTER TABLE pdc_register   ADD COLUMN IF NOT EXISTS payment_request_line_id INTEGER REFERENCES daily_payment_request_lines(id) ON DELETE SET NULL`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE pdc_register   DROP COLUMN IF EXISTS payment_request_line_id`);
  await knex.raw(`ALTER TABLE journal_entries DROP COLUMN IF EXISTS payment_request_line_id`);
  await knex.raw(`DROP TABLE IF EXISTS daily_payment_request_lines`);
  await knex.raw(`DROP TABLE IF EXISTS daily_payment_requests`);
}
