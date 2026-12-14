/**
 * The demand a requisition (and the PO made from it) is for: sales order,
 * production order, project. One resolver so every path that raises a
 * requisition — the form, MRP, the BOM shortage check, the production
 * shortage run — links it the same way, and the end-to-end order trace can
 * follow procurement back to the customer order.
 *
 * Fills the gaps from what is known: a production order gives its sales order
 * and project; a sales order (by id or number) gives its project. Every id is
 * held to the caller's company — a link to another company's record is
 * refused (strict) or dropped (system-raised, where a stale reference must not
 * stop the requisition being raised).
 */
export class DemandLinkError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

const intOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export async function resolveDemandLinks(client, companyId, input = {}, { strict = true } = {}) {
  let salesOrderId      = intOrNull(input.sales_order_id);
  let productionOrderId = intOrNull(input.production_order_id);
  let projectId         = intOrNull(input.project_id);
  const orderNumber     = input.order_number ? String(input.order_number).trim() : null;
  const co = companyId ?? null;

  const refuse = (msg) => { if (strict) throw new DemandLinkError(msg); return null; };

  if (productionOrderId) {
    const { rows: [po] } = await client.query(
      `SELECT id, sales_order_id, project_id FROM production_orders
        WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [productionOrderId, co]);
    if (!po) productionOrderId = refuse('Production order not found in your company');
    else {
      salesOrderId = salesOrderId ?? po.sales_order_id ?? null;
      projectId    = projectId ?? po.project_id ?? null;
    }
  }

  if (!salesOrderId && orderNumber) {
    const { rows: [so] } = await client.query(
      `SELECT id FROM sales_orders WHERE order_number = $1 AND deleted_at IS NULL
          AND ($2::int IS NULL OR company_id = $2) ORDER BY id DESC LIMIT 1`, [orderNumber, co]);
    salesOrderId = so?.id ?? null;
  }

  if (salesOrderId) {
    const { rows: [so] } = await client.query(
      `SELECT id, project_id FROM sales_orders
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [salesOrderId, co]);
    if (!so) salesOrderId = refuse('Sales order not found in your company');
    else projectId = projectId ?? so.project_id ?? null;
  }

  if (projectId) {
    const { rows: [p] } = await client.query(
      `SELECT id FROM projects WHERE id = $1 AND deleted_at IS NULL
          AND ($2::int IS NULL OR company_id = $2)`, [projectId, co]);
    if (!p) projectId = refuse('Project not found in your company');
  }

  return {
    sales_order_id: salesOrderId ?? null,
    production_order_id: productionOrderId ?? null,
    project_id: projectId ?? null,
  };
}

/**
 * The one sales order an MRP planned order serves, from its pegging. Only
 * when every pegged demand traces to the SAME order — a requisition that
 * feeds several orders is not attributed to one of them (the notes list all).
 */
export function singleOrderFromPegging(pegging) {
  let peg = pegging;
  if (typeof peg === 'string') { try { peg = JSON.parse(peg); } catch { peg = []; } }
  if (!Array.isArray(peg)) return { orderNumber: null, all: [] };
  const all = [...new Set(peg.flatMap(d => d?.orders || (d?.source === 'sales_order' && d?.ref ? [d.ref] : [])))];
  return { orderNumber: all.length === 1 ? all[0] : null, all };
}
