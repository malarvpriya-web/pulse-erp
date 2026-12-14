// backend/src/modules/production/bomItems.js
//
// Linking BOM rows to the item master. Until 12 Dec 26 BOM Builder and the CSV
// import saved components (and the finished product) as typed text only:
// component_id / product_id stayed NULL, so MRP, material reservation and
// backflush — which all work by item id — could not see the stock at all.
//
// resolveItem(): a picked id wins (checked against the company); otherwise a
// typed name links only when it matches exactly ONE active item by code or
// name. Ambiguous or unknown text stays unlinked rather than guessed.

export async function resolveItem(db, companyId, { id = null, name = null } = {}) {
  const pid = Number.parseInt(id, 10);
  if (Number.isInteger(pid) && pid > 0) {
    const { rows: [it] } = await db.query(
      `SELECT id, item_code, item_name, unit_of_measure, standard_cost
         FROM inventory_items
        WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)`, [pid, companyId]);
    if (!it) throw Object.assign(new Error('That item is not in this company\'s item master'), { status: 400 });
    return it;
  }
  const text = String(name || '').trim();
  if (!text) return null;
  const { rows } = await db.query(
    `SELECT id, item_code, item_name, unit_of_measure, standard_cost
       FROM inventory_items
      WHERE (company_id = $1 OR company_id IS NULL)
        AND COALESCE(is_active, true) = true
        AND (LOWER(item_code) = LOWER($2) OR LOWER(item_name) = LOWER($2))
      LIMIT 2`, [companyId, text]);
  return rows.length === 1 ? rows[0] : null;
}
