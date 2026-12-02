/**
 * 20261127000003 — saved signatures (27 Nov 26).
 *
 * Owner: "when I log in — employee, production engineer, super admin, HR —
 * I should create a signature and store it; when someone asks me to sign I
 * open the file, check it, click insert and send. I don't want to sign every
 * time."
 *
 * One row per login. The signature and initials (typed name or a PNG/JPG data
 * URL) are stored ENCRYPTED (AES-256-GCM, ENCRYPTION_KEY — the same helper as
 * integration credentials) in payload_enc; nothing readable sits in the table.
 * Using it to sign always needs the login password again (signatures.routes.js
 * POST /:id/sign-as-me), so an unlocked desk is not enough to sign as someone.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS user_signatures (
      id             SERIAL PRIMARY KEY,
      user_id        INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      company_id     INTEGER,
      signature_type VARCHAR(10) NOT NULL CHECK (signature_type IN ('typed','drawn','uploaded')),
      initials_type  VARCHAR(10) CHECK (initials_type IN ('typed','drawn','uploaded')),
      payload_enc    TEXT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS user_signatures;`);
}
