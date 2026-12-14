/**
 * 20261203000008 — campaign lead counts come from the enquiries (3 Dec 26).
 *
 * marketing_campaigns.actual_leads was a number typed on the campaign form;
 * every Marketing KPI (Dashboard, Campaign Analytics, cost per lead, ROI) read
 * it. Now that an enquiry carries campaign_id (20261203000006), the column is
 * kept in step by a trigger on `leads`: insert, delete, a change of campaign,
 * and a soft delete/restore all recount the campaigns involved. Every existing
 * reader stays correct without a query change, and the form no longer edits it.
 *
 * web_lead_forms.campaign_id: a website form can be tied to a campaign, so web
 * enquiries arrive already attributed.
 */
export async function up(knex) {
  await knex.raw(`ALTER TABLE web_lead_forms ADD COLUMN IF NOT EXISTS campaign_id INTEGER
    REFERENCES marketing_campaigns(id) ON DELETE SET NULL`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION recount_campaign_leads(p_campaign INTEGER) RETURNS void AS $fn$
    BEGIN
      IF p_campaign IS NULL THEN RETURN; END IF;
      UPDATE marketing_campaigns c
         SET actual_leads = (SELECT COUNT(*) FROM leads l
                              WHERE l.campaign_id = p_campaign AND l.deleted_at IS NULL)
       WHERE c.id = p_campaign;
    END $fn$ LANGUAGE plpgsql`);

  await knex.raw(`
    CREATE OR REPLACE FUNCTION trg_leads_campaign_count() RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP IN ('UPDATE','DELETE') THEN PERFORM recount_campaign_leads(OLD.campaign_id); END IF;
      IF TG_OP IN ('INSERT','UPDATE') AND (TG_OP = 'INSERT' OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
            OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) THEN
        PERFORM recount_campaign_leads(NEW.campaign_id);
      END IF;
      RETURN NULL;
    END $fn$ LANGUAGE plpgsql`);

  await knex.raw(`DROP TRIGGER IF EXISTS leads_campaign_count ON leads`);
  await knex.raw(`CREATE TRIGGER leads_campaign_count
    AFTER INSERT OR DELETE OR UPDATE OF campaign_id, deleted_at ON leads
    FOR EACH ROW EXECUTE FUNCTION trg_leads_campaign_count()`);

  // One-time recount: the typed figures are replaced by the real ones.
  await knex.raw(`UPDATE marketing_campaigns c SET actual_leads =
    (SELECT COUNT(*) FROM leads l WHERE l.campaign_id = c.id AND l.deleted_at IS NULL)`);
  await knex.raw(`COMMENT ON COLUMN marketing_campaigns.actual_leads IS
    'Maintained by trigger leads_campaign_count from leads.campaign_id (3 Dec 26). Never typed.'`);
}

export async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS leads_campaign_count ON leads`);
  await knex.raw(`DROP FUNCTION IF EXISTS trg_leads_campaign_count()`);
  await knex.raw(`DROP FUNCTION IF EXISTS recount_campaign_leads(INTEGER)`);
  await knex.raw(`ALTER TABLE web_lead_forms DROP COLUMN IF EXISTS campaign_id`);
}
