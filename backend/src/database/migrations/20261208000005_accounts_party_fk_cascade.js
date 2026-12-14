/**
 * 20261208000005 — accounts.party_id: ON DELETE SET NULL → CASCADE (8 Dec 26).
 *
 * accounts.party_id is NOT NULL (an account is the CRM profile of a customer),
 * yet its FK said ON DELETE SET NULL — the two contradict each other, so a
 * party with a CRM account could not be hard-deleted at all ("null value in
 * column party_id"). Since 20261208000004 every customer party has its account
 * (trg_party_keeps_account), which surfaced it in test sweeps.
 *
 * The app never hard-deletes a party (Finance soft-deletes; merges retire with
 * deleted_at). CASCADE states the real relation: the profile goes with the
 * customer. An account that still has contacts, deals or other CRM records is
 * protected by THOSE tables' own foreign keys, so nothing with history is lost.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_party_id_fkey`);
  await knex.raw(`ALTER TABLE accounts ADD CONSTRAINT accounts_party_id_fkey
                    FOREIGN KEY (party_id) REFERENCES parties(id) ON DELETE CASCADE`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_party_id_fkey`);
  await knex.raw(`ALTER TABLE accounts ADD CONSTRAINT accounts_party_id_fkey
                    FOREIGN KEY (party_id) REFERENCES parties(id) ON DELETE SET NULL`);
}
