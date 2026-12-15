/**
 * Freight and ordering charges recorded per PO line (14 Dec 26).
 *
 * Total cost of ownership is per component: freight and ordering cost differ
 * from one component to the next, so the buyer enters them on the line being
 * bought. They are COST records for TCO and landed cost — they do not change
 * the PO's goods value, GST or total payable (three-way match is untouched).
 *
 * Blank stays NULL ("not recorded"); a typed 0 is a real "nothing charged".
 */

const CHARGE_KEYS = ['freight_amount', 'ordering_charges'];

function money(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

/**
 * Read the two charges from a raw line. Returns `{ freight_amount,
 * ordering_charges, charges_given }` — `charges_given` says the caller sent the
 * keys at all, so an amendment from an older client does not wipe them.
 * Throws a 400-shaped error on a negative or non-numeric value.
 */
export function lineCharges(raw = {}) {
  const out = { charges_given: CHARGE_KEYS.some(k => Object.prototype.hasOwnProperty.call(raw, k)) };
  for (const k of CHARGE_KEYS) {
    const v = money(raw[k]);
    if (Number.isNaN(v) || (v != null && v < 0)) {
      const e = new Error(`${k === 'freight_amount' ? 'Freight' : 'Ordering charges'} must be a number of zero or more.`);
      e.status = 400; e.code = 'BAD_LINE_CHARGE';
      throw e;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Keep purchase_orders.freight_amount equal to the sum of its lines' freight
 * once any line records one. A PO with no line freight keeps its header as is.
 */
export async function syncPoHeaderFreight(client, poId) {
  await client.query(
    `UPDATE purchase_orders po
        SET freight_amount = s.freight
       FROM (SELECT SUM(freight_amount) AS freight, COUNT(freight_amount) AS n
               FROM purchase_order_items WHERE po_id = $1) s
      WHERE po.id = $1 AND s.n > 0`,
    [poId]);
}
