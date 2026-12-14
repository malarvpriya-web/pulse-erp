/**
 * 20261203000006 — Marketing → CRM → Sales: one campaign thread, one Won/Lost (3 Dec 26, owner).
 *
 * 1. CAMPAIGN ATTRIBUTION. `leads` had no campaign column at all, so no enquiry
 *    could say which campaign produced it; campaign "leads" and ROI were whatever
 *    was typed on the campaign form, and sales_orders.campaign_id (FK present)
 *    was never written — 0 of 34 orders. The campaign now travels:
 *        lead.campaign_id → opportunity.campaign_id → quotation.campaign_id
 *        → sales_order.campaign_id
 *    Campaign lead counts are computed from leads from now on.
 *
 * 2. ENQUIRIES DO NOT WIN OR LOSE — OPPORTUNITIES DO. Enquiries carried Won /
 *    Lost / Negotiation (8 of 22), a second outcome beside the opportunity's.
 *    Owner decision: an enquiry is New / Contacted / Qualified / Unqualified /
 *    Shelved / Converted.
 *      - an enquiry that already has a live opportunity  → Converted
 *      - Won / Negotiation                               → Qualified
 *      - Lost                                            → Unqualified
 *    Prior values are kept in backups/crm_sales_dedupe_2026-12-03.json.
 *
 * The runner is a pg shim: placeholders are $n, never ?.
 */
const LEAD_STATUSES = ['New', 'Contacted', 'Qualified', 'Unqualified', 'Shelved', 'Converted'];

export async function up(knex) {
  for (const t of ['leads', 'opportunities', 'quotations']) {
    await knex.raw(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS campaign_id INTEGER
      REFERENCES marketing_campaigns(id) ON DELETE SET NULL`);
    await knex.raw(`CREATE INDEX IF NOT EXISTS idx_${t}_campaign_id ON ${t}(campaign_id) WHERE campaign_id IS NOT NULL`);
  }
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_sales_orders_campaign_id ON sales_orders(campaign_id) WHERE campaign_id IS NOT NULL`);
  await knex.raw(`COMMENT ON COLUMN leads.campaign_id IS
    'Campaign that produced this enquiry (3 Dec 26). Carried to the opportunity, quotation and sales order; campaign lead counts are computed from it.'`);

  await knex.raw(`UPDATE leads l SET status = 'Converted', updated_at = NOW()
     WHERE l.deleted_at IS NULL AND LOWER(COALESCE(l.status,'')) <> 'converted'
       AND EXISTS (SELECT 1 FROM opportunities o WHERE o.lead_id = l.id AND o.deleted_at IS NULL)`);
  await knex.raw(`UPDATE leads SET status = 'Converted' WHERE LOWER(status) = 'converted' AND status <> 'Converted'`);
  await knex.raw(`UPDATE leads SET status = 'Qualified',   updated_at = NOW() WHERE LOWER(status) IN ('won','negotiation')`);
  await knex.raw(`UPDATE leads SET status = 'Unqualified', updated_at = NOW() WHERE LOWER(status) = 'lost'`);

  // crm_settings.lead_statuses is text[]; the configured list now matches the six above.
  await knex.raw(`UPDATE crm_settings SET lead_statuses = $1::text[]`, [LEAD_STATUSES]);
}

export async function down(knex) {
  for (const t of ['leads', 'opportunities', 'quotations']) {
    await knex.raw(`ALTER TABLE ${t} DROP COLUMN IF EXISTS campaign_id`);
  }
  // Lead statuses are restored from backups/crm_sales_dedupe_2026-12-03.json, not here.
}
