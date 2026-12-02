/**
 * Approved Vendor List gate (Procurement Settings → "Enforce AVL").
 *
 * 30 Nov 26 audit: the toggle existed, was never saved and never read. Now,
 * when it is on, an order may only buy an item from a vendor that the item's
 * AVL approves (status 'approved', inside valid_from / valid_to).
 *
 * An item with NO AVL entries at all is not blocked: the list is the source
 * list for the items someone has qualified suppliers for. Blocking every item
 * the day the switch is turned on would stop all buying, and the message for
 * an item that does have a list tells the buyer exactly what to fix.
 *
 * @returns {null | { status: number, body: object }}
 */
export async function assertAvl(db, { companyId, vendorId, itemIds, enforce }) {
  if (!enforce || !vendorId) return null;
  const ids = [...new Set((itemIds || []).filter(x => x != null).map(Number))];
  if (!ids.length) return null;
  const { rows } = await db.query(
    `SELECT ii.id, COALESCE(ii.item_code || ' — ', '') || ii.item_name AS label,
            COUNT(avl.id) AS entries,
            BOOL_OR(avl.vendor_id = $2 AND avl.status = 'approved'
                    AND (avl.valid_from IS NULL OR avl.valid_from <= CURRENT_DATE)
                    AND (avl.valid_to   IS NULL OR avl.valid_to   >= CURRENT_DATE)) AS ok,
            BOOL_OR(avl.vendor_id = $2 AND avl.status = 'blocked') AS blocked,
            BOOL_OR(avl.vendor_id = $2 AND avl.status = 'approved' AND avl.valid_to < CURRENT_DATE) AS expired
       FROM inventory_items ii
       LEFT JOIN approved_vendor_list avl ON avl.item_id = ii.id AND ($1::int IS NULL OR avl.company_id = $1)
      WHERE ii.id = ANY($3::int[])
      GROUP BY ii.id, ii.item_code, ii.item_name`,
    [companyId ?? null, vendorId, ids]);
  const bad = rows.filter(r => Number(r.entries) > 0 && !r.ok);
  if (!bad.length) return null;
  const why = (r) => r.blocked ? 'blocked for this vendor' : r.expired ? "this vendor's approval has expired" : 'this vendor is not on its approved list';
  return {
    status: 422,
    body: {
      code: 'AVL_NOT_APPROVED',
      error: `Approved Vendor List: ${bad.map(r => `${r.label} (${why(r)})`).join('; ')}. Choose an approved vendor, or approve this one in Vendor Center → Approved Vendors.`,
      items: bad.map(r => r.id),
    },
  };
}
