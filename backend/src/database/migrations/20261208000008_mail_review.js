/**
 * 20261208000008 — Mail Review (8 Dec 26).
 *
 * Owner: "I want to see what a company e-mail ID sends and receives, whenever I
 * need — company addresses only, and only I (super admin) can see it."
 * Mail is on Google Workspace, so the normal connection is ONE company-level
 * Google service account with domain-wide delegation (Gmail read-only) — no
 * employee passwords, and nobody can stop the copying by changing theirs.
 * A per-address IMAP login is kept as a fallback for non-Google mail.
 *
 * Mail is copied continuously in the background, so an e-mail deleted later is
 * still here. Kept apart from CRM: not filed on customer records, not visible to
 * anyone but super admin (route allowRoles('super_admin'), page in
 * SUPER_ADMIN_ONLY_PAGES), and every look is recorded in mail_review_access_log.
 *
 *   mail_review_settings   one row per company: Google service-account key (encrypted), domain
 *   mail_review_accounts   each company address being archived
 *   mail_review_messages   the archived e-mails (received + sent), one row per message per address
 *   mail_review_access_log who opened / searched / added / removed what, and when
 */
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS mail_review_settings (
      company_id        INTEGER PRIMARY KEY,
      google_key_enc    TEXT,
      google_client_email VARCHAR(254),
      google_domain     VARCHAR(253),
      updated_by        INTEGER,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS mail_review_accounts (
      id              SERIAL PRIMARY KEY,
      company_id      INTEGER NOT NULL,
      address         VARCHAR(254) NOT NULL,
      person_name     VARCHAR(160),
      employee_id     INTEGER,
      method          VARCHAR(10) NOT NULL DEFAULT 'google' CHECK (method IN ('google','imap')),
      imap_host       VARCHAR(253),
      imap_port       INTEGER DEFAULT 993,
      imap_secure     BOOLEAN DEFAULT true,
      username        VARCHAR(254),
      password_enc    TEXT,
      first_sync_days INTEGER NOT NULL DEFAULT 90 CHECK (first_sync_days BETWEEN 1 AND 3650),
      is_active       BOOLEAN NOT NULL DEFAULT true,
      sync_cursor     JSONB NOT NULL DEFAULT '{}'::jsonb,
      last_synced_at  TIMESTAMPTZ,
      last_error      TEXT,
      created_by      INTEGER,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_at      TIMESTAMPTZ
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_mail_review_account
                    ON mail_review_accounts (company_id, LOWER(address)) WHERE deleted_at IS NULL`);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS mail_review_messages (
      id               BIGSERIAL PRIMARY KEY,
      company_id       INTEGER NOT NULL,
      account_id       INTEGER NOT NULL REFERENCES mail_review_accounts(id) ON DELETE CASCADE,
      provider_id      VARCHAR(200) NOT NULL,
      message_id       TEXT,
      thread_id        VARCHAR(200),
      direction        VARCHAR(10) NOT NULL CHECK (direction IN ('received','sent')),
      from_email       VARCHAR(254),
      from_name        VARCHAR(200),
      to_emails        JSONB NOT NULL DEFAULT '[]'::jsonb,
      cc_emails        JSONB NOT NULL DEFAULT '[]'::jsonb,
      bcc_emails       JSONB NOT NULL DEFAULT '[]'::jsonb,
      subject          TEXT,
      snippet          TEXT,
      body_html        TEXT,
      body_text        TEXT,
      attachment_names JSONB NOT NULL DEFAULT '[]'::jsonb,
      mail_date        TIMESTAMPTZ,
      archived_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted_in_mailbox BOOLEAN NOT NULL DEFAULT false
    )`);
  await knex.raw(`CREATE UNIQUE INDEX IF NOT EXISTS ux_mail_review_message ON mail_review_messages (account_id, provider_id)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_mail_review_messages_date ON mail_review_messages (account_id, mail_date DESC)`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_mail_review_messages_search ON mail_review_messages
                    USING GIN (to_tsvector('simple', COALESCE(subject,'') || ' ' || COALESCE(body_text,'') || ' ' || COALESCE(from_email,'')))`);
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS mail_review_access_log (
      id          BIGSERIAL PRIMARY KEY,
      company_id  INTEGER,
      user_id     INTEGER,
      user_name   VARCHAR(200),
      account_id  INTEGER,
      message_id  BIGINT,
      action      VARCHAR(30) NOT NULL,
      detail      TEXT,
      ip          VARCHAR(64),
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_mail_review_access_log ON mail_review_access_log (company_id, created_at DESC)`);
}

export async function down(knex) {
  await knex.raw(`DROP TABLE IF EXISTS mail_review_access_log`);
  await knex.raw(`DROP TABLE IF EXISTS mail_review_messages`);
  await knex.raw(`DROP TABLE IF EXISTS mail_review_accounts`);
  await knex.raw(`DROP TABLE IF EXISTS mail_review_settings`);
}
