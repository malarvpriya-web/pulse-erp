// backend/src/modules/production/subcontracting.routes.js
//
// Subcontracting / job-work API. A subcontract order issues component materials
// to a vendor (stock OUT) and receives back the finished/semi-finished item
// (stock IN, valued at material + service cost). Integrates with stock_ledger
// and inventory_items.current_stock.

import { Router } from 'express';
import pool from '../../config/db.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import { checkAndCreateAlerts } from '../../services/stockAlerts.js';
import { captureBefore } from '../../middlewares/captureBefore.js';

const router = Router();
const actor = (req) => ({ id: req.user?.userId || req.user?.id || null, name: req.user?.name || req.user?.email || 'System' });
const cidOf = (req) => (req.scope?.company_id != null ? req.scope.company_id : null);
const num = (v) => (v === null || v === undefined || v === '' ? 0 : parseFloat(v)) || 0;

// Several postStock callers have no warehouse concept anywhere in their own
// schema — there's no warehouse_id column on production_orders or
// material_reservations, so production consumption/backflush, service-desk
// field issues, and maintenance consumption all call this with warehouseId
// unset. Left null, that both (a) silently no-op'd checkAndCreateAlerts,
// which requires a warehouseId to scope its balance/alert lookup, and (b)
// permanently hid those stock_ledger rows from any per-warehouse report —
// an equality filter on warehouse_id never matches NULL, so e.g. the
// monthwise ₹ report's store tab dropped all production activity even
// though the company-wide "All Warehouses" view summed it correctly. Falls
// back to the company's main warehouse (or its first active one) so those
// movements get a real, queryable warehouse attribution instead of none.
// The store a posting lands in when the caller names none. With a department
// ('production', 'service'…) that department's own store wins — production
// issues used to land in whichever store had the lowest id (Main Warehouse),
// driving it negative while the Production Store held the stock. Without a
// department, or when the department has no store, the old order applies.
export async function resolveDefaultWarehouseId(companyId, department = null) {
  const { rows } = await pool.query(
    `SELECT w.id FROM warehouses w
       LEFT JOIN master_departments md ON md.id = w.department_id
      WHERE w.deleted_at IS NULL AND w.status = 'active'
        AND ($1::int IS NULL OR w.company_id = $1)
      ORDER BY ($2::text IS NOT NULL AND (LOWER(COALESCE(w.department, '')) = LOWER($2)
                                          OR LOWER(COALESCE(md.name, '')) = LOWER($2))) DESC,
               (w.type = 'main') DESC, w.id ASC
      LIMIT 1`,
    [companyId ?? null, department ?? null]
  );
  return rows[0]?.id ?? null;
}

/**
 * Post a stock movement to the ledger and keep inventory_items.current_stock in sync.
 *
 * ── Traceability fields (audit findings 6 and 19) ─────────────────────────────
 * The ledger used to record only "item X, warehouse W, +/- qty". Eight of the
 * fifteen fields a traceable movement needs were absent, so no query could
 * recover the lot, the unit, the route or the demand a movement belonged to —
 * which is why location history had to be reconstructed from four other tables.
 *
 * `batchId` was already a parameter, but only ever reached inventory_fifo_layers;
 * the ledger row itself did not carry it, which is why both stock_ledger.batch_id
 * and inventory_fifo_layers.batch_id read 100% NULL live. It is now written to
 * both, from the same argument, so costing and material meet.
 *
 * Every one of these is optional and defaults to null. A caller that does not
 * know the lot writes NULL, which honestly reads as "not recorded" — it must
 * never be inferred, because an inferred lot is indistinguishable from an
 * observed one afterwards.
 *
 * `fromWarehouseId` / `toWarehouseId` exist because a transfer was previously two
 * single-warehouse rows with nothing joining them: the ledger could say stock
 * left and stock arrived but not that it was the same movement.
 */
export async function postStock(client, { itemId, warehouseId = null, inQty = 0, outQty = 0, txnType, refType, refId, remarks, rate = 0, createdBy, companyId, department = null, transactionDate = null, batchId = null, serialId = null, fromWarehouseId = null, toWarehouseId = null, fromBinId = null, toBinId = null, projectId = null, productionOrderId = null, reasonCode = null }) {
  if (!itemId) return;
  const resolvedWarehouseId = warehouseId ?? await resolveDefaultWarehouseId(companyId, department).catch(() => null);
  let layerId = null, ledgerId = null;
  const { rows: [bal] } = await client.query(
    `SELECT COALESCE(SUM(quantity_in - quantity_out),0) AS balance
       FROM stock_ledger WHERE item_id = $1 AND ($2::int IS NULL OR warehouse_id = $2)`,
    [itemId, resolvedWarehouseId]);
  const newBalance = num(bal.balance) + inQty - outQty;
  // An issue leaves the resolved warehouse; a receipt arrives at it. Where the
  // caller names both ends explicitly (a transfer) its values win.
  const fromWh = fromWarehouseId ?? (outQty > 0 ? resolvedWarehouseId : null);
  const toWh   = toWarehouseId   ?? (inQty  > 0 ? resolvedWarehouseId : null);
  const { rows: [ledgerRow] } = await client.query(
    `INSERT INTO stock_ledger
       (item_id, warehouse_id, transaction_type, quantity_in, quantity_out, balance_qty,
        rate, value, reference_type, reference_id, transaction_date, remarks, created_by, company_id,
        batch_id, serial_id, from_warehouse_id, to_warehouse_id, from_bin_id, to_bin_id,
        project_id, production_order_id, reason_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($14::date, CURRENT_DATE),$11,$12,$13,
             $15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING id`,
    [itemId, resolvedWarehouseId, txnType, inQty, outQty, newBalance, rate,
     Math.round((inQty + outQty) * rate * 100) / 100, refType, refId, remarks, createdBy, companyId, transactionDate,
     batchId ?? null, serialId ?? null, fromWh, toWh, fromBinId ?? null, toBinId ?? null,
     projectId ?? null, productionOrderId ?? null, reasonCode ?? null]);
  ledgerId = ledgerRow?.id ?? null;
  // ── FIFO / FEFO layers ────────────────────────────────────────────────────
  // A receipt opens a cost layer; an issue depletes layers in order. Without
  // these, stockLedger.repository.getInventoryValuation ACCEPTED a 'FIFO'
  // request and silently returned weighted average — a wrong number presented as
  // the method that was asked for, which is worse than refusing.
  //
  // Layer depletion order is FEFO where the stock carries expiry dates and FIFO
  // where it does not: for perishable stock, first-expired is the correct
  // physical policy and first-in is merely a proxy for it.
  //
  // Layering is best-effort, but it runs on the CALLER's transaction: a failed
  // statement there aborts the whole transaction, every later statement errors,
  // and COMMIT quietly rolls back the stock movement too. The savepoint keeps a
  // layering failure to the layering.
  // (A client outside a transaction refuses SAVEPOINT; nothing to protect then.)
  const fifoSavepoint = await client.query('SAVEPOINT post_stock_fifo').then(() => true, () => false);
  try {
    if (inQty > 0) {
      const { rows: [layer] } = await client.query(`
        INSERT INTO inventory_fifo_layers
          (company_id, item_id, warehouse_id, batch_id, received_date, expiry_date,
           qty_received, qty_remaining, unit_cost, source_type, source_id)
        VALUES ($1,$2,$3,$4,COALESCE($5::date, CURRENT_DATE),
                (SELECT expiry_date FROM inventory_batches WHERE id = $4),
                $6,$6,$7,$8,$9) RETURNING id`,
        [companyId, itemId, resolvedWarehouseId, batchId ?? null, transactionDate,
         inQty, rate || 0, refType, refId]);
      layerId = layer.id;
    } else if (outQty > 0) {
      // When the caller names the lot it physically issued, that lot's layers are
      // depleted FIRST. Without this, an issue explicitly drawn from batch B
      // depleted whichever layer happened to sort first under FEFO/FIFO — so the
      // cost booked against the work order came from a lot that never left the
      // shelf, and inventory_fifo_consumption recorded a consumption that did not
      // happen. The FEFO/FIFO ordering still governs everything else, and still
      // governs the remainder if the named lot cannot cover the quantity.
      const { rows: layers } = await client.query(`
        SELECT id, qty_remaining, unit_cost FROM inventory_fifo_layers
         WHERE item_id = $1 AND qty_remaining > 0
           AND ($2::int IS NULL OR warehouse_id = $2 OR warehouse_id IS NULL)
         ORDER BY ($3::int IS NOT NULL AND batch_id = $3) DESC,
                  (expiry_date IS NULL), expiry_date ASC, received_date ASC, id ASC
         FOR UPDATE`, [itemId, resolvedWarehouseId, batchId ?? null]);
      let left = outQty;
      for (const l of layers) {
        if (left <= 0.000001) break;
        const take = Math.min(num(l.qty_remaining), left);
        if (take <= 0) continue;
        await client.query(`
          UPDATE inventory_fifo_layers
             SET qty_remaining = qty_remaining - $2,
                 depleted_at = CASE WHEN qty_remaining - $2 <= 0 THEN NOW() ELSE depleted_at END
           WHERE id = $1`, [l.id, take]);
        await client.query(`
          INSERT INTO inventory_fifo_consumption
            (layer_id, company_id, item_id, qty, unit_cost, value, reference_type, reference_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [l.id, companyId, itemId, take, num(l.unit_cost), take * num(l.unit_cost), refType, refId]);
        if (layerId == null) layerId = l.id;
        left -= take;
      }
      // An issue with no layer to draw from is a real condition (stock that
      // predates layering), not an error. It is left unlayered rather than
      // invented, and valuation reports the uncovered quantity.
    }
    if (layerId != null) {
      await client.query(`UPDATE stock_ledger SET fifo_layer_id = $2 WHERE id = $1`, [ledgerId, layerId]);
    }
    if (fifoSavepoint) await client.query('RELEASE SAVEPOINT post_stock_fifo');
  } catch (e) {
    if (fifoSavepoint) await client.query('ROLLBACK TO SAVEPOINT post_stock_fifo').catch(() => {});
    console.warn('[postStock] FIFO layering skipped:', e.message);
  }

  // current_stock is NOT maintained here any more. Migration
  // 20260911000016 made it derived: a trigger on stock_ledger recomputes it from
  // SUM(quantity_in - quantity_out) after every insert, update and delete.
  // Adding the delta here as well would double-count every movement.
  //
  // The column drifted from the ledger twice — once to 100% divergence, and
  // again by 208 units during the verification run for that fix — because it was
  // a second independently-writable copy of a number the ledger already
  // determines. Writing the ledger row IS now the whole operation.

  // Reorder-breach detection previously only ran off two legacy call sites
  // (manual inventory adjustment, GRN receipt) — every other stock-decreasing
  // path in the app (production consumption/backflush, service field-visit
  // issue, subcontracting issue, returns) uses this shared helper and never
  // triggered a check at all. Fire-and-forget like the other call sites (runs
  // on the pool, not this transaction's client, so it never blocks or risks
  // this write; self-corrects on the next movement if this one rolls back).
  if (outQty > inQty) {
    checkAndCreateAlerts(itemId, resolvedWarehouseId).catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Every /orders/:id route below looked the order up by id alone, so any
// company's job-work order could be read, edited, issued, received, closed,
// cancelled or deleted (12 Dec 26). One ownership check covers them all. It runs
// before each route's permission check (Express param order); login is already
// enforced app-wide, and a foreign id simply answers 404.
router.param('id', async (req, res, next, id) => {
  try {
    const cid = cidOf(req);
    if (cid == null) return next();
    const { rows } = await pool.query(
      `SELECT 1 FROM subcontract_orders WHERE id = $1 AND (company_id = $2 OR company_id IS NULL)`, [id, cid]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    next();
  } catch (e) { next(e); }
});

router.get('/vendors', requirePermission('production', 'view'), async (req, res) => {
  try {
    const cid = cidOf(req);
    const { rows } = await pool.query(
      `SELECT id, COALESCE(name, vendor_name) AS vendor_name, vendor_code, lead_time_days
         FROM vendors WHERE ($1::int IS NULL OR company_id = $1 OR company_id IS NULL)
          AND deleted_at IS NULL AND LOWER(COALESCE(status,'active')) <> 'inactive'
        ORDER BY COALESCE(name, vendor_name)`, [cid]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/dashboard', requirePermission('production', 'view'), async (req, res) => {
  try {
    const cid = cidOf(req);
    const { rows: [k] } = await pool.query(`
      SELECT COUNT(*)::int total,
             COUNT(*) FILTER (WHERE status IN ('draft','issued'))::int open,
             COUNT(*) FILTER (WHERE status = 'materials_issued')::int at_vendor,
             COUNT(*) FILTER (WHERE status IN ('received','closed'))::int completed,
             COALESCE(SUM((quantity_ordered - quantity_received) *
               (COALESCE(service_charge_per_unit,0) + COALESCE(material_cost_per_unit,0)))
               FILTER (WHERE status NOT IN ('closed','cancelled','received')),0) AS open_value
        FROM subcontract_orders
       WHERE ($1::int IS NULL OR company_id = $1 OR company_id IS NULL)`, [cid]);
    res.json(k);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/orders', requirePermission('production', 'view'), async (req, res) => {
  try {
    const cid = cidOf(req);
    const { status } = req.query;
    const vals = [cid], where = [`($1::int IS NULL OR company_id = $1 OR company_id IS NULL)`];
    if (status) { vals.push(status); where.push(`status = $${vals.length}`); }
    const { rows } = await pool.query(
      `SELECT * FROM subcontract_orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 500`, vals);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/orders/:id', requirePermission('production', 'view'), async (req, res) => {
  try {
    const [o, m, t] = await Promise.all([
      pool.query(`SELECT * FROM subcontract_orders WHERE id = $1`, [req.params.id]),
      pool.query(`SELECT * FROM subcontract_materials WHERE sc_id = $1 ORDER BY id`, [req.params.id]),
      pool.query(`SELECT * FROM subcontract_transactions WHERE sc_id = $1 ORDER BY created_at DESC`, [req.params.id]),
    ]);
    if (!o.rows[0]) return res.status(404).json({ error: 'Order not found' });
    res.json({ order: o.rows[0], materials: m.rows, transactions: t.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/orders', requirePermission('production', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = actor(req); const cid = cidOf(req);
    const {
      vendor_id, production_order_id, item_id, item_name, uom,
      quantity_ordered, service_charge_per_unit = 0, expected_date, warehouse_id, notes,
      materials = [],
    } = req.body || {};
    if (!item_name || !quantity_ordered) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'item_name and quantity_ordered required' }); }
    if (!(Number(quantity_ordered) > 0)) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Quantity must be more than zero' }); }
    if (production_order_id) {
      const { rows: [p] } = await client.query(
        `SELECT id FROM production_orders WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [production_order_id, cid]);
      if (!p) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'That production batch is not in this company' }); }
    }

    let vendorName = null;
    if (vendor_id) {
      const { rows } = await client.query(`SELECT COALESCE(name, vendor_name) AS n FROM vendors WHERE id = $1`, [vendor_id]);
      vendorName = rows[0]?.n || null;
    }
    const qtyOrd = num(quantity_ordered);
    const materialCostPerUnit = materials.reduce((s, m) => s + num(m.qty_per_unit) * num(m.unit_cost), 0);

    const { rows: [ord] } = await client.query(`
      INSERT INTO subcontract_orders
        (company_id, vendor_id, vendor_name, production_order_id, item_id, item_name, uom,
         quantity_ordered, service_charge_per_unit, material_cost_per_unit, status, expected_date,
         warehouse_id, notes, created_by, created_by_name)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'draft',$11,$12,$13,$14,$15) RETURNING *`,
      [cid, vendor_id || null, vendorName, production_order_id || null, item_id || null, item_name, uom || null,
       qtyOrd, num(service_charge_per_unit), Math.round(materialCostPerUnit * 100) / 100, expected_date || null,
       warehouse_id || null, notes || null, a.id, a.name]);

    await client.query(`UPDATE subcontract_orders SET sc_number = $2 WHERE id = $1`,
      [ord.id, `SC-${String(ord.id).padStart(5, '0')}`]);

    for (const m of materials) {
      await client.query(`
        INSERT INTO subcontract_materials (sc_id, company_id, item_id, item_name, uom, qty_per_unit, qty_required, unit_cost)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ord.id, cid, m.item_id || null, m.item_name, m.uom || null, num(m.qty_per_unit),
         Math.round(num(m.qty_per_unit) * qtyOrd * 1000) / 1000, num(m.unit_cost)]);
    }

    await client.query('COMMIT');
    const { rows: [full] } = await pool.query(`SELECT * FROM subcontract_orders WHERE id = $1`, [ord.id]);
    res.status(201).json(full);
  } catch (e) { await client.query('ROLLBACK'); console.error('[sc/create]', e); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

router.put('/orders/:id', requirePermission('production', 'edit'), captureBefore('subcontract_orders'), async (req, res) => {
  try {
    const f = req.body || {};
    const { rows: [existing] } = await pool.query(`SELECT * FROM subcontract_orders WHERE id = $1`, [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Not found' });
    if (!['draft', 'issued'].includes(existing.status)) return res.status(409).json({ error: `Cannot edit a ${existing.status} order` });
    // Vendor name follows the vendor; the production-order link must be this company's.
    let vendorName = existing.vendor_name;
    if (f.vendor_id !== undefined && f.vendor_id !== null && f.vendor_id !== '') {
      const { rows: [v] } = await pool.query(`SELECT vendor_name FROM vendors WHERE id = $1`, [f.vendor_id]);
      if (!v) return res.status(400).json({ error: 'Vendor not found' });
      vendorName = v.vendor_name;
    }
    let prodId = existing.production_order_id;
    if (f.production_order_id !== undefined) {
      prodId = f.production_order_id === '' || f.production_order_id === null ? null : Number(f.production_order_id);
      if (prodId != null) {
        const { rows: [p] } = await pool.query(
          `SELECT id FROM production_orders WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [prodId, cidOf(req)]);
        if (!p) return res.status(400).json({ error: 'That production batch is not in this company' });
      }
    }
    // Quantity can change only while nothing has been issued (draft).
    let qty = existing.quantity_ordered;
    if (f.quantity_ordered !== undefined && f.quantity_ordered !== '' && Number(f.quantity_ordered) !== Number(existing.quantity_ordered)) {
      if (existing.status !== 'draft') return res.status(409).json({ error: 'Quantity can only change on a draft order' });
      qty = Number(f.quantity_ordered);
      if (!(qty > 0)) return res.status(400).json({ error: 'Quantity must be more than zero' });
    }
    const { rows: [row] } = await pool.query(`
      UPDATE subcontract_orders SET
        vendor_id = COALESCE($2, vendor_id), vendor_name = $7, expected_date = COALESCE($3, expected_date),
        service_charge_per_unit = COALESCE($4, service_charge_per_unit),
        notes = COALESCE($5, notes), warehouse_id = COALESCE($6, warehouse_id),
        production_order_id = $8, quantity_ordered = $9, updated_at = NOW()
      WHERE id = $1 RETURNING *`,
      [req.params.id, f.vendor_id || null, f.expected_date || null,
       f.service_charge_per_unit === '' ? null : f.service_charge_per_unit ?? null,
       f.notes ?? null, f.warehouse_id || null, vendorName, prodId, qty]);
    // Materials to send are per finished unit — keep the totals in step.
    if (Number(qty) !== Number(existing.quantity_ordered)) {
      await pool.query(`UPDATE subcontract_materials SET qty_required = qty_per_unit * $2 WHERE sc_id = $1`, [row.id, qty]);
    }
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Issue component materials to the vendor (stock OUT). */
router.post('/orders/:id/issue', requirePermission('production', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = actor(req);
    const { challan_no, remarks } = req.body || {};
    const { rows: [ord] } = await client.query(`SELECT * FROM subcontract_orders WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!ord) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
    if (['received', 'closed', 'cancelled'].includes(ord.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: `Cannot issue on a ${ord.status} order` }); }

    const { rows: mats } = await client.query(`SELECT * FROM subcontract_materials WHERE sc_id = $1 FOR UPDATE`, [ord.id]);
    let issuedCount = 0;
    for (const m of mats) {
      const toIssue = num(m.qty_required) - num(m.qty_issued);
      if (toIssue <= 0 || !m.item_id) continue;
      await postStock(client, {
        itemId: m.item_id, warehouseId: ord.warehouse_id, outQty: toIssue, txnType: 'sc_issue',
        refType: 'subcontract', refId: ord.id, rate: num(m.unit_cost),
        remarks: `SC issue ${ord.sc_number} → ${ord.vendor_name || 'vendor'}`, createdBy: req.user?.employee_id ?? null, companyId: ord.company_id,
      });
      await client.query(`UPDATE subcontract_materials SET qty_issued = qty_required WHERE id = $1`, [m.id]);
      await client.query(`
        INSERT INTO subcontract_transactions (sc_id, company_id, txn_type, item_id, item_name, quantity, rate, challan_no, remarks, created_by, created_by_name)
        VALUES ($1,$2,'material_issue',$3,$4,$5,$6,$7,$8,$9,$10)`,
        [ord.id, ord.company_id, m.item_id, m.item_name, toIssue, num(m.unit_cost), challan_no || null, remarks || null, a.id, a.name]);
      issuedCount++;
    }
    await client.query(`UPDATE subcontract_orders SET status = 'materials_issued', updated_at = NOW() WHERE id = $1`, [ord.id]);
    await client.query('COMMIT');
    res.json({ ok: true, materials_issued: issuedCount });
  } catch (e) { await client.query('ROLLBACK'); console.error('[sc/issue]', e); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

/* Receive finished/semi-finished goods from the vendor (stock IN). */
router.post('/orders/:id/receive', requirePermission('production', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = actor(req);
    const { quantity, challan_no, remarks, rate } = req.body || {};
    const qty = num(quantity);
    if (qty <= 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'quantity must be > 0' }); }
    const { rows: [ord] } = await client.query(`SELECT * FROM subcontract_orders WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!ord) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Not found' }); }
    if (['cancelled', 'closed'].includes(ord.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: `Cannot receive on a ${ord.status} order` }); }
    const remaining = num(ord.quantity_ordered) - num(ord.quantity_received);
    if (qty > remaining + 1e-6) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Only ${remaining} remaining to receive` }); }

    const unitValue = rate != null ? num(rate) : (num(ord.service_charge_per_unit) + num(ord.material_cost_per_unit));
    if (ord.item_id) {
      await postStock(client, {
        itemId: ord.item_id, warehouseId: ord.warehouse_id, inQty: qty, txnType: 'sc_receipt',
        refType: 'subcontract', refId: ord.id, rate: unitValue,
        remarks: `SC receipt ${ord.sc_number} from ${ord.vendor_name || 'vendor'}`, createdBy: req.user?.employee_id ?? null, companyId: ord.company_id,
      });
    }
    await client.query(`
      INSERT INTO subcontract_transactions (sc_id, company_id, txn_type, item_id, item_name, quantity, rate, challan_no, remarks, created_by, created_by_name)
      VALUES ($1,$2,'finished_receipt',$3,$4,$5,$6,$7,$8,$9,$10)`,
      [ord.id, ord.company_id, ord.item_id, ord.item_name, qty, unitValue, challan_no || null, remarks || null, a.id, a.name]);

    const newReceived = num(ord.quantity_received) + qty;
    const newStatus = newReceived >= num(ord.quantity_ordered) - 1e-6 ? 'received' : 'partially_received';
    const { rows: [updated] } = await client.query(
      `UPDATE subcontract_orders SET quantity_received = $2, status = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [ord.id, newReceived, newStatus]);
    await client.query('COMMIT');
    res.json({ order: updated, received: qty, unit_value: unitValue });
  } catch (e) { await client.query('ROLLBACK'); console.error('[sc/receive]', e); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

router.post('/orders/:id/close', requirePermission('production', 'edit'), async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE subcontract_orders SET status='closed', updated_at=NOW() WHERE id=$1 AND status IN ('received','partially_received') RETURNING *`,
      [req.params.id]);
    if (!row) return res.status(409).json({ error: 'Order must be received before closing' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/orders/:id/cancel', requirePermission('production', 'edit'), async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE subcontract_orders SET status='cancelled', updated_at=NOW() WHERE id=$1 AND status IN ('draft','issued') RETURNING *`,
      [req.params.id]);
    if (!row) return res.status(409).json({ error: 'Only draft/issued orders can be cancelled (materials not yet issued)' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/orders/:id', requirePermission('production', 'edit'), captureBefore('subcontract_orders'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM subcontract_orders WHERE id=$1 AND status='draft'`, [req.params.id]);
    if (!rowCount) return res.status(409).json({ error: 'Only draft orders can be deleted' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
