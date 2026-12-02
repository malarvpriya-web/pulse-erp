/**
 * 20261202000001 — Finance → Payables fixes (2 Dec 26).
 *
 * bills
 *   · rejection_reason / payment_terms / reference — the screen asked for all
 *     three and the insert dropped them (the reject reason only reached the
 *     audit log, so the person fixing a rejected bill never saw why).
 *   · balance is what the SUPPLIER is owed: net of TDS. It was total_amount,
 *     so a TDS bill paid in full (net) never reached 'paid' and AP overstated
 *     the payable by the TDS — which belongs to the government (2020–2024).
 *
 * debit_notes
 *   · journal_entry_id was INTEGER; journal_entries.id is UUID, so issuing a
 *     debit note could never record its journal.
 *   · party_id was INTEGER and pointed at nothing; suppliers are parties
 *     (UUID), the same key bills.supplier_id uses.
 *   · bill_adjusted — how much of the note was taken off the original bill's
 *     balance, so cancelling it puts back exactly that.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
  await knex.raw(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS payment_terms INTEGER`);
  await knex.raw(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS reference VARCHAR(120)`);

  await knex.raw(`
    UPDATE bills
       SET balance = GREATEST(COALESCE(net_payable, total_amount) - COALESCE(paid_amount, 0), 0),
           updated_at = NOW()
     WHERE deleted_at IS NULL
       AND COALESCE(tds_amount, 0) > 0
       AND balance IS DISTINCT FROM GREATEST(COALESCE(net_payable, total_amount) - COALESCE(paid_amount, 0), 0)`);

  const { rows: [jt] } = await knex.raw(`
    SELECT data_type FROM information_schema.columns
     WHERE table_name = 'debit_notes' AND column_name = 'journal_entry_id'`);
  if (jt && jt.data_type !== 'uuid') {
    await knex.raw(`ALTER TABLE debit_notes ALTER COLUMN journal_entry_id TYPE UUID USING NULL`);
  }
  const { rows: [pt] } = await knex.raw(`
    SELECT data_type FROM information_schema.columns
     WHERE table_name = 'debit_notes' AND column_name = 'party_id'`);
  if (pt && pt.data_type !== 'uuid') {
    await knex.raw(`ALTER TABLE debit_notes ALTER COLUMN party_id TYPE UUID USING NULL`);
  }
  await knex.raw(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'debit_notes_party_id_fkey') THEN
        ALTER TABLE debit_notes ADD CONSTRAINT debit_notes_party_id_fkey
          FOREIGN KEY (party_id) REFERENCES parties(id) ON DELETE SET NULL;
      END IF;
    END $$`);
  await knex.raw(`ALTER TABLE debit_notes ADD COLUMN IF NOT EXISTS bill_adjusted NUMERIC(15,2) NOT NULL DEFAULT 0`);
  await knex.raw(`ALTER TABLE debit_notes ADD COLUMN IF NOT EXISTS reversal_journal_id UUID`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE debit_notes DROP COLUMN IF EXISTS reversal_journal_id`);
  await knex.raw(`ALTER TABLE debit_notes DROP COLUMN IF EXISTS bill_adjusted`);
  await knex.raw(`ALTER TABLE debit_notes DROP CONSTRAINT IF EXISTS debit_notes_party_id_fkey`);
  await knex.raw(`ALTER TABLE bills DROP COLUMN IF EXISTS reference`);
  await knex.raw(`ALTER TABLE bills DROP COLUMN IF EXISTS payment_terms`);
  await knex.raw(`ALTER TABLE bills DROP COLUMN IF EXISTS rejection_reason`);
}
