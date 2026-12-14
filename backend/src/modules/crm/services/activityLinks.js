/**
 * The linked records of one activity (crm_activities) — shared by CRM →
 * Activities and Sales → Calendar (9 Dec 26: the calendar wrote account /
 * opportunity ids unchecked). Every id must belong to the caller's company;
 * with no customer chosen it is taken from the deal, then the contact, then
 * the enquiry, so the activity counts on Customer 360.
 */
/** Check every linked record belongs to the company and work out the customer. */
export async function resolveActivityLinks(db, cid, b) {
  const out = {};
  const one = async (sql, id, label) => {
    if (id === undefined) return undefined;
    if (id === null || id === '') return null;
    const { rows } = await db.query(sql, [id, cid]);
    if (!rows[0]) throw Object.assign(new Error(`${label} not found`), { statusCode: 400 });
    return rows[0];
  };
  const lead = await one(`SELECT id, account_id FROM leads WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.lead_id, 'Enquiry');
  const opp  = await one(`SELECT id, account_id FROM opportunities WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.opportunity_id, 'Opportunity');
  const con  = await one(`SELECT c.id, c.account_id FROM contacts c LEFT JOIN accounts a ON a.id=c.account_id
                           WHERE c.id=$1 AND c.deleted_at IS NULL AND ($2::int IS NULL OR c.company_id=$2 OR a.company_id=$2)`, b.contact_id, 'Contact');
  const acc  = await one(`SELECT id FROM accounts WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id=$2)`, b.account_id, 'Customer');
  if (lead !== undefined) out.lead_id = lead?.id ?? null;
  if (opp  !== undefined) out.opportunity_id = opp?.id ?? null;
  if (con  !== undefined) out.contact_id = con?.id ?? null;
  if (acc  !== undefined) out.account_id = acc?.id ?? null;
  // No customer chosen → take it from the deal, the contact, then the enquiry.
  if (b.account_id === undefined || b.account_id === null || b.account_id === '') {
    const derived = opp?.account_id ?? con?.account_id ?? lead?.account_id ?? null;
    if (derived) out.account_id = derived;
  }
  return out;
}
