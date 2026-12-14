/**
 * Rate contracts (10 Dec 26) — an agreed price for one vendor + item over a
 * validity period, optionally capped by quantity.
 *
 * A PO line that names a contract (rate_contract_id) is held to it here, on
 * create, edit and amendment alike:
 *   • the contract must be ACTIVE, of this company, this vendor and this item;
 *   • today (or the order date) must fall inside valid_from..valid_to;
 *   • the line's rate is SET to the contract rate (and GST to the contract GST)
 *     — a contract that the buyer can quietly price above is not a contract;
 *   • the quantity cap, if any, counts every other live order line against it.
 * A line without a contract is untouched.
 */
export class RateContractError extends Error {
  constructor(status, message, code = 'RATE_CONTRACT') { super(message); this.status = status; this.code = code; }
}

const LIVE_PO = `('draft','approved','sent','partial','received','invoiced','completed','closed')`;

/** Quantity already ordered against each contract, excluding one PO (the one being edited). */
export async function contractUsage(db, contractIds, excludePoId = null) {
  if (!contractIds.length) return {};
  const { rows } = await db.query(`
    SELECT poi.rate_contract_id AS id, COALESCE(SUM(poi.quantity),0)::numeric AS qty
      FROM purchase_order_items poi
      JOIN purchase_orders po ON po.id = poi.po_id AND po.deleted_at IS NULL AND po.status IN ${LIVE_PO}
     WHERE poi.rate_contract_id = ANY($1::int[]) AND ($2::int IS NULL OR poi.po_id <> $2)
     GROUP BY poi.rate_contract_id`, [contractIds, excludePoId]);
  return Object.fromEntries(rows.map(r => [r.id, Number(r.qty)]));
}

/**
 * Mutates `lines` in place (rate, tax_rate, tax_amount, total_amount, taxable)
 * for every line carrying rate_contract_id. Throws RateContractError.
 */
export async function applyRateContracts(db, { companyId, vendorId, lines, orderDate = null, excludePoId = null }) {
  const ids = [...new Set(lines.map(l => l.rate_contract_id).filter(Boolean).map(Number))];
  if (!ids.length) return lines;
  const { rows } = await db.query(`
    SELECT * FROM rate_contracts
     WHERE id = ANY($1::int[]) AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [ids, companyId ?? null]);
  const byId = Object.fromEntries(rows.map(r => [r.id, r]));
  const used = await contractUsage(db, ids, excludePoId);
  const day = (orderDate ? new Date(orderDate) : new Date()).toISOString().slice(0, 10);
  const wanted = {};
  for (const l of lines) {
    if (!l.rate_contract_id) continue;
    const rc = byId[Number(l.rate_contract_id)];
    if (!rc) throw new RateContractError(404, 'A line refers to a rate contract that does not exist.');
    if (rc.status !== 'active') throw new RateContractError(409, `Rate contract ${rc.contract_number} is ${rc.status}, not active.`);
    if (Number(rc.vendor_id) !== Number(vendorId)) throw new RateContractError(409, `Rate contract ${rc.contract_number} belongs to a different vendor.`);
    if (Number(rc.item_id) !== Number(l.item_id)) throw new RateContractError(409, `Rate contract ${rc.contract_number} is for a different item.`);
    const from = new Date(rc.valid_from).toISOString().slice(0, 10);
    const to = new Date(rc.valid_to).toISOString().slice(0, 10);
    if (day < from || day > to) throw new RateContractError(409, `Rate contract ${rc.contract_number} is valid ${from} to ${to} only.`);
    wanted[rc.id] = (wanted[rc.id] || 0) + Number(l.quantity || 0);
    const rate = Number(rc.rate); const taxRate = Number(rc.tax_rate);
    const taxable = Number(l.quantity) * rate;
    const tax = taxable * taxRate / 100;
    Object.assign(l, {
      rate, tax_rate: taxRate, taxable,
      tax_amount: Number(tax.toFixed(2)), total_amount: Number((taxable + tax).toFixed(2)),
      rate_contract_id: rc.id,
    });
  }
  for (const [id, qty] of Object.entries(wanted)) {
    const rc = byId[id];
    if (rc.max_qty != null && (used[id] || 0) + qty > Number(rc.max_qty)) {
      const left = Math.max(0, Number(rc.max_qty) - (used[id] || 0));
      throw new RateContractError(409, `Rate contract ${rc.contract_number} has ${left} left of its ${Number(rc.max_qty)} cap; this order asks for ${qty}.`, 'RATE_CONTRACT_CAP');
    }
  }
  return lines;
}

export default { applyRateContracts, contractUsage, RateContractError };
