/**
 * 20261208000004 — CRM module fix-all (8 Dec 26, owner: "remove the duplicates,
 * fix the bugs, add the missing features").
 *
 * 1. ONE customer list. A customer is one Finance party; the CRM account is its
 *    sales profile (customerIdentity.service.js: ONE CUSTOMER → ONE party → ONE
 *    account). 18 of 27 Finance customers — the ones holding the sales orders —
 *    had no account, so CRM → Accounts did not list them while Customer 360
 *    did. Backfilled here, and a trigger keeps it so: every Customer / Both
 *    party gets its account, and a rename follows.
 * 2. leads.account_id — an enquiry can name an existing customer instead of
 *    typing the name again (backfilled from the converted deal, else by name).
 * 3. Activity vocab: seed types Standard / Routine / Primary / General are not
 *    types the form offers (editing one silently changed it) → call /
 *    follow_up / meeting / note. Status 'active' → 'planned' (the form now has
 *    planned / completed / cancelled).
 * 4. Health alerts: the same overdue alert had been raised 9 times for three
 *    customers. Keep the newest open one; the recalculation now also closes
 *    alerts whose condition no longer holds.
 * 5. Proposals get a screen: atomic numbers (TP-0001 / CP-0001; COUNT+1 reused
 *    numbers after a delete), a status vocabulary (seed 'active' → draft),
 *    'rejected', the customer taken from the opportunity, and
 *    commercial_proposals.quotation_id so one proposal raises one quotation.
 * 6. CRM Email sends through the company mail server (Settings → Integrations
 *    → SMTP) — no personal mailbox to connect. Status draft / scheduled / sent /
 *    failed / received, scheduled_at, send_error, sent_by, and crm_account_id
 *    (crm_emails.account_id is the MAILBOX, which the health engine had been
 *    reading as the customer).
 */
export async function up(knex) {
  // ── 1. every customer party has its CRM account ─────────────────────────
  await knex.raw(`
    INSERT INTO accounts (name, phone, website, industry, account_type, status, company_id, party_id)
    SELECT DISTINCT ON (p.company_id, crm_norm_name(p.name))
           p.name, p.phone, p.website, p.industry, 'Customer', 'Active', p.company_id, p.id
      FROM parties p
     WHERE p.deleted_at IS NULL
       AND p.party_type IN ('Customer', 'Both')
       AND COALESCE(p.is_active, true)
       AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.party_id = p.id AND a.deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM accounts a
                        WHERE a.deleted_at IS NULL
                          AND a.company_id IS NOT DISTINCT FROM p.company_id
                          AND crm_norm_name(a.name) = crm_norm_name(p.name))
     ORDER BY p.company_id, crm_norm_name(p.name), p.created_at`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION crm_party_keeps_account() RETURNS trigger AS $$
    BEGIN
      IF NEW.deleted_at IS NULL AND NEW.party_type IN ('Customer', 'Both')
         AND NOT EXISTS (SELECT 1 FROM accounts WHERE party_id = NEW.id AND deleted_at IS NULL) THEN
        BEGIN
          INSERT INTO accounts (name, phone, website, industry, account_type, status, company_id, party_id)
          VALUES (NEW.name, NEW.phone, NEW.website, NEW.industry, 'Customer', 'Active', NEW.company_id, NEW.id);
        EXCEPTION WHEN unique_violation THEN
          NULL;  -- an account under the same name already exists; never block a Finance write
        END;
      END IF;
      IF TG_OP = 'UPDATE' AND NEW.name IS DISTINCT FROM OLD.name THEN
        BEGIN
          UPDATE accounts SET name = NEW.name, updated_at = NOW()
           WHERE party_id = NEW.id AND deleted_at IS NULL;
        EXCEPTION WHEN unique_violation THEN
          NULL;
        END;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_party_keeps_account ON parties`);
  await knex.raw(`
    CREATE TRIGGER trg_party_keeps_account
      AFTER INSERT OR UPDATE OF party_type, name, deleted_at ON parties
      FOR EACH ROW EXECUTE FUNCTION crm_party_keeps_account()`);

  // ── 2. enquiry → existing customer ──────────────────────────────────────
  await knex.raw(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_leads_account ON leads (account_id) WHERE account_id IS NOT NULL`);
  await knex.raw(`
    UPDATE leads l SET account_id = o.account_id
      FROM opportunities o
     WHERE o.lead_id = l.id AND o.deleted_at IS NULL AND o.account_id IS NOT NULL AND l.account_id IS NULL`);
  await knex.raw(`
    UPDATE leads l SET account_id = a.id
      FROM accounts a
     WHERE l.account_id IS NULL AND a.deleted_at IS NULL
       AND a.company_id IS NOT DISTINCT FROM l.company_id
       AND crm_norm_name(a.name) = crm_norm_name(l.company_name)`);

  // ── 3. activity vocabulary ──────────────────────────────────────────────
  await knex.raw(`
    UPDATE crm_activities SET activity_type = CASE activity_type
        WHEN 'Standard' THEN 'call' WHEN 'Routine' THEN 'follow_up'
        WHEN 'Primary'  THEN 'meeting' WHEN 'General' THEN 'note' END
     WHERE activity_type IN ('Standard', 'Routine', 'Primary', 'General')`);
  await knex.raw(`UPDATE crm_activities SET status = 'planned' WHERE status = 'active'`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_crm_activities_followup
                    ON crm_activities (company_id, next_followup_date)
                    WHERE deleted_at IS NULL AND next_followup_date IS NOT NULL`);

  // ── 4. repeated health alerts ───────────────────────────────────────────
  await knex.raw(`
    UPDATE customer_health_alerts a
       SET is_resolved = true, resolved_at = NOW()
     WHERE COALESCE(a.is_resolved, false) = false
       AND EXISTS (SELECT 1 FROM customer_health_alerts b
                    WHERE COALESCE(b.is_resolved, false) = false
                      AND b.customer_id = a.customer_id
                      AND b.alert_type = a.alert_type
                      AND b.company_id IS NOT DISTINCT FROM a.company_id
                      AND b.id > a.id)`);

  // ── 5. proposals ────────────────────────────────────────────────────────
  await knex.raw(`CREATE SEQUENCE IF NOT EXISTS seq_tp`);
  await knex.raw(`CREATE SEQUENCE IF NOT EXISTS seq_cp`);
  for (const t of ['technical_proposals', 'commercial_proposals']) {
    await knex.raw(`UPDATE ${t} SET status = 'draft' WHERE status IS NULL OR status NOT IN ('draft','submitted','approved','rejected','revised')`);
    await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_status_chk`);
    await knex.raw(`ALTER TABLE ${t} ADD CONSTRAINT ${t}_status_chk CHECK (status IN ('draft','submitted','approved','rejected','revised'))`);
    await knex.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS reject_reason TEXT`);
    await knex.raw(`
      UPDATE ${t} x SET account_id = o.account_id
        FROM opportunities o
       WHERE o.id = x.opportunity_id AND x.account_id IS NULL AND o.account_id IS NOT NULL`);
  }
  await knex.raw(`ALTER TABLE commercial_proposals ADD COLUMN IF NOT EXISTS quotation_id INTEGER REFERENCES quotations(id) ON DELETE SET NULL`);

  // ── 6. CRM Email ────────────────────────────────────────────────────────
  await knex.raw(`
    ALTER TABLE crm_emails
      ADD COLUMN IF NOT EXISTS scheduled_at   TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS send_error     TEXT,
      ADD COLUMN IF NOT EXISTS sent_by        INTEGER,
      ADD COLUMN IF NOT EXISTS created_at     TIMESTAMPTZ DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS crm_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL`);
  await knex.raw(`UPDATE crm_emails SET is_draft = false, status = 'received',
                         received_at = COALESCE(received_at, sent_at)
                   WHERE direction = 'inbound' AND (status IS NULL OR status NOT IN ('received'))`);
  await knex.raw(`UPDATE crm_emails SET status = CASE
                         WHEN is_draft THEN 'draft'
                         WHEN sent_at IS NOT NULL THEN 'sent'
                         ELSE 'failed' END
                   WHERE direction = 'outbound'
                     AND (status IS NULL OR status NOT IN ('draft','scheduled','sent','failed'))`);
  // The customer behind each e-mail, from whichever record it names.
  await knex.raw(`
    UPDATE crm_emails e SET crm_account_id = COALESCE(
        (SELECT o.account_id FROM opportunities o WHERE o.id = e.opportunity_id AND o.deleted_at IS NULL),
        (SELECT c.account_id FROM contacts c WHERE c.id = e.contact_id AND c.deleted_at IS NULL),
        (SELECT l.account_id FROM leads l WHERE l.id = e.lead_id))
     WHERE e.crm_account_id IS NULL`);
  await knex.raw(`ALTER TABLE crm_emails DROP CONSTRAINT IF EXISTS crm_emails_status_chk`);
  await knex.raw(`ALTER TABLE crm_emails ADD CONSTRAINT crm_emails_status_chk
                    CHECK (status IN ('draft','scheduled','sent','failed','received'))`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_crm_emails_scheduled ON crm_emails (scheduled_at) WHERE status = 'scheduled'`);
}

export async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_party_keeps_account ON parties`);
  await knex.raw(`DROP FUNCTION IF EXISTS crm_party_keeps_account()`);
  await knex.raw(`ALTER TABLE crm_emails DROP CONSTRAINT IF EXISTS crm_emails_status_chk`);
  for (const t of ['technical_proposals', 'commercial_proposals']) {
    await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_status_chk`);
  }
}
