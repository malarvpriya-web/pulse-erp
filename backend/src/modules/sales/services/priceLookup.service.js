/**
 * priceLookup.service.js — the ONE rule for "what does this customer pay for
 * this item" (7 Dec 26). Used by quotation lines and by Pricing Engine → Compute.
 *
 * Which price list:
 *   1. an active list valid today that names the customer (price_lists.customer_ids
 *      holds party UUIDs — the customer ids quotations and orders use), newest first;
 *   2. otherwise the active default list valid today.
 * Which line on it: the item's id, else its item code, else its name (case-
 * insensitive) — price lists created before items were picked from inventory
 * carry free-text ids.
 *
 * Returns null when no list prices the item; the caller then keeps whatever
 * price was typed. Nothing here is a guess.
 *
 * Promotions (9 Dec 26): an active "seasonal" promotion (a % off) valid today,
 * under its usage limit, whose conditions match (item_ids / customer_ids /
 * min_qty — each optional) lowers the starting price: offer_price = list price
 * less the %. The best one wins. A promotion is the company's own price, so the
 * line's minimum becomes the lower of the list minimum and the offer price — a
 * promoted line never asks for minimum-price approval. bogo / bundle offers
 * need a person to apply them and are not applied here.
 */
const VALID_TODAY = `is_active = true
  AND (valid_from IS NULL OR valid_from <= CURRENT_DATE)
  AND (valid_to   IS NULL OR valid_to   >= CURRENT_DATE)`;

export async function pickPriceList(db, companyId, partyId) {
  if (partyId) {
    const { rows } = await db.query(
      `SELECT id, name FROM price_lists
        WHERE ($1::int IS NULL OR company_id = $1) AND ${VALID_TODAY}
          AND customer_ids @> jsonb_build_array($2::text)
        ORDER BY valid_from DESC NULLS LAST, id DESC LIMIT 1`, [companyId ?? null, String(partyId)]);
    if (rows[0]) return { ...rows[0], basis: 'customer' };
  }
  const { rows } = await db.query(
    `SELECT id, name FROM price_lists
      WHERE ($1::int IS NULL OR company_id = $1) AND ${VALID_TODAY} AND is_default = true
      ORDER BY id DESC LIMIT 1`, [companyId ?? null]);
  return rows[0] ? { ...rows[0], basis: 'default' } : null;
}

/**
 * @param item { item_id?, item_code?, item_name? } — any one is enough.
 * @returns { price_list_id, price_list_name, basis, list_price, min_price, uom } | null
 */
export async function priceForItem(db, companyId, partyId, item = {}) {
  const list = await pickPriceList(db, companyId, partyId);
  if (!list) return null;
  let { item_id, item_code, item_name } = item;
  if (item_id && (!item_code || !item_name)) {
    const { rows: [it] } = await db.query(
      `SELECT item_code, item_name FROM inventory_items WHERE id = $1`, [parseInt(item_id, 10) || null]);
    item_code = item_code || it?.item_code; item_name = item_name || it?.item_name;
  }
  const { rows: [li] } = await db.query(
    `SELECT base_price, min_price, uom,
            CASE WHEN item_id = $2 THEN 1 WHEN item_id = $3 THEN 2 ELSE 3 END AS rank
       FROM price_list_items
      WHERE price_list_id = $1
        AND (item_id = $2 OR item_id = $3 OR LOWER(TRIM(item_name)) = LOWER(TRIM($4)))
      ORDER BY rank LIMIT 1`,
    [list.id, item_id != null ? String(item_id) : '', item_code || '', item_name || '']);
  if (!li) return null;
  const listPrice = li.base_price != null ? Number(li.base_price) : null;
  let minPrice = li.min_price != null ? Number(li.min_price) : null;
  const promo = listPrice != null
    ? await bestPromotion(db, companyId, partyId, { item_id, item_code, qty: item.qty })
    : null;
  let offerPrice = null;
  if (promo) {
    offerPrice = Math.round(listPrice * (1 - promo.discount_pct / 100) * 100) / 100;
    if (minPrice == null || offerPrice < minPrice) minPrice = offerPrice;
  }
  return {
    price_list_id: list.id, price_list_name: list.name, basis: list.basis,
    list_price: listPrice,
    min_price: minPrice,
    uom: li.uom || null,
    promotion: promo,           // { id, name, discount_pct } | null
    offer_price: offerPrice,    // list price less the promotion, or null
  };
}

const asList = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

/** The best seasonal (% off) promotion that applies today, or null. */
export async function bestPromotion(db, companyId, partyId, { item_id, item_code, qty } = {}) {
  const { rows } = await db.query(
    `SELECT id, name, discount_value, conditions FROM promotions
      WHERE ($1::int IS NULL OR company_id = $1) AND is_active = TRUE AND LOWER(type) = 'seasonal'
        AND (valid_from IS NULL OR valid_from <= CURRENT_DATE)
        AND (valid_to   IS NULL OR valid_to   >= CURRENT_DATE)
        AND (max_usage IS NULL OR max_usage <= 0 OR COALESCE(usage_count, 0) < max_usage)
        AND discount_value > 0 AND discount_value < 100`, [companyId ?? null]);
  let best = null;
  for (const p of rows) {
    const c = p.conditions && typeof p.conditions === 'object' ? p.conditions : {};
    const items = asList(c.item_ids);
    if (items.length && !items.includes(String(item_id ?? '')) && !(item_code && items.includes(String(item_code)))) continue;
    const customers = asList(c.customer_ids);
    if (customers.length && !customers.includes(String(partyId ?? ''))) continue;
    if (c.min_qty != null && Number(qty || 0) < Number(c.min_qty)) continue;
    const pct = Number(p.discount_value);
    if (!best || pct > best.discount_pct) best = { id: p.id, name: p.name, discount_pct: pct };
  }
  return best;
}
