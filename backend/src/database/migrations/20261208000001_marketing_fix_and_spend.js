/**
 * 20261208000001 — Marketing fix-all + features (8 Dec 26).
 *
 * Backup of every value changed or dropped here:
 *   backend/backups/marketing_cleanup_2026-12-08.json
 *
 * 1. Campaign spend from Finance. A supplier bill can name the campaign it was
 *    spent on (bills.campaign_id). A campaign's spend = its approved bills
 *    (ex-GST) + "other spend" typed on the campaign (marketing_campaigns.spent,
 *    for costs that never pass through a supplier bill).
 * 2. Priority: tasks and target accounts held 'Low' / 'Medium' / 'High' /
 *    'Critical' while the pages filter and colour on lower case, so the
 *    priority filter matched nothing. Lower-cased, 'critical' kept as a real
 *    level, and a CHECK stops the drift.
 * 3. Timesheet entries whose task belongs to a DIFFERENT campaign than the
 *    entry (2 sample rows) now point at the entry campaign's task. The server
 *    refuses the mismatch from now on.
 * 4. Old duplicate campaign columns dropped. Nothing reads them:
 *    campaign_name (= name), campaign_type (= type), channel (= type),
 *    leads_generated (a stale typed count — actual_leads is counted from
 *    enquiries by trigger leads_campaign_count).
 * 5. Journeys enrol by themselves: a sequence whose trigger stage is an
 *    enquiry status enrols every enquiry (with an e-mail) of that company that
 *    is created in, or moves to, that status — once per sequence. A trigger
 *    covers every path that writes leads.status (form, CSV import, convert).
 */
export async function up(knex) {
  // 1 — spend from Finance
  await knex.raw(`ALTER TABLE bills ADD COLUMN IF NOT EXISTS campaign_id INTEGER
    REFERENCES marketing_campaigns(id) ON DELETE SET NULL`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_bills_campaign ON bills(campaign_id) WHERE campaign_id IS NOT NULL`);

  // 2 — one priority vocabulary
  for (const t of ['marketing_tasks', 'marketing_pursuit_list']) {
    await knex.raw(`UPDATE ${t} SET priority = LOWER(TRIM(priority)) WHERE priority IS NOT NULL`);
    await knex.raw(`UPDATE ${t} SET priority = 'medium'
      WHERE priority IS NULL OR priority NOT IN ('low','medium','high','critical')`);
    await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_priority_chk`);
    await knex.raw(`ALTER TABLE ${t} ADD CONSTRAINT ${t}_priority_chk
      CHECK (priority IN ('low','medium','high','critical'))`);
  }

  // 3 — a timesheet's task belongs to the timesheet's campaign
  await knex.raw(`
    UPDATE marketing_timesheets mts
       SET task_id = (SELECT mt2.id FROM marketing_tasks mt2
                       WHERE mt2.campaign_id = mts.campaign_id
                       ORDER BY mt2.created_at LIMIT 1)
      FROM marketing_tasks mt
     WHERE mt.id = mts.task_id
       AND mts.campaign_id IS NOT NULL
       AND mt.campaign_id IS DISTINCT FROM mts.campaign_id`);

  // 4 — dead duplicate columns
  for (const c of ['campaign_name', 'campaign_type', 'channel', 'leads_generated']) {
    await knex.raw(`ALTER TABLE marketing_campaigns DROP COLUMN IF EXISTS ${c}`);
  }

  // 5 — journeys enrol by enquiry status
  await knex.raw(`
    CREATE OR REPLACE FUNCTION journey_auto_enrol() RETURNS trigger AS $$
    BEGIN
      IF NEW.deleted_at IS NULL
         AND COALESCE(TRIM(NEW.email), '') <> ''
         AND NEW.status IS NOT NULL
         AND (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status) THEN
        INSERT INTO sequence_enrollments (sequence_id, lead_id, company_id, email, next_send_at)
        SELECT s.id, NEW.id, NEW.company_id, NEW.email, NOW()
          FROM email_sequences s
         WHERE s.is_active
           AND s.company_id IS NOT DISTINCT FROM NEW.company_id
           AND LOWER(TRIM(s.trigger_stage)) = LOWER(TRIM(NEW.status))
           AND NOT EXISTS (SELECT 1 FROM sequence_enrollments e
                            WHERE e.sequence_id = s.id AND e.lead_id = NEW.id);
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql`);
  await knex.raw(`DROP TRIGGER IF EXISTS trg_journey_auto_enrol ON leads`);
  await knex.raw(`CREATE TRIGGER trg_journey_auto_enrol
    AFTER INSERT OR UPDATE OF status ON leads
    FOR EACH ROW EXECUTE FUNCTION journey_auto_enrol()`);
}

export async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_journey_auto_enrol ON leads`);
  await knex.raw(`DROP FUNCTION IF EXISTS journey_auto_enrol()`);
  await knex.raw(`ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS campaign_name VARCHAR(255)`);
  await knex.raw(`ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS campaign_type VARCHAR(100)`);
  await knex.raw(`ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS channel VARCHAR(100)`);
  await knex.raw(`ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS leads_generated INTEGER DEFAULT 0`);
  for (const t of ['marketing_tasks', 'marketing_pursuit_list']) {
    await knex.raw(`ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_priority_chk`);
  }
  await knex.raw(`DROP INDEX IF EXISTS idx_bills_campaign`);
  await knex.raw(`ALTER TABLE bills DROP COLUMN IF EXISTS campaign_id`);
}
