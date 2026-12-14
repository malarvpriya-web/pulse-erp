// backend/src/modules/production/bom.routes.js
import { Router } from 'express';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { nextEcnNumber } from '../../shared/docNumber.js';
import { requirePermission, can } from '../../middlewares/auth.middleware.js';
import prRepo from '../procurement/repositories/purchaseRequest.repository.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { getProductionSettings } from './productionSettings.js';
import { resolveItem } from './bomItems.js';
import { REMAINING_OP_HOURS, OPEN_OP_ON_OPEN_ORDER, WEEKLY_CAPACITY } from './capacitySql.js';

const router = Router();


// Seed removed: work centres must be configured through the Work Centres UI in production environments.

/* ── helper: build full BOM tree from flat list ── */
async function buildBOMTree(bomId) {
  const { rows: lines } = await pool.query(
    `SELECT * FROM bom_lines WHERE bom_id = $1 ORDER BY level, id`, [bomId]
  );
  const map = {};
  lines.forEach(l => { l.children = []; map[l.id] = l; });
  const roots = [];
  lines.forEach(l => {
    if (l.parent_line_id && map[l.parent_line_id]) {
      map[l.parent_line_id].children.push(l);
    } else {
      roots.push(l);
    }
  });
  return roots;
}

/* ── helper: recursive BOM explosion for MRP ── */
async function explodeBOM(bomId, multiplier, companyId, results = {}) {
  const { rows: lines } = await pool.query(
    `SELECT * FROM bom_lines WHERE bom_id = $1`, [bomId]
  );
  for (const line of lines) {
    const required = parseFloat(line.qty) * multiplier;
    if (results[line.component_name]) {
      results[line.component_name].required += required;
    } else {
      results[line.component_name] = {
        component_id: line.component_id,
        component: line.component_name,
        unit: line.unit,
        unit_cost: parseFloat(line.unit_cost || 0),
        required,
      };
    }
    if (line.component_id) {
      const { rows: subBOM } = await pool.query(
        `SELECT id FROM bom_headers
         WHERE product_id = $1 AND status = 'active'
           AND (company_id = $2 OR company_id IS NULL)
         LIMIT 1`,
        [line.component_id, companyId]
      );
      if (subBOM.length) await explodeBOM(subBOM[0].id, required, companyId, results);
    }
  }
  return results;
}

/* ── helper: actor from request ── */
const actorFromReq = (req) => ({
  id: req.user?.userId || req.user?.id || null,
  name: req.user?.name || req.user?.email || 'System',
});

/* ── GET /lookups — the pick-lists production forms need (items, projects,
 *  sales orders) behind the production permission, so a planner without
 *  Inventory/Projects/Sales access can still pick a real record instead of
 *  typing free text. ?only=items|projects|sales_orders narrows it. ── */
router.get('/lookups', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const only = String(req.query.only || '');
    const want = (k) => !only || only.split(',').includes(k);
    const out = {};
    if (want('items')) {
      out.items = (await pool.query(`
        SELECT ii.id, ii.item_code, ii.item_name, ii.unit_of_measure, ii.item_type, ii.standard_cost,
               COALESCE((SELECT SUM(sl.quantity_in - sl.quantity_out) FROM stock_ledger sl WHERE sl.item_id = ii.id), 0) AS current_stock
          FROM inventory_items ii
         WHERE ii.company_id = $1 AND ii.deleted_at IS NULL AND ii.is_active IS NOT FALSE
         ORDER BY ii.item_name LIMIT 2000`, [cid])).rows;
    }
    if (want('projects')) {
      out.projects = (await pool.query(`
        SELECT id, COALESCE(project_code, project_number) AS code, project_name AS name,
               COALESCE(customer_name, client_name) AS customer_name, status
          FROM projects WHERE company_id = $1 AND deleted_at IS NULL
         ORDER BY project_name LIMIT 1000`, [cid])).rows;
    }
    if (want('sales_orders')) {
      out.sales_orders = (await pool.query(`
        SELECT id, order_number AS code, customer_name, order_status AS status
          FROM sales_orders WHERE company_id = $1 AND deleted_at IS NULL
         ORDER BY id DESC LIMIT 1000`, [cid])).rows;
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET /bom ── */
router.get('/bom',requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows } = await pool.query(`
      SELECT h.*,
        (SELECT COUNT(*) FROM bom_lines WHERE bom_id = h.id) as component_count,
        (SELECT COALESCE(SUM(qty * unit_cost),0) FROM bom_lines WHERE bom_id = h.id) as total_material_cost,
        ec.ecn_number
      FROM bom_headers h
      LEFT JOIN engineering_changes ec ON ec.id = h.ecn_id
      WHERE h.company_id = $1
      ORDER BY h.product_name, h.version DESC
    `, [cid]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── helper: generate BOM number from configured convention ── */
async function nextBomNumber(client, companyId) {
  try {
    const { rows } = await client.query(
      `SELECT settings FROM company_settings WHERE company_id=$1 AND module='bom_policies' LIMIT 1`,
      [companyId]
    );
    const convention = rows[0]?.settings?.numberingConvention ?? 'BOM-{YYYY}-{seq}';
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm   = String(now.getMonth() + 1).padStart(2, '0');

    // Derive next sequence within this year
    const { rows: seqRows } = await client.query(
      `SELECT COUNT(*)::INT AS n FROM bom_headers
       WHERE company_id=$1 AND bom_number LIKE $2`,
      [companyId, `%${yyyy}%`]
    );
    const seq = String((seqRows[0]?.n ?? 0) + 1).padStart(3, '0');

    return convention
      .replace(/\{YYYY\}/g, yyyy)
      .replace(/\{MM\}/g,   mm)
      .replace(/\{seq\}/g,  seq);
  } catch {
    return null;
  }
}

/* ── POST /bom ── */
router.post('/bom', requirePermission('bom', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    if (req.scope === null) { client.release(); return res.status(403).json({ error: 'Company scope required' }); }
    const cid = req.scope?.company_id;
    const { product_id, version = 1, status = 'draft', notes } = req.body;
    // The finished product is picked from the item master (or matched exactly by
    // code/name) so MRP, the batch form and finished-goods receipt find it.
    const product = await resolveItem(client, cid, { id: product_id, name: req.body.product_name });
    // Only Item Master items: a BOM for a product the stores don't know can't be
    // planned, built or received.
    if (!product) {
      return res.status(400).json({ error: 'Pick the finished product from the Item Master (Inventory → Items). Add it there first if it is new.' });
    }
    const product_name = product.item_name;
    // Coerce optional numerics — '' from a form must not reach INTEGER columns.
    const safeProductId = product ? product.id : Number.NaN;
    const safeVersion   = Number.parseInt(version, 10);

    await client.query('BEGIN');
    const bomNumber = await nextBomNumber(client, cid);

    let insertCols = 'company_id, product_id, product_name, version, status, notes';
    let insertPH   = '$1,$2,$3,$4,$5,$6';
    let insertParams = [
      cid,
      Number.isNaN(safeProductId) ? null : safeProductId,
      String(product_name).trim(),
      Number.isNaN(safeVersion) ? 1 : safeVersion,
      status,
      notes || null,
    ];
    if (bomNumber) {
      insertCols += ', bom_number';
      insertPH   += ',$7';
      insertParams.push(bomNumber);
    }

    const { rows } = await client.query(
      `INSERT INTO bom_headers (${insertCols}) VALUES (${insertPH}) RETURNING *`,
      insertParams
    );
    await client.query('COMMIT');

    const actor = actorFromReq(req);
    logAudit({ userId: actor.id, module: 'bom', recordId: rows[0].id, recordType: 'bom_header', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally {
    client.release();
  }
});

/* ── GET /bom/:id ── */
router.get('/bom/:id', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: headerRows } = await pool.query(
      `SELECT h.*, ec.ecn_number, ec.status as ecn_status, ec.approved_by_name, ec.approved_at
       FROM bom_headers h
       LEFT JOIN engineering_changes ec ON ec.id = h.ecn_id
       WHERE h.id = $1 AND h.company_id = $2`,
      [req.params.id, cid]
    );
    const header = headerRows[0];
    if (!header) return res.status(404).json({ error: 'BOM not found' });
    const tree = await buildBOMTree(req.params.id);
    const { rows: routing } = await pool.query(
      `SELECT r.*, w.name as work_centre_name, w.cost_per_hour
       FROM routing_steps r LEFT JOIN work_centres w ON w.id = r.work_centre_id
       WHERE r.bom_id = $1 ORDER BY r.step_no`, [req.params.id]
    );
    const { rows: [costRow] } = await pool.query(
      `SELECT COALESCE(SUM(qty*unit_cost),0) as total FROM bom_lines WHERE bom_id=$1`, [req.params.id]
    );
    const totalRouteHrs = routing.reduce((s, r) => s + parseFloat(r.std_time_hrs || 0), 0);
    res.json({ ...header, tree, routing, total_material_cost: costRow.total, total_route_hrs: totalRouteHrs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── GET /bom/:id/versions — history for the same product ── */
router.get('/bom/:id/versions', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [src] } = await pool.query(
      'SELECT product_name, product_id FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]
    );
    if (!src) return res.status(404).json({ error: 'BOM not found' });
    const { rows } = await pool.query(
      `SELECT h.id, h.version, h.status, h.change_reason, h.frozen_at, h.frozen_by_name,
              h.created_at, ec.ecn_number, ec.approved_by_name, ec.approved_at,
              (SELECT COUNT(*) FROM bom_lines WHERE bom_id = h.id) as component_count
       FROM bom_headers h
       LEFT JOIN engineering_changes ec ON ec.id = h.ecn_id
       WHERE h.company_id = $3
         AND (h.product_name = $1 OR (h.product_id IS NOT NULL AND h.product_id = $2))
       ORDER BY h.version DESC`,
      [src.product_name, src.product_id, cid]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── PUT /bom/:id ── */
router.put('/bom/:id', requirePermission('bom', 'edit'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [oldBom] } = await pool.query('SELECT * FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!oldBom) return res.status(404).json({ error: 'BOM not found' });
    if (oldBom?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    // Partial: a field left out keeps its value (sending only notes used to
    // blank the product name and status).
    const body = req.body || {};
    const BOM_STATUSES = ['draft', 'active', 'obsolete'];
    if (body.status !== undefined && !BOM_STATUSES.includes(body.status)) {
      return res.status(400).json({ error: `Status must be one of: ${BOM_STATUSES.join(', ')}` });
    }
    let productId = oldBom.product_id;
    let productName = body.product_name !== undefined ? String(body.product_name || '').trim() : oldBom.product_name;
    if (body.product_id !== undefined || body.product_name !== undefined) {
      const product = await resolveItem(pool, cid, { id: body.product_id, name: body.product_name ?? oldBom.product_name });
      if (!product) return res.status(400).json({ error: 'Pick the finished product from the Item Master (Inventory → Items).' });
      productId = product.id;
      productName = product.item_name;
    }
    if (!productName) return res.status(400).json({ error: 'Product name is required' });
    const { rows } = await pool.query(
      `UPDATE bom_headers SET product_name=$1, product_id=$2, status=$3, notes=$4, updated_at=NOW()
       WHERE id=$5 AND company_id=$6 RETURNING *`,
      [productName, productId, body.status ?? oldBom.status, body.notes !== undefined ? (body.notes || null) : oldBom.notes, req.params.id, cid]
    );
    const actor = actorFromReq(req);
    logAudit({ userId: actor.id, module: 'bom', recordId: req.params.id, recordType: 'bom_header', action: 'update', oldData: oldBom, newData: rows[0], req });
    res.json(rows[0]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── POST /bom/:id/lines ── */
router.post('/bom/:id/lines', requirePermission('bom', 'edit'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [bom] } = await pool.query('SELECT frozen_at FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    if (bom?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    const { component_id, qty, unit, unit_cost, level, parent_line_id } = req.body;
    // Linked to the item master (picked, or matched exactly by code/name) so
    // MRP, reservation and backflush can see the component's stock.
    const item = await resolveItem(pool, cid, { id: component_id, name: req.body.component_name });
    if (!item) {
      return res.status(400).json({ error: 'Pick the component from the Item Master (Inventory → Items). Add it there first if it is new.' });
    }
    const component_name = item.item_name;
    // Coerce numeric inputs — empty strings from optional form fields must not
    // reach NUMERIC columns (PostgreSQL rejects '' with "invalid input syntax").
    const safeQty   = Number.parseFloat(qty);
    if (!Number.isNaN(safeQty) && safeQty <= 0) return res.status(400).json({ error: 'Quantity must be more than zero' });
    const enteredCost = Number.parseFloat(unit_cost);
    const safeCost  = Number.isNaN(enteredCost) && item ? Number.parseFloat(item.standard_cost) : enteredCost;
    const safeCompId = item ? item.id : Number.NaN;
    const safeLevel  = Number.parseInt(level, 10);
    const { rows } = await pool.query(
      // company_id is derived from the parent header in the statement itself, so it
      // is correct no matter which caller reaches here and needs no extra param.
      // Without it a BOM line is tenant-less: invisible under `company_id = $1`
      // scoping and visible to every tenant under `OR company_id IS NULL`.
      `INSERT INTO bom_lines (bom_id, component_id, component_name, qty, unit, unit_cost, level, parent_line_id, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT company_id FROM bom_headers WHERE id = $1)) RETURNING *`,
      [
        req.params.id,
        Number.isNaN(safeCompId) ? null : safeCompId,
        String(component_name).trim(),
        Number.isNaN(safeQty) ? 1 : safeQty,
        unit || item?.unit_of_measure || 'pcs',
        Number.isNaN(safeCost) ? 0 : safeCost,
        Number.isNaN(safeLevel) ? 1 : safeLevel,
        parent_line_id || null,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── DELETE /bom/lines/:lineId ── */
router.delete('/bom/lines/:lineId', requirePermission('bom', 'delete'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [lineRow] } = await pool.query(
      'SELECT l.*, h.frozen_at FROM bom_lines l JOIN bom_headers h ON h.id = l.bom_id WHERE l.id=$1 AND h.company_id=$2',
      [req.params.lineId, cid]
    );
    if (!lineRow) return res.status(404).json({ error: 'BOM line not found' });
    if (lineRow?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    await pool.query('DELETE FROM bom_lines WHERE id=$1', [req.params.lineId]);
    const actor = actorFromReq(req);
    logAudit({ userId: actor.id, module: 'bom', recordId: req.params.lineId, recordType: 'bom_line', action: 'delete', oldData: lineRow, req });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── PUT /bom/lines/:lineId ── */
router.put('/bom/lines/:lineId', requirePermission('bom', 'edit'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [line] } = await pool.query(
      'SELECT h.frozen_at FROM bom_lines l JOIN bom_headers h ON h.id = l.bom_id WHERE l.id=$1 AND h.company_id=$2',
      [req.params.lineId, cid]
    );
    if (!line) return res.status(404).json({ error: 'BOM line not found' });
    if (line?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    // Partial edit: quantity, unit, unit cost, and the item the line is linked to.
    const body = req.body || {};
    const sets = []; const vals = [];
    if (body.qty !== undefined) {
      const q = Number.parseFloat(body.qty);
      if (Number.isNaN(q) || q <= 0) return res.status(400).json({ error: 'A valid quantity (more than zero) is required' });
      vals.push(q); sets.push(`qty = $${vals.length}`);
    }
    if (body.unit !== undefined && String(body.unit).trim()) { vals.push(String(body.unit).trim()); sets.push(`unit = $${vals.length}`); }
    if (body.unit_cost !== undefined && body.unit_cost !== '') {
      const c = Number.parseFloat(body.unit_cost);
      if (Number.isNaN(c) || c < 0) return res.status(400).json({ error: 'Unit cost must be zero or more' });
      vals.push(c); sets.push(`unit_cost = $${vals.length}`);
    }
    if (body.component_id !== undefined) {
      const item = body.component_id ? await resolveItem(pool, cid, { id: body.component_id }) : null;
      if (!item) return res.status(400).json({ error: 'Pick the component from the Item Master (Inventory → Items).' });
      vals.push(item.id); sets.push(`component_id = $${vals.length}`);
      vals.push(item.item_name); sets.push(`component_name = $${vals.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });
    vals.push(req.params.lineId);
    const { rows } = await pool.query(
      `UPDATE bom_lines SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    res.json(rows[0]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── POST /bom/:id/version — ECN-gated version bump ── */
router.post('/bom/:id/version', requirePermission('bom', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { reason, severity = 'medium', change_summary } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: 'A change reason is required to create a new BOM version' });
    }

    await client.query('BEGIN');
    const { rows: [orig] } = await client.query('SELECT * FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!orig) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'BOM not found' }); }

    const ecnNumber = await nextEcnNumber(client);
    const actor = actorFromReq(req);

    // Create the ECN
    const { rows: [ecn] } = await client.query(
      // company_id: the ECN raised here belongs to the tenant that owns the BOM.
      // ecn.routes.js already stamped it; this second creation path did not, which
      // is why engineering_changes carried a tenant-less row.
      `INSERT INTO engineering_changes
        (ecn_number, title, change_type, status, severity, reason, impact_summary,
         requested_by, requested_by_name, company_id)
       VALUES ($1,$2,'ECN','draft',$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        ecnNumber,
        `BOM version bump — ${orig.product_name} v${orig.version} → v${orig.version + 1}`,
        severity,
        reason.trim(),
        change_summary?.trim() || null,
        actor.id,
        actor.name,
        cid,
      ]
    );

    // Record the BOM header as an impacted item on the ECN
    await client.query(
      `INSERT INTO engineering_change_items
        (engineering_change_id, item_type, item_ref_id, item_name, current_revision, proposed_revision, change_summary)
       VALUES ($1,'bom_header',$2,$3,$4,$5,$6)`,
      [ecn.id, orig.id, orig.product_name, `v${orig.version}`, `v${orig.version + 1}`, reason.trim()]
    );

    // Log event on ECN
    await client.query(
      `INSERT INTO engineering_change_events
        (engineering_change_id, event_name, event_note, actor_id, actor_name, event_data)
       VALUES ($1,'created','BOM version created via ECN',$2,$3,$4)`,
      [ecn.id, actor.id, actor.name, JSON.stringify({ bom_id: orig.id, from_version: orig.version })]
    );

    // Clone the BOM header (inherit company_id)
    const { rows: [newBOM] } = await client.query(
      `INSERT INTO bom_headers (company_id, product_id, product_name, version, status, notes, ecn_id, change_reason)
       VALUES ($1,$2,$3,$4,'draft',$5,$6,$7) RETURNING *`,
      [cid, orig.product_id, orig.product_name, orig.version + 1, orig.notes, ecn.id, reason.trim()]
    );

    // Clone lines preserving hierarchy
    const { rows: lines } = await client.query(
      'SELECT * FROM bom_lines WHERE bom_id=$1 ORDER BY id', [orig.id]
    );
    const idMap = {};
    for (const line of lines) {
      const { rows: [newLine] } = await client.query(
        `INSERT INTO bom_lines (bom_id, component_id, component_name, qty, unit, unit_cost, level, parent_line_id, company_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,(SELECT company_id FROM bom_headers WHERE id = $1)) RETURNING id`,
        [newBOM.id, line.component_id, line.component_name, line.qty, line.unit, line.unit_cost, line.level]
      );
      idMap[line.id] = newLine.id;
    }
    for (const line of lines) {
      if (line.parent_line_id && idMap[line.parent_line_id]) {
        await client.query('UPDATE bom_lines SET parent_line_id=$1 WHERE id=$2',
          [idMap[line.parent_line_id], idMap[line.id]]);
      }
    }

    // Clone routing steps
    const { rows: routing } = await client.query(
      'SELECT * FROM routing_steps WHERE bom_id=$1', [orig.id]
    );
    for (const r of routing) {
      await client.query(
        `INSERT INTO routing_steps (bom_id, step_no, operation, work_centre_id, std_time_hrs, description)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [newBOM.id, r.step_no, r.operation, r.work_centre_id, r.std_time_hrs, r.description]
      );
    }

    await client.query('COMMIT');
    res.status(201).json({ ...newBOM, ecn_number: ecn.ecn_number, ecn_id: ecn.id });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

/* ── POST /bom/:id/freeze — design freeze gate ── */
router.post('/bom/:id/freeze', requirePermission('bom', 'approve'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const actor = actorFromReq(req);
    const { rows } = await pool.query(
      `UPDATE bom_headers
       SET frozen_at = NOW(), frozen_by_name = $1, updated_at = NOW()
       WHERE id = $2 AND company_id = $3 AND frozen_at IS NULL
       RETURNING *`,
      [actor.name, req.params.id, cid]
    );
    if (!rows.length) return res.status(400).json({ error: 'BOM is already frozen or not found' });
    logAudit({ userId: actor.id, module: 'bom', recordId: req.params.id, recordType: 'bom_header', action: 'update', oldData: { frozen_at: null }, newData: { frozen_at: rows[0].frozen_at, frozen_by_name: actor.name, status: 'frozen' }, req });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /mrp/run — "what does it take to build N of this BOM?" ──
 * BOM Builder's per-BOM explosion. Fixed 12 Dec 26:
 *   • stock was read as SUM(inventory_items.quantity) — a column that does not
 *     exist. The error was swallowed, every component read 0 on hand, and
 *   • every click — Run as well as Generate — raised a purchase request per
 *     component, on mere BOM *view* permission.
 * Now: a preview by default (nothing written). Requisitions are raised only for
 * { generate_prs: true }, only by someone who may add purchase requests, and an
 * item that already has an open auto-raised requisition is not raised twice.
 * Full planning (time-phased, lot-sized, pegged) is Production → Planning → MRP.
 */
router.post('/mrp/run', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { product_id, bom_id } = req.body;
    const quantity = Number(req.body?.quantity ?? 1);
    if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: 'Quantity must be more than zero' });
    const generate = req.body?.generate_prs === true;
    if (generate && !(await can(req, 'procurement', 'add')) && !(await can(req, 'production', 'add'))) {
      return res.status(403).json({ error: 'You can preview requirements, but raising purchase requests needs add permission in Procurement or Production' });
    }
    const demandFor = {
      production_order_id: req.body?.production_order_id ?? null,
      sales_order_id: req.body?.sales_order_id ?? null,
      project_id: req.body?.project_id ?? null,
    };
    let bomRow;
    if (bom_id) {
      const { rows } = await pool.query('SELECT * FROM bom_headers WHERE id=$1 AND company_id=$2', [bom_id, cid]);
      bomRow = rows[0];
    } else if (product_id) {
      const { rows } = await pool.query(
        `SELECT * FROM bom_headers WHERE product_id=$1 AND status='active' AND company_id=$2 ORDER BY id DESC LIMIT 1`,
        [product_id, cid]);
      bomRow = rows[0];
    }
    if (!bomRow) return res.status(404).json({ error: 'No active BOM found' });

    const explosionResult = await explodeBOM(bomRow.id, quantity, cid);
    const requirements = [];
    let totalCost = 0;
    const createdPRs = [];
    const skipped = [];

    for (const [, comp] of Object.entries(explosionResult)) {
      // On hand = the item's ledger-derived current_stock (all stores). A line
      // with no linked item cannot be checked against stock at all — say so
      // instead of pretending it is out of stock.
      let available = null;
      if (comp.component_id) {
        const { rows: [it] } = await pool.query(
          `SELECT COALESCE(current_stock,0) AS qty FROM inventory_items WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)`,
          [comp.component_id, cid]);
        available = it ? parseFloat(it.qty) : null;
      }
      const shortage = available == null ? comp.required : Math.max(0, comp.required - available);
      const lineCost = comp.required * comp.unit_cost;
      totalCost += lineCost;
      requirements.push({
        component: comp.component,
        component_id: comp.component_id,
        unit: comp.unit,
        required: comp.required,
        available,
        linked: !!comp.component_id,
        shortage,
        suggested_po_qty: Math.ceil(shortage),
        unit_cost: comp.unit_cost,
        line_cost: lineCost,
      });

      if (generate && shortage > 0) {
        if (!comp.component_id) { skipped.push({ component: comp.component, reason: 'not linked to an inventory item' }); continue; }
        const { rows: [open] } = await pool.query(
          `SELECT request_number FROM purchase_requests
            WHERE company_id = $1 AND item_id = $2
              AND LOWER(COALESCE(status,'')) IN ('draft','pending','submitted','pending_approval','approved')
              AND notes LIKE 'Auto-raised by MRP System%'
            LIMIT 1`, [cid, comp.component_id]).catch(() => ({ rows: [] }));
        if (open) { skipped.push({ component: comp.component, reason: `already requested (${open.request_number || 'open request'})` }); continue; }
        const pr = await prRepo.createSystemRequest(pool, {
          company_id: cid,
          item_id: comp.component_id,
          item_name: comp.component,
          quantity: Math.ceil(shortage),
          unit: comp.unit,
          estimated_cost: Math.ceil(shortage) * comp.unit_cost,
          notes: `Auto-raised by MRP System — ${bomRow.product_name} × ${quantity}`,
          ...demandFor,
        });
        createdPRs.push({ pr_id: pr.id, request_number: pr.request_number, component: comp.component, qty: Math.ceil(shortage) });
      }
    }

    res.json({
      bom: bomRow,
      quantity,
      requirements: requirements.sort((a, b) => b.shortage - a.shortage),
      total_cost_estimate: totalCost,
      shortage_count: requirements.filter(r => r.shortage > 0).length,
      unlinked_count: requirements.filter(r => !r.linked).length,
      created_prs: createdPRs,
      skipped,
      preview: !generate,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Work centres — the one place they are kept (12 Dec 26) ──
 * Production → Planning → Work Centres adds, edits and retires them; the CRP
 * capacity editor that used to sit in Capacity (CRP) now lives there too.
 * Load = open work still to do (capacitySql.js), capacity = a week of
 * hours × efficiency × machines × working days — the CRP / Schedule figures.
 * It used to be the sum of routing-step times over every active BOM (no orders)
 * against hours × 5, capped at 100%. */
const WC_NUM_FIELDS = ['capacity_hours_per_day', 'efficiency_pct', 'working_days_per_week', 'num_machines',
  'cost_per_hour', 'labour_rate_per_hour', 'num_operators'];
const WC_LIMITS = {
  capacity_hours_per_day: [0, 24], efficiency_pct: [1, 200], working_days_per_week: [1, 7],
  num_machines: [1, 1000], cost_per_hour: [0, 1e9], labour_rate_per_hour: [0, 1e9], num_operators: [0, 10000],
};
function wcNumbers(body) {
  const out = {};
  for (const k of WC_NUM_FIELDS) {
    if (body[k] === undefined || body[k] === null || body[k] === '') continue;
    const n = Number(body[k]);
    const [lo, hi] = WC_LIMITS[k];
    if (!Number.isFinite(n) || n < lo || n > hi) throw Object.assign(new Error(`${k.replace(/_/g, ' ')} must be between ${lo} and ${hi}`), { status: 400 });
    out[k] = n;
  }
  return out;
}

router.get('/work-centres', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows } = await pool.query(`
      SELECT w.*,
        ${WEEKLY_CAPACITY} AS week_capacity_hrs,
        COALESCE((
          SELECT SUM(${REMAINING_OP_HOURS})
            FROM production_operations o
            JOIN production_orders p ON p.id = o.production_order_id AND p.company_id = $1
            LEFT JOIN routing_steps rs ON rs.id = o.routing_step_id
           WHERE o.work_centre_id = w.id AND ${OPEN_OP_ON_OPEN_ORDER}
        ), 0) AS total_load_hrs,
        (SELECT COUNT(*)::int FROM production_operations o
           JOIN production_orders p ON p.id = o.production_order_id AND p.company_id = $1
          WHERE o.work_centre_id = w.id AND ${OPEN_OP_ON_OPEN_ORDER}) AS open_operations,
        (SELECT COUNT(*)::int FROM routing_steps r JOIN bom_headers h ON h.id = r.bom_id
          WHERE r.work_centre_id = w.id AND h.status = 'active') AS routing_steps
      FROM work_centres w
      WHERE (w.company_id = $1 OR w.company_id IS NULL) AND w.status = 'active'
      ORDER BY w.name`, [cid]);
    res.json(rows.map(w => {
      const cap = parseFloat(w.week_capacity_hrs) || 0;
      const load = parseFloat(w.total_load_hrs) || 0;
      return {
        ...w,
        week_capacity_hrs: Math.round(cap * 100) / 100,
        total_load_hrs: Math.round(load * 100) / 100,
        utilization_pct: cap > 0 ? Math.round((load / cap) * 100) : 0,   // >100% = overloaded
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/work-centres', requirePermission('bom', 'add'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Work centre name is required' });
    const nums = wcNumbers(req.body || {});
    const { rows: [dup] } = await pool.query(
      `SELECT id FROM work_centres WHERE company_id = $1 AND LOWER(name) = LOWER($2) AND status = 'active'`, [cid, name]);
    if (dup) return res.status(409).json({ error: `A work centre called "${name}" already exists` });
    // New work centres default to the shift length set in Production → Settings.
    const settings = await getProductionSettings(pool, cid);
    const { rows } = await pool.query(
      `INSERT INTO work_centres
         (company_id, name, department, capacity_hours_per_day, efficiency_pct, working_days_per_week,
          num_machines, cost_per_hour, labour_rate_per_hour, num_operators, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active') RETURNING *`,
      [cid, name, req.body?.department || null,
       nums.capacity_hours_per_day ?? settings.shift_hours_per_day ?? 8,
       nums.efficiency_pct ?? 100, nums.working_days_per_week ?? 5, nums.num_machines ?? 1,
       nums.cost_per_hour ?? 0, nums.labour_rate_per_hour ?? 0, nums.num_operators ?? 1]);
    logAudit({ userId: req.user?.id, module: 'production', recordId: rows[0].id, recordType: 'work_centre', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* PUT — partial: a field left out keeps its value (it used to reset cost and
 * capacity to defaults whenever only the name was sent). */
router.put('/work-centres/:id', requirePermission('bom', 'edit'), captureBefore('work_centres'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const nums = wcNumbers(req.body || {});
    const sets = []; const vals = [];
    if (req.body?.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Work centre name cannot be blank' });
      const { rows: [dup] } = await pool.query(
        `SELECT id FROM work_centres WHERE company_id = $1 AND LOWER(name) = LOWER($2) AND status = 'active' AND id <> $3`,
        [cid, name, req.params.id]);
      if (dup) return res.status(409).json({ error: `A work centre called "${name}" already exists` });
      vals.push(name); sets.push(`name = $${vals.length}`);
    }
    if (req.body?.department !== undefined) { vals.push(req.body.department || null); sets.push(`department = $${vals.length}`); }
    for (const [k, v] of Object.entries(nums)) { vals.push(v); sets.push(`${k} = $${vals.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });
    vals.push(req.params.id, cid);
    const { rows } = await pool.query(
      `UPDATE work_centres SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $${vals.length - 1} AND company_id = $${vals.length}
        RETURNING *`, vals);
    if (!rows.length) return res.status(404).json({ error: 'Work centre not found' });
    // Operations carry a copy of the work-centre name for the Shop Floor.
    if (req.body?.name !== undefined) {
      await pool.query(`UPDATE production_operations SET work_centre_name = $1 WHERE work_centre_id = $2`, [rows[0].name, rows[0].id]);
    }
    res.json(rows[0]);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* Retire — refused while open operations still sit on it; routing steps that
 * point at it are reported so they can be moved. */
router.delete('/work-centres/:id', requirePermission('bom', 'delete'), captureBefore('work_centres'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [{ n }] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM production_operations o
         JOIN production_orders p ON p.id = o.production_order_id AND p.company_id = $2
        WHERE o.work_centre_id = $1 AND ${OPEN_OP_ON_OPEN_ORDER}`, [req.params.id, cid]);
    if (n > 0) return res.status(409).json({ error: `${n} open operation${n === 1 ? '' : 's'} still use this work centre — finish or move them first` });
    const { rows } = await pool.query(
      `UPDATE work_centres SET status='inactive', updated_at=NOW()
        WHERE id=$1 AND company_id=$2 RETURNING id, name`, [req.params.id, cid]);
    if (!rows.length) return res.status(404).json({ error: 'Work centre not found' });
    const { rows: [{ steps }] } = await pool.query(
      `SELECT COUNT(*)::int AS steps FROM routing_steps WHERE work_centre_id = $1`, [req.params.id]);
    logAudit({ userId: req.user?.id, module: 'production', recordId: rows[0].id, recordType: 'work_centre', action: 'delete', oldData: req.before || null, req });
    res.json({ success: true, routing_steps_still_pointing: steps });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /capacity/check ── */
router.post('/capacity/check', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { orders = [], start_date, end_date } = req.body;
    const days = Math.max(1, Math.round(
      (new Date(end_date) - new Date(start_date)) / (1000 * 60 * 60 * 24)
    ));
    const { rows: wcs } = await pool.query(
      `SELECT * FROM work_centres WHERE status=$1 AND (company_id=$2 OR company_id IS NULL)`,
      ['active', cid]
    );
    const results = [];
    for (const wc of wcs) {
      const availableHrs = parseFloat(wc.capacity_hours_per_day) * days;
      let requiredHrs = 0;
      for (const order of orders) {
        if (order.bom_id) {
          const { rows: steps } = await pool.query(
            `SELECT COALESCE(SUM(std_time_hrs),0) * $1 as hrs
             FROM routing_steps WHERE bom_id=$2 AND work_centre_id=$3`,
            [order.quantity || 1, order.bom_id, wc.id]
          );
          requiredHrs += parseFloat(steps[0]?.hrs || 0);
        }
      }
      const loadPct = availableHrs > 0 ? (requiredHrs / availableHrs) * 100 : 0;
      results.push({
        work_centre: wc.name,
        work_centre_id: wc.id,
        available_hrs: availableHrs,
        required_hrs: parseFloat(requiredHrs.toFixed(2)),
        load_pct: Math.round(loadPct),
        overloaded: loadPct > 100,
        status: loadPct > 100 ? 'overloaded' : loadPct > 80 ? 'near_capacity' : 'available',
      });
    }
    res.json({
      date_range: { start_date, end_date, days },
      work_centres: results,
      overloaded_centres: results.filter(r => r.overloaded).map(r => r.work_centre),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Routing steps ── */
router.post('/bom/:id/routing', requirePermission('bom', 'edit'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [bom] } = await pool.query('SELECT frozen_at FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    if (bom?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    const { step_no, operation, work_centre_id, std_time_hrs, setup_time_hrs, is_inspection, description } = req.body;
    if (!operation || !String(operation).trim()) {
      return res.status(400).json({ error: 'Operation is required' });
    }
    // Coerce numeric inputs — the "— None —" work-centre option and blank time
    // fields arrive as empty strings, which INTEGER/NUMERIC columns reject.
    const safeStepNo = Number.parseInt(step_no, 10);
    let safeWcId     = Number.parseInt(work_centre_id, 10);
    if (Number.isNaN(safeWcId) && (work_centre_id === undefined || work_centre_id === null)) {
      // Nothing chosen at all → the default work centre from Production → Settings.
      safeWcId = Number.parseInt((await getProductionSettings(pool, cid)).default_work_centre, 10);
    }
    const safeStd    = Number.parseFloat(std_time_hrs);
    const safeSetup  = Number.parseFloat(setup_time_hrs);
    const { rows } = await pool.query(
      `INSERT INTO routing_steps (bom_id, step_no, operation, work_centre_id, std_time_hrs, setup_time_hrs, is_inspection, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        req.params.id,
        Number.isNaN(safeStepNo) ? 1 : safeStepNo,
        String(operation).trim(),
        Number.isNaN(safeWcId) ? null : safeWcId,
        Number.isNaN(safeStd) ? 0 : safeStd,
        Number.isNaN(safeSetup) ? 0 : safeSetup,
        is_inspection || false,
        description || null,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Update routing step ── */
router.put('/bom/routing/:stepId', requirePermission('bom', 'edit'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [step] } = await pool.query(
      'SELECT h.frozen_at FROM routing_steps s JOIN bom_headers h ON h.id = s.bom_id WHERE s.id=$1 AND h.company_id=$2',
      [req.params.stepId, cid]
    );
    if (!step) return res.status(404).json({ error: 'Routing step not found' });
    if (step?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    const { step_no, operation, work_centre_id, std_time_hrs, setup_time_hrs, is_inspection, description } = req.body;
    const safeStepNo = Number.parseInt(step_no, 10);
    const safeWcId   = Number.parseInt(work_centre_id, 10);
    const safeStd    = Number.parseFloat(std_time_hrs);
    const safeSetup  = Number.parseFloat(setup_time_hrs);
    const { rows } = await pool.query(
      `UPDATE routing_steps
       SET step_no=$1, operation=$2, work_centre_id=$3, std_time_hrs=$4,
           setup_time_hrs=$5, is_inspection=$6, description=$7
       WHERE id=$8 RETURNING *`,
      [
        Number.isNaN(safeStepNo) ? 1 : safeStepNo,
        operation,
        Number.isNaN(safeWcId) ? null : safeWcId,
        Number.isNaN(safeStd) ? 0 : safeStd,
        Number.isNaN(safeSetup) ? 0 : safeSetup,
        is_inspection || false,
        description || null,
        req.params.stepId,
      ]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/bom/routing/:stepId', requirePermission('bom', 'delete'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [step] } = await pool.query(
      'SELECT h.frozen_at FROM routing_steps s JOIN bom_headers h ON h.id = s.bom_id WHERE s.id=$1 AND h.company_id=$2',
      [req.params.stepId, cid]
    );
    if (!step) return res.status(404).json({ error: 'Routing step not found' });
    if (step?.frozen_at) return res.status(400).json({ error: 'BOM is frozen — raise an ECN to create a new version' });
    await pool.query('DELETE FROM routing_steps WHERE id=$1', [req.params.stepId]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── POST /bom/import-csv — bulk BOM import from CSV ── */
router.post('/bom/import-csv', requirePermission('bom', 'add'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const csvText = req.body?.csv || '';
    if (!csvText.trim()) return res.status(400).json({ error: 'No CSV content provided' });

    const lines = csvText.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return res.status(400).json({ error: 'CSV must have a header row and at least one data row' });

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/[^a-z_]/g, '_'));
    const rows = lines.slice(1).map(line => {
      const vals = line.split(',').map(v => v.trim().replace(/^"|"$/g, ''));
      const obj = {};
      headers.forEach((h, i) => { obj[h] = vals[i] || ''; });
      return obj;
    });

    // Group rows by finished_product
    const bomMap = {};
    rows.forEach(r => {
      const product = r.finished_product || r.product || '';
      if (!product) return;
      if (!bomMap[product]) bomMap[product] = { quantity: r.quantity || '1', unit: r.unit || 'Nos', components: [] };
      if (r.component_name || r.component) {
        bomMap[product].components.push({
          component_name: r.component_name || r.component || '',
          qty: parseFloat(r.component_qty || r.qty || 1),
          unit: r.component_unit || r.unit || 'pcs',
          unit_cost: parseFloat(r.unit_cost || 0),
          wastage_pct: parseFloat(r.wastage_pct || 0),
        });
      }
    });

    const created = [];
    const errors = [];
    const client = await pool.connect();
    try {
      for (const [product, data] of Object.entries(bomMap)) {
        try {
          // Product and components must match an Item Master item by exact code
          // or name (bomItems.js). Any miss skips this BOM and is reported, so
          // no BOM is created with lines the stores can't see.
          const fg = await resolveItem(client, cid, { name: product });
          const matched = [];
          const unlinked = [];
          for (const comp of data.components) {
            const it = await resolveItem(client, cid, { name: comp.component_name });
            if (it) matched.push({ comp, it }); else unlinked.push(comp.component_name);
          }
          if (!fg || unlinked.length) {
            errors.push({ product, error: [
              !fg ? `finished product "${product}" is not in the Item Master` : null,
              unlinked.length ? `not in the Item Master: ${unlinked.join(', ')}` : null,
            ].filter(Boolean).join('; ') + ' — add them in Inventory → Items, then import again' });
            continue;
          }
          await client.query('BEGIN');
          const bomNumber = await nextBomNumber(client, cid).catch(() => null);
          const { rows: [newBom] } = await client.query(
            `INSERT INTO bom_headers (company_id, product_id, product_name, version, status, notes, bom_number)
             VALUES ($1,$2,$3,1,'draft','Imported from CSV',$4) RETURNING *`,
            [cid, fg.id, fg.item_name, bomNumber]
          );
          for (const { comp, it } of matched) {
            await client.query(
              `INSERT INTO bom_lines (bom_id, component_id, component_name, qty, unit, unit_cost, level, company_id)
               VALUES ($1,$2,$3,$4,$5,$6,1,(SELECT company_id FROM bom_headers WHERE id = $1))`,
              [newBom.id, it.id, it.item_name, comp.qty,
               comp.unit || it.unit_of_measure || 'pcs',
               comp.unit_cost || Number(it.standard_cost) || 0]
            );
          }
          await client.query('COMMIT');
          created.push({ product, bom_id: newBom.id, bom_number: newBom.bom_number, product_linked: true,
                         components: data.components.length, unlinked_components: [] });
        } catch (err) {
          await client.query('ROLLBACK');
          errors.push({ product, error: err.message });
        }
      }
    } finally {
      client.release();
    }

    res.json({ created: created.length, errors, details: created });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ── Document & Signature Traceability (Phase 30F) ─────────────────────── */
router.get('/bom/:id/documents', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [bom] } = await pool.query('SELECT id FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    const { rows } = await pool.query(
      `SELECT * FROM document_master
       WHERE linked_entity_type = 'bom' AND linked_entity_id = $1
         AND deleted_at IS NULL
       ORDER BY revision DESC`,
      [req.params.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/bom/:id/signatures', requirePermission('bom', 'view'), async (req, res) => {
  try {
    if (req.scope === null) return res.status(403).json({ error: 'Company scope required' });
    const cid = req.scope?.company_id;
    const { rows: [bom] } = await pool.query('SELECT id FROM bom_headers WHERE id=$1 AND company_id=$2', [req.params.id, cid]);
    if (!bom) return res.status(404).json({ error: 'BOM not found' });
    const { rows } = await pool.query(
      `SELECT s.*,
         (SELECT json_agg(al ORDER BY al.occurred_at)
          FROM signature_audit_log al WHERE al.signing_id = s.id) AS audit_trail
       FROM document_signings s
       WHERE s.linked_entity_type = 'bom' AND s.linked_entity_id = $1
       ORDER BY s.created_at`,
      [req.params.id]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
