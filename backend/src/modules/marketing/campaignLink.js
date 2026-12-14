/**
 * campaignLink.js — the ONE rule for which campaign a revenue record belongs to.
 *
 * The campaign travels down the chain (3 Dec 26):
 *   lead → opportunity → quotation → sales order
 * Each step either names a campaign explicitly (picked on its form) or inherits
 * it from the record it was created from. An explicit id is accepted only if the
 * campaign belongs to the caller's company — a foreign key alone would let a
 * crafted id tag another tenant's campaign.
 *
 * Returns an integer campaign id or null. `db` is a pool or a transaction client.
 */
export async function resolveCampaignId(db, companyId, {
  campaign_id, lead_id, opportunity_id, quotation_id,
} = {}) {
  if (campaign_id !== undefined && campaign_id !== null && campaign_id !== '') {
    const { rows } = await db.query(
      `SELECT id FROM marketing_campaigns WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [parseInt(campaign_id, 10) || null, companyId ?? null]);
    if (!rows.length) {
      const err = new Error('Campaign not found');
      err.status = 400; err.statusCode = 400;
      throw err;
    }
    return rows[0].id;
  }
  const from = async (sql, id) => {
    if (id === undefined || id === null || id === '') return null;
    const { rows } = await db.query(sql, [id]);
    return rows[0]?.campaign_id ?? null;
  };
  return (await from('SELECT campaign_id FROM quotations    WHERE id = $1', quotation_id))
      ?? (await from('SELECT campaign_id FROM opportunities WHERE id = $1', opportunity_id))
      ?? (await from('SELECT campaign_id FROM leads         WHERE id = $1', lead_id))
      ?? null;
}
