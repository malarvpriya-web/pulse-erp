/**
 * 20261208000006 — CRM shared mailboxes (8 Dec 26, owner: "build the shared
 * mailbox" — company addresses only: info@, sales@, enquiry@, never personal mail).
 *
 * crm_shared_mailboxes: one row per company address Pulse reads over IMAP.
 *   purpose   'enquiries' | 'sales' | 'general' (label for people)
 *   new_sender_action  what to do with mail from someone we do not know:
 *                      'review' (wait in CRM Email → To review) or
 *                      'enquiry' (create a New enquiry automatically)
 *   is_reply_to        the address CRM e-mails ask customers to reply to,
 *                      so replies come back into Pulse (one per company)
 *   password           encrypted with the integrations key (integrationConfig.encrypt)
 *   last_uid / uid_validity  where the reader stopped, so nothing is read twice
 *
 * crm_emails gains mailbox_id, review_status ('to_review' | 'filed' | 'ignored'
 * | 'enquiry_created'), from_name, in_reply_to, and a unique key on
 * (mailbox_id, message_id) so a message is stored once however often it is read.
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS crm_shared_mailboxes (
      id                SERIAL PRIMARY KEY,
      company_id        INTEGER NOT NULL,
      address           VARCHAR(254) NOT NULL,
      label             VARCHAR(80),
      purpose           VARCHAR(20) NOT NULL DEFAULT 'general'
                          CHECK (purpose IN ('enquiries','sales','general')),
      new_sender_action VARCHAR(10) NOT NULL DEFAULT 'review'
                          CHECK (new_sender_action IN ('review','enquiry')),
      is_reply_to       BOOLEAN NOT NULL DEFAULT false,
      imap_host         VARCHAR(253) NOT NULL,
      imap_port         INTEGER NOT NULL DEFAULT 993 CHECK (imap_port BETWEEN 1 AND 65535),
      imap_secure       BOOLEAN NOT NULL DEFAULT true,
      username          VARCHAR(254) NOT NULL,
      password_enc      TEXT,
      folder            VARCHAR(120) NOT NULL DEFAULT 'INBOX',
      first_sync_days   INTEGER NOT NULL DEFAULT 30 CHECK (first_sync_days BETWEEN 1 AND 365),
      is_active         BOOLEAN NOT NULL DEFAULT true,
      last_uid          BIGINT,
      uid_validity      BIGINT,
      last_synced_at    TIMESTAMPTZ,
      last_error        TEXT,
      messages_read     INTEGER NOT NULL DEFAULT 0,
      created_by        INTEGER,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at        TIMESTAMPTZ
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_shared_mailbox_address
                    ON crm_shared_mailboxes (company_id, LOWER(address)) WHERE deleted_at IS NULL`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_shared_mailbox_reply_to
                    ON crm_shared_mailboxes (company_id) WHERE is_reply_to AND deleted_at IS NULL`);

  await knex.raw(`
    ALTER TABLE crm_emails
      ADD COLUMN IF NOT EXISTS mailbox_id    INTEGER REFERENCES crm_shared_mailboxes(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS review_status VARCHAR(20),
      ADD COLUMN IF NOT EXISTS from_name     VARCHAR(200),
      ADD COLUMN IF NOT EXISTS in_reply_to   TEXT`);
  await knex.raw(`ALTER TABLE crm_emails DROP CONSTRAINT IF EXISTS crm_emails_review_status_chk`);
  await knex.raw(`ALTER TABLE crm_emails ADD CONSTRAINT crm_emails_review_status_chk
                    CHECK (review_status IS NULL OR review_status IN ('to_review','filed','ignored','enquiry_created'))`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_emails_mailbox_message
                    ON crm_emails (mailbox_id, message_id) WHERE mailbox_id IS NOT NULL AND message_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_crm_emails_message_id ON crm_emails (message_id) WHERE message_id IS NOT NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_crm_emails_review ON crm_emails (company_id, review_status) WHERE review_status = 'to_review'`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE crm_emails DROP CONSTRAINT IF EXISTS crm_emails_review_status_chk`);
  await knex.raw(`DROP INDEX IF EXISTS ux_crm_emails_mailbox_message`);
  await knex.raw(`ALTER TABLE crm_emails DROP COLUMN IF EXISTS mailbox_id, DROP COLUMN IF EXISTS review_status,
                    DROP COLUMN IF EXISTS from_name, DROP COLUMN IF EXISTS in_reply_to`);
  await knex.raw(`DROP TABLE IF EXISTS crm_shared_mailboxes`);
}
