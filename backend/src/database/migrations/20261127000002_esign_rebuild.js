/**
 * 20261127000002 — e-Signatures rebuild (27 Nov 26).
 *
 * Audit of 26 Nov 26: every e-sign row was SEED/TEST junk, statuses were free
 * text ('active'), records could not be linked (linked_entity_type was never
 * sent, and offer ids are UUIDs that do not fit an INTEGER), ownership was
 * stored as an employee id but checked against the login id, and the Document
 * Vault threw away the file whenever Google Drive was not configured.
 *
 *  1. Junk wiped (owner 26 Nov 26: "delete the junk data, including the 5
 *     active webhooks"). Only rows named SEED / TEST or pointing at
 *     example.invalid are removed — nothing a person made.
 *  2. document_signings
 *       · status CHECK: pending (draft) | sent | signed | declined | revoked | expired
 *         (revoked used to be stored as declined, told apart by its reason)
 *       · linked_entity_id → TEXT so a UUID (offer) or an integer both fit
 *       · created_by_user_id — the LOGIN that raised it (created_by is the
 *         employee, NULL for super admin)
 *       · signing_mode default 'parallel'
 *       · letter_type — for joining letters, which letter (appointment …)
 *  3. signature_signers: CC rows never sign, so they are not counted.
 *  4. document_master.local_file_path — the file itself when Drive is not used.
 *  5. offer_letters.esign_signed_at — the candidate signed the letter.
 *  6. Zoho Sign removed (owner 26 Nov 26): its stored credentials are deleted.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
export async function up(knex) {
  // ── 1. junk ────────────────────────────────────────────────────────────────
  await knex.raw(`
    DELETE FROM esign_webhook_deliveries
     WHERE webhook_id IN (SELECT id FROM esign_webhooks WHERE url ILIKE '%example.invalid%');
    DELETE FROM esign_webhooks WHERE url ILIKE '%example.invalid%';

    UPDATE document_master SET signing_id = NULL
     WHERE signing_id IN (SELECT id FROM document_signings
                           WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%');
    DELETE FROM document_master WHERE file_name ILIKE 'SEED-%' OR uploaded_by_name ILIKE 'SEED %';

    DELETE FROM signature_attachments
     WHERE file_name ILIKE 'SEED-%'
        OR signing_id IN (SELECT id FROM document_signings
                           WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%');
    DELETE FROM signature_audit_log
     WHERE signing_id IN (SELECT id FROM document_signings
                           WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%');
    DELETE FROM signature_fields
     WHERE label ILIKE 'SEED %'
        OR signing_id IN (SELECT id FROM document_signings
                           WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%');
    DELETE FROM signature_signers
     WHERE signer_name ILIKE 'SEED %'
        OR signing_id IN (SELECT id FROM document_signings
                           WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%');
    DELETE FROM document_signings WHERE title ILIKE 'SEED %' OR title ILIKE 'TEST %' OR title ILIKE 'TEST —%';
    UPDATE signature_templates SET deleted_at = NOW() WHERE name ILIKE 'SEED %' AND deleted_at IS NULL;
    DELETE FROM generated_documents WHERE template_id IN (SELECT id FROM document_templates WHERE name ILIKE 'SEED %');
    DELETE FROM document_templates WHERE name ILIKE 'SEED %';
  `);

  // ── 2. document_signings ───────────────────────────────────────────────────
  await knex.raw(`
    UPDATE document_signings SET status = 'revoked'
     WHERE status = 'declined' AND declined_reason = 'Revoked by sender';
    UPDATE document_signings SET status = 'pending'
     WHERE status IS NULL OR status NOT IN ('pending','sent','signed','declined','revoked','expired');

    ALTER TABLE document_signings DROP CONSTRAINT IF EXISTS document_signings_status_check;
    ALTER TABLE document_signings ADD CONSTRAINT document_signings_status_check
      CHECK (status IN ('pending','sent','signed','declined','revoked','expired'));
    ALTER TABLE document_signings ALTER COLUMN status SET DEFAULT 'pending';

    ALTER TABLE document_signings ALTER COLUMN linked_entity_id TYPE TEXT USING linked_entity_id::text;
    ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER;
    ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS letter_type VARCHAR(40);
    ALTER TABLE document_signings ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
    ALTER TABLE document_signings ALTER COLUMN signing_mode SET DEFAULT 'parallel';
    UPDATE document_signings SET signing_mode = 'parallel' WHERE signing_mode IS NULL OR signing_mode = 'single';

    UPDATE document_signings s SET created_by_user_id = u.id
      FROM users u WHERE s.created_by_user_id IS NULL AND s.created_by IS NOT NULL AND u.employee_id = s.created_by;

    CREATE INDEX IF NOT EXISTS idx_document_signings_link
      ON document_signings (company_id, linked_entity_type, linked_entity_id);
    CREATE INDEX IF NOT EXISTS idx_signature_signers_email ON signature_signers (LOWER(signer_email));
  `);

  // ── 4. Vault local copy ────────────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE document_master ADD COLUMN IF NOT EXISTS local_file_path TEXT;
    ALTER TABLE document_master ADD COLUMN IF NOT EXISTS title VARCHAR(255);
    ALTER TABLE document_master ADD COLUMN IF NOT EXISTS reject_reason TEXT;
  `);

  // ── 5. offer signed ────────────────────────────────────────────────────────
  await knex.raw(`ALTER TABLE offer_letters ADD COLUMN IF NOT EXISTS esign_signed_at TIMESTAMPTZ;`);

  // ── 6. Zoho Sign credentials ───────────────────────────────────────────────
  await knex.raw(`
    DO $$ BEGIN
      IF to_regclass('public.company_integrations') IS NOT NULL THEN
        DELETE FROM company_integrations WHERE integration_key IN ('zoho-sign','zoho_sign');
      END IF;
    END $$;
  `);
}

export async function down(knex) {
  await knex.raw(`
    ALTER TABLE document_signings DROP CONSTRAINT IF EXISTS document_signings_status_check;
    ALTER TABLE offer_letters DROP COLUMN IF EXISTS esign_signed_at;
    ALTER TABLE document_master DROP COLUMN IF EXISTS local_file_path;
    ALTER TABLE document_master DROP COLUMN IF EXISTS title;
    ALTER TABLE document_master DROP COLUMN IF EXISTS reject_reason;
    ALTER TABLE document_signings DROP COLUMN IF EXISTS created_by_user_id;
    ALTER TABLE document_signings DROP COLUMN IF EXISTS letter_type;
    ALTER TABLE document_signings DROP COLUMN IF EXISTS revoked_at;
  `);
}
