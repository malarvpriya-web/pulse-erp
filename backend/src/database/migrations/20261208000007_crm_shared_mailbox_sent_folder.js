/**
 * 20261208000007 — shared mailboxes also read the Sent folder (8 Dec 26, owner: "yes").
 *
 * E-mails the team sends AS sales@ / info@ from Outlook or Gmail never passed
 * through Pulse, so CRM showed the customer's side only. Each shared mailbox can
 * now read its Sent folder too (read_sent, default on). Only customer-related
 * mail is kept (to a known contact / enquiry / customer, or a reply in a
 * customer thread); a copy of an e-mail Pulse itself sent is not stored twice.
 *
 *   sent_folder        blank = found automatically (the folder the server marks \Sent)
 *   sent_last_uid / sent_uid_validity   where the Sent reader stopped
 */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE crm_shared_mailboxes
      ADD COLUMN IF NOT EXISTS read_sent         BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS sent_folder       VARCHAR(120),
      ADD COLUMN IF NOT EXISTS sent_last_uid     BIGINT,
      ADD COLUMN IF NOT EXISTS sent_uid_validity BIGINT,
      ADD COLUMN IF NOT EXISTS sent_read         INTEGER NOT NULL DEFAULT 0`);
}

export async function down(knex) {
  await knex.raw(`ALTER TABLE crm_shared_mailboxes DROP COLUMN IF EXISTS read_sent, DROP COLUMN IF EXISTS sent_folder,
                    DROP COLUMN IF EXISTS sent_last_uid, DROP COLUMN IF EXISTS sent_uid_validity, DROP COLUMN IF EXISTS sent_read`);
}
