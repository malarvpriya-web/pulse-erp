import express from 'express';
import pool from '../../shared/db.js';
import itemRepo, { ItemValidationError } from '../repositories/inventoryItem.repository.js';
import { respondError } from '../../../shared/pgErrors.js';
import stockLedgerRepo from '../repositories/stockLedger.repository.js';
import rmIssueService from '../services/rmIssue.service.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';
import { validate } from '../../../services/ValidationEngineService.js';
import { evaluateRules } from '../../../services/RuleEngineService.js';
import { logAudit } from '../../../services/AuditService.js';
import { idDimension } from '../../../shared/dashboardFilters.js';
import purchaseRequestRepo from '../../procurement/repositories/purchaseRequest.repository.js';
import { companyOf, employeeOf } from '../../../shared/scope.js';
import advInventoryRouter from './advancedInventory.routes.js';
import serialNumbersRouter from './serialNumbers.routes.js';
import componentCatalogRouter from './componentCatalog.routes.js';
import itemSourcingRouter from './itemSourcing.routes.js';
import planningRouter from './planning.routes.js';
import scmOpsRouter from './scmOperations.routes.js';
import { postStock } from '../../production/subcontracting.routes.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { authorizeIssue } from '../services/stockAvailability.service.js';
import { storeScope, storeFilter, seesAllStores, assertStoreAccess, resolveStoreForWrite, ALL_STORE_ROLES } from '../services/storeAccess.service.js';
import { suggestedOrderQuantity, getAbcClassification, recomputePlanningParameters } from '../services/inventoryPlanning.service.js';
import { demandQtySql, demandValueSql, demandRowSql, issueRowSql } from '../services/ledgerSemantics.js';

const router = express.Router();

// =====================================================
// INVENTORY ITEMS
// =====================================================
router.post('/items', requirePermission('inventory', 'add'), async (req, res) => {
  try {
    const { valid, errors } = await validate('inventory', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'inventory', errors });
    const itemCode = await itemRepo.getNextCode();
    const item = await itemRepo.create({ ...req.body, item_code: itemCode, company_id: companyOf(req) });
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: item.id, recordType: 'inventory_item', action: 'create', newData: item, req });
    const ruleResults = await evaluateRules('inventory', item).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    res.status(201).json({ ...item, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
  } catch (error) {
    itemWriteError(res, error);
  }
});

router.get('/items', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const items = await itemRepo.findAll({ ...req.query, company_id: req.scope?.company_id ?? null });
    res.json(items);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/items/:id', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const item = await itemRepo.findById(req.params.id, req.scope?.company_id ?? null);
    if (!item) {
      return res.status(404).json({ error: 'Item not found' });
    }
    res.json(item);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// A PARTIAL update — only the supplied fields are written (see
// inventoryItem.repository update()). Inventory Intelligence's "Save Rule"
// sends three fields; Item Master sends its whole form. Both now work, and an
// invalid or unknown field is a 422 naming the field instead of a 500.
router.put('/items/:id', requirePermission('inventory', 'edit'), async (req, res) => {
  try {
    const company_id = companyOf(req);
    const { valid, errors } = await validate('inventory', req.body, { partial: true });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'inventory', errors });
    const oldItem = await itemRepo.findById(req.params.id, company_id);
    if (!oldItem) return res.status(404).json({ error: 'Item not found' });
    const item = await itemRepo.update(req.params.id, req.body, company_id, oldItem);
    if (!item) return res.status(404).json({ error: 'Item not found or access denied' });
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: req.params.id, recordType: 'inventory_item', action: 'update', oldData: oldItem, newData: item, req, company_id: oldItem.company_id });
    const ruleResults = await evaluateRules('inventory', item).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    res.json({ ...item, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
  } catch (error) {
    itemWriteError(res, error);
  }
});

/** Field validation -> 422 with field errors (the validate() shape); a database
 *  constraint -> its 4xx (pgErrors); anything else -> 500. */
function itemWriteError(res, error) {
  if (error instanceof ItemValidationError) {
    return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'inventory',
                                  message: error.message, errors: error.errors });
  }
  return respondError(res, error);
}

router.delete('/items/:id', requirePermission('inventory', 'delete'), async (req, res) => {
  try {
    const company_id = req.scope?.company_id ?? null;
    const deleted = await itemRepo.softDelete(req.params.id, company_id);
    if (!deleted) return res.status(404).json({ error: 'Item not found' });
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: req.params.id, recordType: 'inventory_item', action: 'delete', req });
    res.json({ message: 'Item deleted', id: deleted.id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// WAREHOUSES
// =====================================================
// Stores (warehouses). Each department can have its own store; new ones are
// added from Warehouse & Stores → Stores. Who may work which store is decided
// in services/storeAccess.service.js.
//
// GET /warehouses            → the stores this user may work (every picker uses it)
// GET /warehouses?scope=all  → every store of the company, each with can_operate
//                              (transfer destinations, the Stores master)
const STORE_SELECT = `
  SELECT w.*, md.name AS department_name,
         (SELECT COUNT(*)::int FROM warehouse_members wm WHERE wm.warehouse_id = w.id) AS member_count
    FROM warehouses w
    LEFT JOIN master_departments md ON md.id = w.department_id`;

router.get('/warehouses', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows } = await pool.query(
      `${STORE_SELECT}
        WHERE ($1::int IS NULL OR w.company_id = $1) AND w.deleted_at IS NULL
        ORDER BY w.warehouse_name`,
      [companyId]
    );
    const scope = await storeScope(req);
    const marked = rows.map(w => ({ ...w, can_operate: scope.all || scope.ids.includes(Number(w.id)) }));
    res.json(req.query.scope === 'all' ? marked : marked.filter(w => w.can_operate));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/** Resolve department_id from the body: a number, '' / null (= common store), or absent. */
async function departmentFromBody(body) {
  if (!('department_id' in body)) return { given: false };
  const raw = body.department_id;
  if (raw === '' || raw == null) return { given: true, id: null, name: null };
  const id = parseInt(raw, 10);
  if (!Number.isFinite(id)) throw Object.assign(new Error('department_id must be a department'), { status: 422 });
  const { rows: [d] } = await pool.query('SELECT id, name FROM master_departments WHERE id = $1', [id]);
  if (!d) throw Object.assign(new Error('That department does not exist'), { status: 422 });
  return { given: true, id: d.id, name: d.name };
}

/** The free-text tag the Stores Cost Analysis groups by, derived from the department name. */
// The short store tag other code keys on (production postings look for
// 'production', service for 'service', the cost report labels admin/rnd/scm).
// A department with no short code keeps its lower-cased name.
const DEPT_TAGS = [
  [/^admin/, 'admin'], [/^service/, 'service'], [/^r\s*&?\s*d$|^research/, 'rnd'],
  [/^production|^manufactur/, 'production'], [/^procure|^purchas|^scm|^supply/, 'scm'],
];
const departmentTag = (name) => {
  if (!name) return 'general';
  const n = String(name).trim().toLowerCase();
  const hit = DEPT_TAGS.find(([re]) => re.test(n));
  return hit ? hit[1] : n;
};

router.post('/warehouses', requirePermission('inventory', 'add'), async (req, res) => {
  const { warehouse_name, warehouse_code, warehouse_type, location, capacity } = req.body;
  if (!warehouse_name?.trim()) {
    return res.status(422).json({ error: 'Store name is required' });
  }
  if (!seesAllStores(req)) {
    return res.status(403).json({ error: 'Only an inventory admin can add a store.' });
  }
  try {
    const companyId = companyOf(req);
    if (companyId == null) return res.status(422).json({ error: 'Pick a company before adding a store.' });
    const dept = await departmentFromBody(req.body);
    const result = await pool.query(
      `INSERT INTO warehouses (name, warehouse_name, warehouse_code, warehouse_type, location, capacity,
                               company_id, status, department_id, department)
       VALUES ($1, $1, $2, $3, $4, $5, $6, 'active', $7, $8)
       RETURNING *`,
      [
        warehouse_name.trim(),
        warehouse_code?.trim().toUpperCase() || null,
        warehouse_type?.trim() || null,
        location?.trim() || null,
        (() => { const n = parseInt(capacity, 10); return isNaN(n) ? null : n; })(),
        companyId,
        dept.given ? dept.id : null,
        dept.given ? departmentTag(dept.name) : (req.body.department?.trim() || 'general'),
      ]
    );
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: result.rows[0].id, recordType: 'warehouse', action: 'create', newData: result.rows[0], req });
    res.status(201).json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A store with that code already exists' });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

// `name` and `warehouse_name` are kept in lockstep — the POST above writes the
// same value to both ($1 twice), and every read orders by warehouse_name, so a
// rename that touched only one column would leave the store sorted under its
// old name.
router.put('/warehouses/:id', requirePermission('inventory', 'edit'), async (req, res) => {
  const { warehouse_name, warehouse_code, warehouse_type, location, capacity, status, department } = req.body;
  if (warehouse_name !== undefined && !warehouse_name?.trim()) {
    return res.status(422).json({ error: 'Store name cannot be blank' });
  }
  if (!seesAllStores(req)) {
    return res.status(403).json({ error: 'Only an inventory admin can change a store.' });
  }
  try {
    const companyId = companyOf(req);
    const dept = await departmentFromBody(req.body);
    const sets = [];
    const vals = [];
    const push = (frag, val) => { vals.push(val); sets.push(`${frag} = $${vals.length}`); };

    if (warehouse_name !== undefined) {
      push('warehouse_name', warehouse_name.trim());
      push('name',           warehouse_name.trim());
    }
    if (warehouse_code !== undefined) push('warehouse_code', warehouse_code?.trim().toUpperCase() || null);
    if (warehouse_type !== undefined) push('warehouse_type', warehouse_type?.trim() || null);
    if (location       !== undefined) push('location',       location?.trim() || null);
    if (dept.given) {
      push('department_id', dept.id);
      push('department',    departmentTag(dept.name));
    } else if (department !== undefined) {
      push('department', department?.trim() || null);
    }
    if (status !== undefined) {
      const st = String(status || 'active').trim().toLowerCase();
      if (!['active', 'inactive'].includes(st)) return res.status(422).json({ error: 'status must be active or inactive' });
      push('status', st);
    }
    if (capacity       !== undefined) {
      const n = parseInt(capacity, 10);
      push('capacity', isNaN(n) ? null : n);
    }
    if (sets.length === 0) return res.status(422).json({ error: 'No updatable fields supplied' });

    vals.push(req.params.id);
    const idParam = `$${vals.length}`;
    let where = `id = ${idParam} AND deleted_at IS NULL`;
    if (companyId != null) { vals.push(companyId); where += ` AND company_id = $${vals.length}`; }

    const result = await pool.query(
      `UPDATE warehouses SET ${sets.join(', ')} WHERE ${where} RETURNING *`,
      vals
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Store not found' });
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: req.params.id, recordType: 'warehouse', action: 'update', newData: result.rows[0], req });
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A store with that code already exists' });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Soft delete. 17 tables carry a warehouse_id FK, so a hard delete would either
// fail on the constraint or orphan stock history. A store that still holds
// stock is refused outright — retiring it would hide that stock from every
// summary while the ledger rows kept pointing at it. Stock is read from BOTH the
// ledger (every item) and the lots, because a store can hold stock that was
// never received as a lot.
router.delete('/warehouses/:id', requirePermission('inventory', 'delete'), async (req, res) => {
  try {
    if (!seesAllStores(req)) {
      return res.status(403).json({ error: 'Only an inventory admin can retire a store.' });
    }
    const companyId = companyOf(req);
    const { rows: [stock] } = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM (
            SELECT item_id FROM stock_ledger WHERE warehouse_id = $1
             GROUP BY item_id HAVING ABS(SUM(COALESCE(quantity_in,0) - COALESCE(quantity_out,0))) > 0.0001) x)::int AS ledger_items,
         (SELECT COALESCE(SUM(quantity_available), 0) FROM inventory_batches
           WHERE warehouse_id = $1 AND deleted_at IS NULL AND COALESCE(quantity_available, 0) > 0) AS lot_qty,
         (SELECT COUNT(*) FROM warehouse_transfers
           WHERE (from_warehouse_id = $1 OR to_warehouse_id = $1) AND status = 'in-transit' AND deleted_at IS NULL)::int AS in_transit`,
      [req.params.id]
    );
    if (stock.ledger_items > 0 || Number(stock.lot_qty || 0) > 0) {
      return res.status(409).json({
        error: `This store still holds stock (${stock.ledger_items} item${stock.ledger_items === 1 ? '' : 's'}). Transfer or write off the remaining quantity before retiring it.`,
      });
    }
    if (stock.in_transit > 0) {
      return res.status(409).json({ error: 'A transfer to or from this store is still in transit. Receive it first.' });
    }

    const vals = [req.params.id];
    let where = 'id = $1 AND deleted_at IS NULL';
    if (companyId != null) { vals.push(companyId); where += ' AND company_id = $2'; }

    const result = await pool.query(
      `UPDATE warehouses SET deleted_at = NOW(), status = 'inactive' WHERE ${where} RETURNING id, warehouse_name`,
      vals
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Store not found' });
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: req.params.id, recordType: 'warehouse', action: 'delete', req });
    res.json({ success: true, deleted: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Store members: people given a store outside their own department ────────
async function storeInScope(req, id) {
  const companyId = companyOf(req);
  const { rows: [w] } = await pool.query(
    `SELECT id, company_id FROM warehouses
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
    [id, companyId]
  );
  return w || null;
}

// Everyone who can work the store and why: its department's staff, its listed
// members, or — for a common store — everyone with inventory access.
router.get('/warehouses/:id/members', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const store = await storeInScope(req, req.params.id);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    const { rows: members } = await pool.query(
      `SELECT wm.id, wm.user_id, wm.created_at, u.email,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), ''), u.email) AS name,
              e.department
         FROM warehouse_members wm
         JOIN users u ON u.id = wm.user_id
         LEFT JOIN employees e ON e.id = u.employee_id
        WHERE wm.warehouse_id = $1
        ORDER BY name`,
      [store.id]
    );
    res.json({ members, all_store_roles: ALL_STORE_ROLES });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Replace the member list in one go: { user_ids: [...] }.
router.put('/warehouses/:id/members', requirePermission('inventory', 'edit'), async (req, res) => {
  if (!seesAllStores(req)) {
    return res.status(403).json({ error: 'Only an inventory admin can change who works a store.' });
  }
  const ids = Array.isArray(req.body?.user_ids)
    ? [...new Set(req.body.user_ids.map(v => parseInt(v, 10)).filter(Number.isFinite))]
    : null;
  if (!ids) return res.status(422).json({ error: 'user_ids must be a list' });
  const client = await pool.connect();
  try {
    const store = await storeInScope(req, req.params.id);
    if (!store) return res.status(404).json({ error: 'Store not found' });
    await client.query('BEGIN');
    // Only users of the store's own company may be added.
    if (ids.length) {
      const { rows } = await client.query(
        `SELECT u.id FROM users u
          WHERE u.id = ANY($1::int[]) AND u.is_active
            AND (u.company_id = $2 OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $2))`,
        [ids, store.company_id]
      );
      if (rows.length !== ids.length) {
        await client.query('ROLLBACK');
        return res.status(422).json({ error: 'Some of those people are not active users of this company.' });
      }
    }
    await client.query('DELETE FROM warehouse_members WHERE warehouse_id = $1 AND NOT (user_id = ANY($2::int[]))', [store.id, ids]);
    for (const uid of ids) {
      await client.query(
        `INSERT INTO warehouse_members (company_id, warehouse_id, user_id, created_by)
         VALUES ($1, $2, $3, $4) ON CONFLICT (warehouse_id, user_id) DO NOTHING`,
        [store.company_id, store.id, uid, req.user?.userId ?? null]
      );
    }
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: store.id, recordType: 'warehouse_members', action: 'update', newData: { user_ids: ids }, req });
    res.json({ success: true, count: ids.length });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// What the signed-in user may do with stores: manage all of them, or work the listed ones.
router.get('/store-access/me', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const scope = await storeScope(req);
    res.json({ manage_all: scope.all, store_ids: scope.all ? null : scope.ids, all_store_roles: ALL_STORE_ROLES });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// People who can be added to a store: active users of the company.
router.get('/store-member-options', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows } = await pool.query(
      `SELECT u.id, u.email,
              COALESCE(NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), ''), u.email) AS name,
              e.department
         FROM users u
         LEFT JOIN employees e ON e.id = u.employee_id
        WHERE u.is_active
          AND ($1::int IS NULL OR u.company_id = $1
               OR EXISTS (SELECT 1 FROM user_scope us WHERE us.user_id = u.id AND us.company_id = $1))
        ORDER BY name
        LIMIT 2000`,
      [companyId]
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// STOCK SUMMARY & REPORTS
// =====================================================
router.get('/stock/summary', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const stores = await storeFilter(req);
    const summary = await stockLedgerRepo.getStockSummary({
      ...req.query, company_id: companyOf(req), warehouse_ids: stores ?? undefined,
    });
    res.json(summary);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/stock/low-stock', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const lowStock = await stockLedgerRepo.getLowStockItems(req.scope?.company_id ?? null);
    res.json(lowStock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Company scope for routes that post or read stock on a caller's behalf (stock
// movement, RM issues). A caller with no company may proceed only when
// verifyToken marked the scope explicitly global (a super admin), and then a new
// posting takes its warehouse's company. Anyone else with no company is refused
// here, because null would mean "every tenant" in the repositories' predicates.
const companyScope = (req, res, next) => {
  const companyId = companyOf(req);
  if (companyId == null && req.scope?.isGlobal !== true) {
    return res.status(403).json({ error: 'No company is assigned to this login.', code: 'NO_COMPANY_SCOPE' });
  }
  req.scopeCompanyId = companyId;
  next();
};

// Stock Add / Remove — single-item transactional stock movement
router.post('/stock/movement', requirePermission('inventory', 'add'), companyScope, async (req, res) => {
  const { item_id, warehouse_id, movement_type, quantity, rate = 0, reference, notes, reservation_id = null } = req.body;
  if (!item_id || !warehouse_id || !movement_type || !quantity) {
    return res.status(422).json({ error: 'item_id, warehouse_id, movement_type, and quantity are required' });
  }
  const qty = parseFloat(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(422).json({ error: 'quantity must be a positive number' });
  }
  const isIN = movement_type === 'IN';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // The item and the warehouse must belong to one company — the caller's, or
    // for a super admin the warehouse's — and that is the company the ledger
    // row is filed under. Checked for IN as well as OUT: a receipt into another
    // company's warehouse inflates its stock and value just as surely as an
    // issue drains it. A company_id in the body is never read.
    let companyId;
    try {
      companyId = await stockLedgerRepo.resolveStockOwnership(client, {
        warehouseId: warehouse_id, itemIds: [item_id], companyId: req.scopeCompanyId,
      });
      await assertStoreAccess(req, warehouse_id, client);
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(err.status || 500).json({ error: err.message });
    }

    if (!isIN) {
      // Free stock only, unless the caller names the reservation they are
      // drawing on. Checking the raw ledger balance here let one order's
      // reserved stock be issued to another.
      try {
        await authorizeIssue(client, { itemId: item_id, warehouseId: warehouse_id, qty, reservationId: reservation_id });
      } catch (err) {
        await client.query('ROLLBACK');
        return res.status(err.status || 422).json({ error: err.message });
      }
    }

    const entry = await stockLedgerRepo.createEntry(client, {
      item_id,
      warehouse_id,
      transaction_type: isIN ? 'receipt' : 'issue',
      quantity_in:  isIN ? qty : 0,
      quantity_out: isIN ? 0   : qty,
      rate: parseFloat(rate) || 0,
      reference_type: 'manual',
      reference_id: null,
      transaction_date: new Date().toISOString().split('T')[0],
      remarks: reference || notes || '',
      created_by: req.user?.employee_id ?? null,
      company_id: companyId,
    });

    await client.query('COMMIT');
    res.status(201).json({ ...entry, movement_type, quantity: qty, reference, notes });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

router.get('/stock/movement', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const { item_id, warehouse_id, start_date, end_date, search, limit, movement_type } = req.query;
    const stores = await storeFilter(req, warehouse_id);

    // When all four legacy params are present, use the precise filtered query.
    // Otherwise use the flexible query that works with any combination of params.
    if (item_id && warehouse_id && start_date && end_date) {
      if (stores && !stores.length) return res.json([]);
      const movement = await stockLedgerRepo.getStockMovement(item_id, warehouse_id, start_date, end_date, companyOf(req));
      return res.json(movement);
    }

    const movements = await stockLedgerRepo.getRecentMovements({
      item_id, warehouse_id, start_date, end_date, search, limit, movement_type,
      company_id: companyOf(req), warehouse_ids: stores ?? undefined,
    });
    res.json(movements);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/stock/valuation', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const cid = companyId != null ? companyId : 0;

    let valuationMethod = 'Weighted Average';
    try {
      const { rows: [cfg] } = await pool.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'inventory' LIMIT 1`, [cid]
      );
      valuationMethod = cfg?.settings?.valuation_method || 'Weighted Average';
    } catch { /* use default */ }

    const valuation = await stockLedgerRepo.getInventoryValuation(req.query.warehouse_id, valuationMethod, companyId);
    res.json({ valuation_method: valuationMethod, items: valuation });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// RM ISSUES
// =====================================================
router.post('/rm-issues', requirePermission('inventory', 'add'), companyScope, async (req, res) => {
  try {
    const { valid, errors } = await validate('inventory', req.body, { partial: false });
    if (!valid) return res.status(422).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', module: 'inventory', errors });
    await assertStoreAccess(req, req.body.warehouse_id);
    const issue = await rmIssueService.createIssue(req.body, req.user?.employee_id ?? null, req.scopeCompanyId);
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: issue.id, recordType: 'rm_issue', action: 'create', newData: issue, req });
    const ruleResults = await evaluateRules('inventory', issue).catch(() => []);
    const ruleAlerts = ruleResults.filter(r => r.triggered);
    res.status(201).json({ ...issue, ...(ruleAlerts.length ? { rule_alerts: ruleAlerts } : {}) });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/rm-issues', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const issues = await rmIssueService.getIssues(req.query, req.scopeCompanyId);
    const stores = await storeFilter(req);
    res.json(stores && Array.isArray(issues) ? issues.filter(r => stores.includes(Number(r.warehouse_id))) : issues);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/rm-issues/:id', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const issue = await rmIssueService.getIssueById(req.params.id, req.scopeCompanyId);
    if (!issue) {
      return res.status(404).json({ error: 'RM Issue not found' });
    }
    res.json(issue);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// STOCK ADJUSTMENTS
// (the old /stock-transfers pair was dead code — zero frontend callers,
// fully duplicated by the live, better-governed warehouse_transfers path
// in warehouse.routes.js — removed rather than left as an unused dupe)
// =====================================================
// Maker-checker: creation only records the request (status='pending') and
// never touches stock_ledger/inventory_items — a separate approver
// (inventory:approve) posts or rejects it below. Previously this endpoint
// posted to the ledger immediately on a single 'inventory:add' permission,
// the only "correct the books" operation in Inventory without a second
// approval, unlike Cycle Count's real approve-gated /submit route.
router.post('/stock-adjustments', requirePermission('inventory', 'add'), async (req, res) => {
  // Accept both formats:
  //   Array format:  { items: [{item_id, quantity, remarks}], warehouse_id, adjustment_type, adjustment_date, reason, notes }
  //   Flat format:   { item_id, quantity, adjustment_type, reason, notes, reference }   (sent by StockMovements.jsx)
  const body = req.body;

  // Normalise items to array
  const rawItems = Array.isArray(body.items) && body.items.length > 0
    ? body.items
    : [{ item_id: body.item_id, quantity: body.quantity, remarks: body.reason || body.reference || '' }];

  if (!rawItems[0]?.item_id || !rawItems[0]?.quantity) {
    return res.status(422).json({ error: 'item_id and quantity are required' });
  }

  // Normalise adjustment_type: frontend may send 'Addition', 'Deduction', 'Write-off', 'Transfer'
  const typeMap = {
    addition: 'increase', increase: 'increase',
    deduction: 'decrease', decrease: 'decrease',
    'write-off': 'decrease', writeoff: 'decrease',
    transfer: 'decrease',
  };
  const rawType = String(body.adjustment_type || 'increase').toLowerCase().replace(/\s/g, '');
  const adjType = typeMap[rawType] || 'increase';

  // Fallback date to today if not supplied
  const adjDate = body.adjustment_date || new Date().toISOString().split('T')[0];

  // The store is required. It used to fall back to "the first warehouse in the
  // system" — of ANY company — so an adjustment raised without a store landed
  // in whichever tenant's store had the lowest id.
  if (!body.warehouse_id) {
    return res.status(422).json({ error: 'Pick the store this adjustment is for' });
  }
  let store;
  try {
    store = await resolveStoreForWrite(req, body.warehouse_id);
    const itemIds = rawItems.map(i => parseInt(i.item_id, 10));
    const { rows: own } = await pool.query(
      `SELECT id FROM inventory_items WHERE id = ANY($1::int[]) AND company_id = $2 AND deleted_at IS NULL`,
      [itemIds, store.company_id]);
    if (own.length !== new Set(itemIds).size) {
      return res.status(404).json({ error: 'Item not found in this company' });
    }
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
  const warehouseId = store.id;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const adjustmentNumber = `ADJ${Date.now()}`;
    const result = await client.query(
      `INSERT INTO stock_adjustments
         (adjustment_number, warehouse_id, adjustment_date, adjustment_type, reason, notes, status, created_by, company_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8) RETURNING *`,
      [adjustmentNumber, warehouseId, adjDate, adjType, body.reason, body.notes,
       req.user?.employee_id ?? null, store.company_id]
    );
    const adjustment = result.rows[0];

    for (const item of rawItems) {
      const qty = parseFloat(item.quantity);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw Object.assign(new Error(`Invalid quantity: ${item.quantity}`), { status: 422 });
      }

      // Soft pre-check only — a decrease can still be short of stock by the
      // time this is approved, so the binding check happens at approval time.
      if (adjType === 'decrease') {
        const balRes = await client.query(
          `SELECT COALESCE(SUM(quantity_in - quantity_out), 0) AS balance FROM stock_ledger WHERE item_id = $1 AND warehouse_id = $2`,
          [item.item_id, warehouseId]
        );
        const available = parseFloat(balRes.rows[0].balance);
        if (available < qty) {
          throw Object.assign(
            new Error(`Insufficient stock for item ${item.item_id}. Available: ${available}, Requested: ${qty}`),
            { status: 422 }
          );
        }
      }

      await client.query(
        `INSERT INTO stock_adjustment_items (adjustment_id, item_id, quantity, remarks) VALUES ($1, $2, $3, $4)`,
        [adjustment.id, item.item_id, qty, item.remarks || '']
      );
    }

    await client.query('COMMIT');
    res.status(201).json({ ...adjustment, message: 'Adjustment recorded — awaiting approval before stock is affected.' });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.status || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

router.get('/stock-adjustments', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const { status } = req.query;
    const params = [];
    let where = 'WHERE 1=1';
    if (companyOf(req) != null) { params.push(companyOf(req)); where += ` AND sa.company_id = $${params.length}`; }
    if (status) { params.push(status); where += ` AND sa.status = $${params.length}`; }
    const stores = await storeFilter(req, req.query.warehouse_id);
    if (stores) { params.push(stores); where += ` AND sa.warehouse_id = ANY($${params.length}::int[])`; }
    const { rows } = await pool.query(
      `SELECT sa.*, COALESCE(w.warehouse_name, w.name) AS warehouse_name,
              COALESCE(json_agg(json_build_object('item_id', sai.item_id, 'quantity', sai.quantity, 'remarks', sai.remarks))
                FILTER (WHERE sai.id IS NOT NULL), '[]') AS items
         FROM stock_adjustments sa
         LEFT JOIN stock_adjustment_items sai ON sai.adjustment_id = sa.id
         LEFT JOIN warehouses w ON w.id = sa.warehouse_id
         ${where} AND sa.deleted_at IS NULL
         GROUP BY sa.id, w.warehouse_name, w.name
         ORDER BY sa.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/stock-adjustments/:id/approve', requirePermission('inventory', 'approve'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [adj] } = await client.query(
      `SELECT * FROM stock_adjustments WHERE id = $1 AND deleted_at IS NULL
          AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, companyOf(req)]
    );
    if (!adj) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Adjustment not found' }); }
    try { await assertStoreAccess(req, adj.warehouse_id, client); }
    catch (err) { await client.query('ROLLBACK'); return res.status(err.status).json({ error: err.message }); }
    if (adj.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Adjustment is already ${adj.status}` });
    }

    const { rows: items } = await client.query(
      `SELECT item_id, quantity, remarks FROM stock_adjustment_items WHERE adjustment_id = $1`,
      [req.params.id]
    );

    for (const item of items) {
      const qty = parseFloat(item.quantity);
      if (adj.adjustment_type === 'decrease') {
        const { rows: [bal] } = await client.query(
          `SELECT COALESCE(SUM(quantity_in - quantity_out), 0) AS balance FROM stock_ledger WHERE item_id = $1 AND warehouse_id = $2`,
          [item.item_id, adj.warehouse_id]
        );
        if (parseFloat(bal.balance) < qty) {
          throw Object.assign(
            new Error(`Insufficient stock for item ${item.item_id} at approval time. Available: ${bal.balance}, Requested: ${qty}`),
            { status: 422 }
          );
        }
      }
      await postStock(client, {
        itemId: item.item_id,
        warehouseId: adj.warehouse_id,
        inQty: adj.adjustment_type === 'increase' ? qty : 0,
        outQty: adj.adjustment_type === 'decrease' ? qty : 0,
        txnType: 'adjustment',
        refType: 'adjustment',
        refId: adj.id,
        remarks: `Adjustment ${adj.adjustment_number}${item.remarks ? ': ' + item.remarks : ''}`,
        createdBy: req.user?.employee_id ?? null,
        companyId: adj.company_id,
      });
    }

    const { rows: [updated] } = await client.query(
      `UPDATE stock_adjustments SET status='approved', approved_by=$2, approved_at=NOW() WHERE id=$1 RETURNING *`,
      [req.params.id, req.user?.employee_id ?? null]
    );
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: adj.id, recordType: 'stock_adjustment', action: 'approve', req });
    res.json(updated);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.status || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

router.post('/stock-adjustments/:id/reject', requirePermission('inventory', 'approve'), async (req, res) => {
  // Was a plain pool.query select-then-update with no lock, unlike /approve's
  // FOR UPDATE — a concurrent approve could commit between this route's
  // SELECT and UPDATE, letting a reject silently overwrite an
  // already-approved-and-posted adjustment without reversing its ledger
  // entry. Matches /approve's transaction + row-lock pattern now.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [adj] } = await client.query(
      `SELECT status FROM stock_adjustments WHERE id = $1 AND deleted_at IS NULL
          AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, companyOf(req)]
    );
    if (!adj) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Adjustment not found' }); }
    if (adj.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Adjustment is already ${adj.status}` });
    }

    const { rows: [updated] } = await client.query(
      `UPDATE stock_adjustments SET status='rejected', approved_by=$2, approved_at=NOW(), rejection_reason=$3 WHERE id=$1 RETURNING *`,
      [req.params.id, req.user?.employee_id ?? null, req.body?.reason || null]
    );
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: req.params.id, recordType: 'stock_adjustment', action: 'reject', req });
    res.json(updated);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// =====================================================
// ANALYTICS
// =====================================================
router.get('/analytics/consumption-trends', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const trends = await rmIssueService.getConsumptionTrends(start_date, end_date, req.scopeCompanyId);
    res.json(trends);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/dashboard', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const holdingRate = (() => {
      const parsed = Number.parseFloat(process.env.INVENTORY_HOLDING_COST_RATE ?? '0.18');
      if (!Number.isFinite(parsed) || parsed < 0) return 0.18;
      return parsed;
    })();

    const companyId = req.scope?.company_id ?? null;

    // Dashboard filter bar: ?warehouse_id / ?category_id. Deliberately NO period
    // — every figure here is a point-in-time balance (stock on hand, open POs),
    // not period activity, so a date range would be meaningless. The frontend
    // renders the bar with showPeriod={false}.
    const warehouseId = idDimension(req.query, 'warehouse_id');
    const categoryId = idDimension(req.query, 'category_id');

    // $1 company, $2 warehouse, $3 category — each NULL-tolerant. Every query
    // references only what it needs, with its own param list.
    const itemScope = [companyId, categoryId];
    const ledgerScope = [companyId, warehouseId, categoryId];

    const [totalItemsRes, lowStock, totalValueRes, pendingPosRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) as count FROM inventory_items
          WHERE is_active = true AND deleted_at IS NULL
            AND ($1::int IS NULL OR company_id = $1)
            AND ($2::int IS NULL OR category_id = $2)`,
        itemScope
      ),
      stockLedgerRepo.getLowStockItems(companyId),
      // company_id was missing entirely here: total inventory value summed
      // stock_ledger across EVERY tenant, so a scoped user saw the whole
      // installation's stock value (and, via holding cost, a wrong carrying
      // cost). stock_ledger has had a company_id column all along.
      pool.query(
        `SELECT COALESCE(SUM((sl.quantity_in - sl.quantity_out) * sl.rate), 0) as value
           FROM stock_ledger sl
           LEFT JOIN inventory_items ii ON ii.id = sl.item_id
          WHERE ($1::int IS NULL OR sl.company_id = $1)
            AND ($2::int IS NULL OR sl.warehouse_id = $2)
            AND ($3::int IS NULL OR ii.category_id = $3)`,
        ledgerScope
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM purchase_orders
          WHERE status IN ('pending','approved','sent') AND deleted_at IS NULL
            AND ($1::int IS NULL OR company_id = $1)`,
        [companyId]
      ).catch(() => ({ rows: [{ count: 0 }] })),
    ]);

    const totalInventoryValue = parseFloat(totalValueRes.rows[0].value);
    res.json({
      total_items: parseInt(totalItemsRes.rows[0].count),
      low_stock_count: lowStock.length,
      low_stock_items: lowStock.length,
      total_value: totalInventoryValue,
      total_inventory_value: totalInventoryValue,
      holding_cost_rate_annual: holdingRate,
      total_holding_cost_annual: totalInventoryValue * holdingRate,
      total_holding_cost_monthly: (totalInventoryValue * holdingRate) / 12,
      pending_pos: parseInt(pendingPosRes.rows[0].count) || 0,
      warehouse_id: warehouseId,
      category_id: categoryId,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DASHBOARD FILTER OPTIONS
// Warehouses / categories for the dashboard filter bar. Not narrowed by the
// active selection, so picking one doesn't empty the other dropdown.
// =====================================================
router.get('/dashboard/filter-options', requirePermission('inventory', 'view'), async (req, res) => {
  const companyId = req.scope?.company_id ?? null;
  const safe = (sql) => pool.query(sql, [companyId]).catch(() => ({ rows: [] }));
  const [warehouses, categories] = await Promise.all([
    safe(`SELECT id, warehouse_name AS name FROM warehouses
           WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1)
           ORDER BY warehouse_name`),
    // item_categories names the column `name` (not `category_name`).
    safe(`SELECT id, name FROM item_categories
           WHERE deleted_at IS NULL AND is_active = true
             AND ($1::int IS NULL OR company_id = $1)
           ORDER BY name`),
  ]);
  res.json({
    warehouses: warehouses.rows.map(r => ({ value: String(r.id), label: r.name })),
    categories: categories.rows.map(r => ({ value: String(r.id), label: r.name })),
  });
});

// =====================================================
// REORDER ALERTS  (InventoryIntelligence tab 0)
// =====================================================
router.get('/reorder-alerts', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const cid = companyId != null ? companyId : 0;

    // Read auto_generate_pr from company_settings
    let autoCreatePo = false;
    try {
      const { rows: [cfg] } = await pool.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'inventory' LIMIT 1`, [cid]
      );
      autoCreatePo = cfg?.settings?.auto_generate_pr === true;
    } catch { /* use default */ }

    const result = await pool.query(`
      SELECT
        ii.id,
        ii.item_code,
        ii.item_name,
        ii.unit_of_measure,
        ii.reorder_level                                                              AS reorder_point,
        COALESCE(ii.safety_stock, 0)                                                  AS safety_stock,
        COALESCE(ii.lead_time_days, 7)                                                AS lead_time_days,
        ii.preferred_vendor_id,
        v.vendor_name,
        w.id                                                                          AS warehouse_id,
        w.warehouse_name,
        COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)                            AS current_stock,
        COALESCE(inc.qty, 0)                                                          AS incoming_qty,
        COALESCE(rsv.qty, 0)                                                           AS reserved_qty,
        -- The requirement's formula, in full:
        --   available + incoming - reserved  vs  the effective reorder point.
        -- Only on-hand was tested before, so an item already on order alerted
        -- again every night (and the cron raised a second requisition for it),
        -- while stock already promised to a work order still counted as cover.
        COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
          + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0)                                AS available_position,
        ii.reorder_level
          - (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
             + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0))                            AS shortfall,
        ii.eoq, ii.min_order_qty, ii.max_order_qty, ii.lot_size_qty,
        ii.safety_stock_source, ii.reorder_point_source, ii.abc_class
      FROM inventory_items ii
      -- Incoming: ordered and not yet received, on a PO that is still live.
      LEFT JOIN LATERAL (
        SELECT SUM(GREATEST(COALESCE(poi.quantity,0) - COALESCE(poi.received_quantity,0), 0)) AS qty
          FROM purchase_order_items poi
          JOIN purchase_orders po ON po.id = poi.po_id
         WHERE poi.item_id = ii.id
           AND po.deleted_at IS NULL
           AND LOWER(COALESCE(po.status,'')) NOT IN ('cancelled','closed','rejected','draft')
      ) inc ON TRUE
      -- Reserved: promised to a requirement and not yet consumed.
      LEFT JOIN LATERAL (
        SELECT SUM(COALESCE(r.quantity_remaining, r.quantity_reserved, 0)) AS qty
          FROM inventory_reservations r
         WHERE r.item_id = ii.id
           AND LOWER(COALESCE(r.status,'')) IN ('active','partially_consumed')
      ) rsv ON TRUE
      -- Was CROSS JOIN warehouses: every item was tested against every store, so
      -- a store that has never carried an item read 0, which is "below reorder
      -- point", and alerted. With five stores that is four false alerts per item.
      -- reorder_level is an item-level attribute and Pulse has no item x warehouse
      -- planning row, so the honest proxy for "this store carries this item" is
      -- that the store has ledger history for it. An item never stocked anywhere
      -- raises no alert now, which is correct: you cannot be below a reorder point
      -- at a location that does not hold the item.
      JOIN (SELECT DISTINCT item_id, warehouse_id FROM stock_ledger) carried
        ON carried.item_id = ii.id
      JOIN warehouses w ON w.id = carried.warehouse_id AND w.deleted_at IS NULL
      LEFT JOIN stock_ledger sl ON ii.id = sl.item_id AND w.id = sl.warehouse_id
      LEFT JOIN vendors v ON v.id = ii.preferred_vendor_id
      WHERE ii.deleted_at IS NULL AND ii.is_active = true
        AND ii.reorder_level > 0
        AND ($1::INTEGER IS NULL OR ii.company_id = $1)
        AND ($1::INTEGER IS NULL OR w.company_id = $1)
      GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure,
               ii.reorder_level, ii.safety_stock, ii.lead_time_days,
               ii.preferred_vendor_id, v.vendor_name, w.id, w.warehouse_name,
               inc.qty, rsv.qty, ii.eoq, ii.min_order_qty, ii.max_order_qty,
               ii.lot_size_qty, ii.safety_stock_source, ii.reorder_point_source, ii.abc_class
      HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
             + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0) <= ii.reorder_level
      ORDER BY shortfall DESC
    `, [companyId]);

    // The order quantity now comes from EOQ via the single planning service,
    // instead of the `reorder_level * 2` this endpoint used to invent for
    // itself. `reorder_basis` travels with it so the screen can say WHY, and a
    // planner overruling the number knows what they are overruling.
    res.json(result.rows.map(r => {
      const sized = suggestedOrderQuantity(r, r.current_stock, r.incoming_qty);
      return {
        ...r,
        reorder_qty: sized.quantity,
        reorder_basis: sized.basis,
        reorder_capped: sized.capped,
        auto_create_po: autoCreatePo,
      };
    }));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Raise a requisition for each item that has fallen to its reorder point.
 *
 * This is the "Generate PO" button on Inventory Intelligence and the Inventory
 * Report. It had never created a single requisition. Five faults at once:
 *
 *  1. `purchaseRequestRepo.create({…})` was called with ONE argument against a
 *     `create(client, data)` signature, so `client` silently became the data
 *     object and `data` was undefined — the destructure threw on every call
 *     ("Cannot destructure property 'request_number' of 'data'"). The throw was
 *     caught into `failed[]` and the route still answered **HTTP 200**, so the
 *     screen reported "0 purchase request(s) created" as a success.
 *  2. `requested_by_employee_id` fell back to `req.user.userId`, a users.id,
 *     into a column that FKs employees(id) — the recurring trap employeeOf()
 *     exists to prevent. Even a bare arity fix would have FK-violated for the
 *     three active accounts with no employee record.
 *  3. No `company_id`, so the requisition would have been born NULL-company and
 *     invisible to every company-scoped user — the exact defect the reorder
 *     cron was fixed for.
 *  4. `items` was passed but `create()` does not read it, so no
 *     purchase_request_items row was written and `total_amount` would have
 *     stayed 0 — which is the band that auto-approves.
 *  5. `getNextNumber()` took neither the transaction client nor the company, so
 *     the number was drawn outside the unit of work and ignored the company's
 *     configured pr_prefix.
 *
 * Now mirrors reorderPr.cron.js's draftPrFromSuggestion() — the same repository
 * calls in the same transaction — which is why the nightly job worked while the
 * button beside it did not.
 */
router.post('/reorder-alerts/generate-pos', requirePermission('inventory', 'add'), async (req, res) => {
  const { item_ids = [] } = req.body;
  if (!Array.isArray(item_ids) || item_ids.length === 0) {
    return res.status(400).json({ error: 'Select at least one item to raise a requisition for.' });
  }

  const companyId = companyOf(req);
  const requesterEmployeeId = await employeeOf(req, pool);
  const created = [];
  const failed = [];

  for (const id of item_ids) {
    const client = await pool.connect();
    try {
      const { rows: [item] } = await client.query(
        `SELECT id, item_code, item_name, unit_of_measure,
                COALESCE(reorder_level, 0) AS reorder_level,
                COALESCE(standard_cost, 0)  AS standard_cost
           FROM inventory_items
          WHERE id = $1 AND deleted_at IS NULL
            AND ($2::INTEGER IS NULL OR company_id = $2)`,
        [id, companyId]
      );
      if (!item) { failed.push({ item_id: id, error: 'Item not found' }); continue; }

      // Order back up to twice the reorder level, as before — but never zero:
      // an item whose reorder level is unset would otherwise produce a
      // requisition for no quantity, which create() would reject downstream.
      const quantity = Number(item.reorder_level) > 0 ? Number(item.reorder_level) * 2 : 1;

      await client.query('BEGIN');
      const prNumber = await purchaseRequestRepo.getNextNumber(client, companyId);
      const pr = await purchaseRequestRepo.create(client, {
        request_number: prNumber,
        requested_by_employee_id: requesterEmployeeId,
        request_date: new Date(),
        company_id: companyId,
        // Raised from a stock alert, not typed by a buyer: it lands as a draft
        // for review rather than straight into the approval queue, matching
        // what the reorder cron does and what the toast tells the user.
        status: 'draft',
        notes: `Reorder alert: ${item.item_code || item.item_name} is at or below its reorder point.`,
      });
      await purchaseRequestRepo.createItem(client, {
        pr_id: pr.id,
        item_id: item.id,
        item_name: item.item_name,
        quantity,
        // No quote exists yet, so the item's standard cost is the closest
        // honest estimate. recomputeTotal sums quantity x expected_price and
        // that total is what approval routing reads — leaving it 0 would put
        // every reorder in the auto-approve band.
        expected_price: Number(item.standard_cost) || 0,
      });
      await purchaseRequestRepo.recomputeTotal(client, pr.id);
      await client.query('COMMIT');

      created.push(await purchaseRequestRepo.findById(pr.id, companyId));
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      failed.push({ item_id: id, error: err.message });
    } finally {
      client.release();
    }
  }

  res.json({
    purchase_requests: created,
    // Deprecated alias: InventoryIntelligence.jsx still reads `purchase_orders`
    // for its count. These have always been requisitions, never orders.
    purchase_orders: created,
    count: created.length,
    failed,
    failed_count: failed.length,
  });
});

// =====================================================
// ABC ANALYSIS  (InventoryIntelligence tab 2)
// =====================================================
//
// This used to be a SECOND ABC engine: its own SQL Pareto over 12 months of
// quantity_out x ledger rate, hard-coded 70/90, banding on the cumulative AFTER
// the item (so a part holding 80% of value came out B), counting transfers and
// seed-vocabulary rows as consumption, ignoring manual overrides and the
// company's thresholds — and caching the result as JSON in abc_analysis_cache,
// which then went on being served as "the" ABC analysis however stale it was.
//
// Both endpoints now read the classification the planning service computed and
// persisted (getAbcClassification) and shape it into this screen's existing
// contract: { last_computed, stats: {A|B|C: {count, value}}, items: [{ item_id,
// item_code, item_name, annual_consumption_value, cumulative_pct, category }] }.
// `category` is the OPERATIVE class, so a planner's manual override shows here
// exactly as it does everywhere else. Unclassified items (insufficient history,
// never evaluated) are not banded; they are counted in `unclassified_count`.
//
// abc_analysis_cache is no longer read or written. Its rows are left in place
// (historical data is not deleted here), and nothing can present them again.
function abcAnalysisPayload(rows) {
  const stats = { A: { count: 0, value: 0 }, B: { count: 0, value: 0 }, C: { count: 0, value: 0 } };
  const items = [];
  let unclassified = 0;
  let lastComputed = null;
  for (const r of rows) {
    if (r.classified_at && (!lastComputed || new Date(r.classified_at) > new Date(lastComputed))) lastComputed = r.classified_at;
    const cls = r.abc_class ? String(r.abc_class).trim() : null;
    if (!stats[cls]) { unclassified++; continue; }
    const value = r.annual_consumption_value == null ? null : parseFloat(r.annual_consumption_value);
    stats[cls].count++;
    stats[cls].value += value || 0;
    items.push({
      item_id: r.item_id, item_code: r.item_code, item_name: r.item_name,
      annual_consumption_value: value,
      cumulative_pct: r.abc_cumulative_pct == null ? null : parseFloat(r.abc_cumulative_pct),
      category: cls,
      abc_class_source: r.abc_class_source,
      classification_status: r.classification_status,
    });
  }
  if (!items.length) return null;     // same "nothing computed yet" answer as before
  for (const k of Object.keys(stats)) stats[k].value = Math.round(stats[k].value * 100) / 100;
  return { last_computed: lastComputed, stats, items, unclassified_count: unclassified, source: 'planning_classification' };
}

router.get('/abc-analysis', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    res.json(abcAnalysisPayload(await getAbcClassification(companyOf(req))));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// "Run Analysis" now runs THE analysis — the planning recompute — so the button
// and the nightly job can never disagree. That recompute writes EOQ, safety
// stock and reorder points as well as classes, so it takes the same permission
// as POST /planning/recompute (inventory:edit). The old endpoint asked only for
// inventory:view because all it wrote was its own cache. `apply` follows the
// company's auto_apply policy, exactly as the nightly job does.
router.post('/abc-analysis/run', requirePermission('inventory', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { run } = await recomputePlanningParameters({
      companyId: cid, apply: null,
      actor: { id: req.user?.id ?? null, name: req.user?.name || req.user?.username || 'System' },
    });
    const payload = abcAnalysisPayload(await getAbcClassification(cid));
    res.json(payload ? { ...payload, run_no: run?.run_no ?? null } : null);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// SLOW MOVERS  (InventoryIntelligence tab 2)
// =====================================================
router.get('/slow-movers', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const cid = companyId != null ? companyId : 0;

    let slowMoverDays = 90;
    try {
      const { rows: [cfg] } = await pool.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'inventory' LIMIT 1`, [cid]
      );
      const parsed = parseInt(cfg?.settings?.slow_mover_days, 10);
      if (Number.isFinite(parsed) && parsed > 0) slowMoverDays = parsed;
    } catch { /* use default */ }

    const result = await pool.query(`
      SELECT
        ii.id,
        ii.item_code,
        ii.item_name,
        COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)      AS current_stock,
        COALESCE(AVG(NULLIF(sl.rate, 0)), 0)                    AS unit_cost,
        COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
          * COALESCE(AVG(NULLIF(sl.rate, 0)), 0)                AS stock_value,
        -- Last genuine ISSUE (ledgerSemantics): a bin move, transfer, vendor
        -- return or count adjustment does not make a part "moving".
        MAX(CASE WHEN ${issueRowSql('sl')} THEN sl.transaction_date END) AS last_movement_date
      FROM inventory_items ii
      LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
      WHERE ii.deleted_at IS NULL AND ii.is_active = true
        AND ($2::INTEGER IS NULL OR ii.company_id = $2)
      GROUP BY ii.id, ii.item_code, ii.item_name
      HAVING
        COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) > 0
        AND (
          MAX(CASE WHEN ${issueRowSql('sl')} THEN sl.transaction_date END) IS NULL
          OR MAX(CASE WHEN ${issueRowSql('sl')} THEN sl.transaction_date END) < CURRENT_DATE - ($1 || ' days')::INTERVAL
        )
      ORDER BY stock_value DESC
    `, [slowMoverDays, companyId]);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// WAREHOUSE TRANSFERS (staged workflow — InventoryIntelligence tab 1)
// =====================================================
// ── Store-to-store transfers ─────────────────────────────────────────────────
// draft → (dispatch: stock leaves the source) → in-transit → (receive: stock
// arrives at the destination) → received. A draft can be cancelled; an
// in-transit transfer can be cancelled too, which returns the stock to the
// source. Both ledger legs carry the source store's cost, so value moves with
// the goods instead of vanishing (it used to post at ₹0).
//
// Scope: company of the caller (the list used to show every company's
// transfers), and the store rule — the source store's people create, dispatch
// and cancel; the destination store's people receive.
const TRANSFER_SELECT = `
  SELECT wt.*,
         COALESCE(wf.warehouse_name, wf.name)  AS from_warehouse,
         COALESCE(wto.warehouse_name, wto.name) AS to_warehouse,
         (SELECT COALESCE(json_agg(json_build_object(
                    'item_id', (li->>'item_id')::int,
                    'qty', COALESCE((li->>'qty')::numeric, (li->>'quantity')::numeric),
                    'unit_cost', (li->>'unit_cost')::numeric,
                    'item_code', ii.item_code, 'item_name', ii.item_name,
                    'uom', ii.unit_of_measure)), '[]'::json)
            FROM jsonb_array_elements(COALESCE(wt.items::jsonb, '[]'::jsonb)) li
            LEFT JOIN inventory_items ii ON ii.id = (li->>'item_id')::int) AS lines
    FROM warehouse_transfers wt
    LEFT JOIN warehouses wf  ON wt.from_warehouse_id = wf.id
    LEFT JOIN warehouses wto ON wt.to_warehouse_id   = wto.id`;

router.get('/warehouse-transfers', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const params = [companyOf(req)];
    let where = `wt.deleted_at IS NULL AND ($1::int IS NULL OR wt.company_id = $1)`;
    const stores = await storeFilter(req);
    if (stores) {
      params.push(stores);
      where += ` AND (wt.from_warehouse_id = ANY($${params.length}::int[]) OR wt.to_warehouse_id = ANY($${params.length}::int[]))`;
    }
    if (req.query.status) { params.push(String(req.query.status)); where += ` AND wt.status = $${params.length}`; }
    if (req.query.warehouse_id) {
      params.push(parseInt(req.query.warehouse_id, 10));
      where += ` AND (wt.from_warehouse_id = $${params.length} OR wt.to_warehouse_id = $${params.length})`;
    }
    const { rows } = await pool.query(`${TRANSFER_SELECT} WHERE ${where} ORDER BY wt.created_at DESC`, params);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/** Normalise transfer lines → [{ item_id, qty }] (positive, de-duplicated by item). */
function transferLines(items) {
  const byItem = new Map();
  for (const raw of Array.isArray(items) ? items : []) {
    const itemId = parseInt(raw?.item_id, 10);
    const qty = parseFloat(raw?.qty ?? raw?.quantity);
    if (!Number.isFinite(itemId)) continue;
    if (!Number.isFinite(qty) || qty <= 0) {
      throw Object.assign(new Error('Every line needs a quantity greater than zero'), { status: 422 });
    }
    byItem.set(itemId, (byItem.get(itemId) || 0) + qty);
  }
  return [...byItem].map(([item_id, qty]) => ({ item_id, qty }));
}

router.post('/warehouse-transfers', requirePermission('inventory', 'add'), async (req, res) => {
  try {
    const { from_warehouse_id, to_warehouse_id, notes, transfer_date } = req.body;
    if (!from_warehouse_id || !to_warehouse_id) {
      return res.status(422).json({ error: 'Pick the store to send from and the store to send to' });
    }
    if (String(from_warehouse_id) === String(to_warehouse_id)) {
      return res.status(422).json({ error: 'Source and destination stores must differ' });
    }
    const lines = transferLines(req.body.items);
    if (!lines.length) return res.status(422).json({ error: 'Add at least one item to transfer' });

    // Source: the caller must work it. Destination: any active store of the SAME company.
    const from = await resolveStoreForWrite(req, from_warehouse_id);
    const { rows: [to] } = await pool.query(
      `SELECT id, company_id FROM warehouses WHERE id = $1 AND deleted_at IS NULL`, [to_warehouse_id]);
    if (!to || Number(to.company_id) !== Number(from.company_id)) {
      return res.status(404).json({ error: 'Destination store not found' });
    }
    const { rows: own } = await pool.query(
      `SELECT id FROM inventory_items WHERE id = ANY($1::int[]) AND company_id = $2 AND deleted_at IS NULL`,
      [lines.map(l => l.item_id), from.company_id]);
    if (own.length !== lines.length) return res.status(404).json({ error: 'Item not found in this company' });

    const transferNumber = `WT${Date.now()}`;
    const { rows: [created] } = await pool.query(
      `INSERT INTO warehouse_transfers
         (transfer_number, from_warehouse_id, to_warehouse_id, items, status, transfer_date, notes, created_by, company_id)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8) RETURNING id`,
      [transferNumber, from.id, to.id, JSON.stringify(lines),
       transfer_date || new Date().toISOString().split('T')[0],
       notes || null, req.user?.userId ?? req.user?.id ?? null, from.company_id]
    );
    const { rows: [row] } = await pool.query(`${TRANSFER_SELECT} WHERE wt.id = $1`, [created.id]);
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: created.id, recordType: 'warehouse_transfer', action: 'create', newData: row, req });
    res.status(201).json(row);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

/** Lock a transfer of the caller's company, or throw 404. */
async function lockTransfer(client, req) {
  const { rows: [tx] } = await client.query(
    `SELECT * FROM warehouse_transfers
      WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)
      FOR UPDATE`,
    [req.params.id, companyOf(req)]
  );
  if (!tx) throw Object.assign(new Error('Transfer not found'), { status: 404 });
  return tx;
}

/** Unit cost of an item at a store: open FIFO layers → ledger average → standard cost. */
async function unitCostAt(client, itemId, warehouseId) {
  const { rows: [c] } = await client.query(
    `SELECT
       (SELECT SUM(qty_remaining * unit_cost) / NULLIF(SUM(qty_remaining), 0)
          FROM inventory_fifo_layers
         WHERE item_id = $1 AND warehouse_id = $2 AND qty_remaining > 0) AS layer_cost,
       (SELECT SUM(quantity_in * rate) / NULLIF(SUM(quantity_in), 0)
          FROM stock_ledger WHERE item_id = $1 AND warehouse_id = $2 AND quantity_in > 0 AND rate > 0) AS ledger_cost,
       (SELECT standard_cost FROM inventory_items WHERE id = $1) AS std_cost`,
    [itemId, warehouseId]);
  const v = Number(c.layer_cost ?? c.ledger_cost ?? c.std_cost ?? 0);
  return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0;
}

router.put('/warehouse-transfers/:id/dispatch', requirePermission('inventory', 'edit'), captureBefore('warehouse_transfers'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = await lockTransfer(client, req);
    if (tx.status !== 'draft') throw Object.assign(new Error(`Transfer is already ${tx.status}`), { status: 422 });
    await assertStoreAccess(req, tx.from_warehouse_id, client);

    const lines = transferLines(tx.items);
    if (!lines.length) throw Object.assign(new Error('This transfer has no items'), { status: 422 });
    const costed = [];
    for (const line of lines) {
      // Guard: sufficient UNRESERVED stock in the source store. A transfer moves
      // stock out of the location a reservation was made against, so there is no
      // reservation to draw on here — release the claim first if the stock really
      // is to be moved.
      await authorizeIssue(client, {
        itemId: line.item_id, warehouseId: tx.from_warehouse_id, qty: line.qty, reservationId: null,
      });
      const unitCost = await unitCostAt(client, line.item_id, tx.from_warehouse_id);
      await postStock(client, {
        itemId: line.item_id, warehouseId: tx.from_warehouse_id,
        inQty: 0, outQty: line.qty, rate: unitCost,
        txnType: 'transfer', refType: 'warehouse_transfer', refId: tx.id,
        remarks: `Store transfer ${tx.transfer_number} - dispatched`,
        createdBy: req.user?.employee_id ?? null, companyId: tx.company_id,
        fromWarehouseId: tx.from_warehouse_id, toWarehouseId: tx.to_warehouse_id,
      });
      costed.push({ ...line, unit_cost: unitCost });
    }

    await client.query(
      `UPDATE warehouse_transfers SET status = 'in-transit', items = $2 WHERE id = $1`,
      [tx.id, JSON.stringify(costed)]);
    await client.query('COMMIT');
    const { rows: [row] } = await pool.query(`${TRANSFER_SELECT} WHERE wt.id = $1`, [tx.id]);
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: tx.id, recordType: 'warehouse_transfer', action: 'dispatch', req });
    res.json(row);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(error.status || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

router.put('/warehouse-transfers/:id/receive', requirePermission('inventory', 'edit'), captureBefore('warehouse_transfers'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = await lockTransfer(client, req);
    if (tx.status !== 'in-transit') {
      throw Object.assign(new Error(`Transfer must be in transit to receive (current: ${tx.status})`), { status: 422 });
    }
    await assertStoreAccess(req, tx.to_warehouse_id, client);

    const receivedDate = new Date().toISOString().split('T')[0];
    for (const raw of Array.isArray(tx.items) ? tx.items : []) {
      const qty = parseFloat(raw.qty ?? raw.quantity ?? 0);
      if (!raw.item_id || !qty) continue;
      // Older transfers dispatched before costing carry no unit_cost: fall back
      // to the source store's cost now rather than receiving at ₹0.
      const unitCost = raw.unit_cost != null ? Number(raw.unit_cost)
        : await unitCostAt(client, raw.item_id, tx.from_warehouse_id);
      await postStock(client, {
        itemId: raw.item_id, warehouseId: tx.to_warehouse_id,
        inQty: qty, outQty: 0, rate: unitCost,
        txnType: 'transfer', refType: 'warehouse_transfer', refId: tx.id,
        remarks: `Store transfer ${tx.transfer_number} - received`,
        createdBy: req.user?.employee_id ?? null, companyId: tx.company_id,
        transactionDate: receivedDate,
        fromWarehouseId: tx.from_warehouse_id, toWarehouseId: tx.to_warehouse_id,
      });
    }

    await client.query(
      `UPDATE warehouse_transfers SET status = 'received', received_date = $1 WHERE id = $2`,
      [receivedDate, tx.id]);
    await client.query('COMMIT');
    const { rows: [row] } = await pool.query(`${TRANSFER_SELECT} WHERE wt.id = $1`, [tx.id]);
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: tx.id, recordType: 'warehouse_transfer', action: 'receive', req });
    res.json(row);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(error.status || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Cancel: a draft simply closes; an in-transit transfer returns its stock to the
// source store at the cost it left with.
router.put('/warehouse-transfers/:id/cancel', requirePermission('inventory', 'edit'), captureBefore('warehouse_transfers'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = await lockTransfer(client, req);
    if (!['draft', 'in-transit'].includes(tx.status)) {
      throw Object.assign(new Error(`A ${tx.status} transfer cannot be cancelled`), { status: 422 });
    }
    await assertStoreAccess(req, tx.from_warehouse_id, client);
    if (tx.status === 'in-transit') {
      for (const raw of Array.isArray(tx.items) ? tx.items : []) {
        const qty = parseFloat(raw.qty ?? raw.quantity ?? 0);
        if (!raw.item_id || !qty) continue;
        await postStock(client, {
          itemId: raw.item_id, warehouseId: tx.from_warehouse_id,
          inQty: qty, outQty: 0, rate: Number(raw.unit_cost || 0),
          txnType: 'transfer', refType: 'warehouse_transfer', refId: tx.id,
          remarks: `Store transfer ${tx.transfer_number} - cancelled, returned to source`,
          createdBy: req.user?.employee_id ?? null, companyId: tx.company_id,
          fromWarehouseId: tx.to_warehouse_id, toWarehouseId: tx.from_warehouse_id,
        });
      }
    }
    await client.query(
      `UPDATE warehouse_transfers SET status = 'cancelled',
              notes = CONCAT_WS(' | ', NULLIF(notes, ''), $2::text) WHERE id = $1`,
      [tx.id, req.body?.reason ? `Cancelled: ${String(req.body.reason).slice(0, 300)}` : null]);
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: tx.id, recordType: 'warehouse_transfer', action: 'cancel', req });
    res.json({ success: true, id: tx.id, status: 'cancelled' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(error.status || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// =====================================================
// LANDED COSTS  (InventoryIntelligence tab 3)
// =====================================================
/**
 * `landed_costs` has no company_id of its own, so its tenant is whoever owns the
 * purchase order it is attached to — and this route was not reading that at
 * all. Every caller got every company's freight, duty and insurance, with the
 * PO number and vendor name joined on. Scoping runs through the PO.
 *
 * A row with no po_id has no tenant to derive, so it is visible only to an
 * unscoped caller (superadmin). That is the conservative reading: an
 * unattributable cost is shown to nobody who might mistake it for their own.
 */
router.get('/landed-costs', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const result = await pool.query(`
      SELECT lc.*,
             po.po_number,
             v.vendor_name
      FROM landed_costs lc
      LEFT JOIN purchase_orders po ON lc.po_id = po.id
      LEFT JOIN vendors         v  ON po.supplier_id = v.id
      WHERE $1::int IS NULL OR po.company_id = $1
      ORDER BY lc.created_at DESC
    `, [companyId]);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * A landed cost must attach to a purchase order the caller can actually see.
 *
 * This route used to write `po_id || null` straight through. Nothing checked
 * that the PO existed, and nothing checked whose it was, so the column could
 * hold an id pointing at nothing — which is exactly the state the database was
 * found in: five rows carrying ₹125,000-₹275,000 of freight against po_id
 * 1-5, none of which exist. The TCO engine's observed-freight join
 * (tco.service.loadVendorPerformance) never matched one of them, so every
 * vendor on every comparison silently fell back to the assumed company freight
 * rate. 20260917000002 deleted the orphans and added the missing FK; this is
 * the other half — the FK turns a bad id into a 23503 at the database, and
 * this check turns it into an honest 422 before it gets there, with the tenant
 * boundary enforced on the way.
 */
router.post('/landed-costs', requirePermission('inventory', 'add'), async (req, res) => {
  try {
    const { po_id, freight_cost = 0, customs_duty = 0, insurance = 0, other_charges = 0, allocation_method = 'value' } = req.body;

    // parseFloat('abc') is NaN, and NaN propagates silently through the sum
    // into total_landed_cost, where it becomes the amount allocated across
    // every line of the PO.
    const amounts = { freight_cost, customs_duty, insurance, other_charges };
    const parsed = {};
    for (const [field, raw] of Object.entries(amounts)) {
      const n = raw === '' || raw == null ? 0 : parseFloat(raw);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(422).json({ error: `${field.replace(/_/g, ' ')} must be a number of zero or more.` });
      }
      parsed[field] = n;
    }

    if (!['value', 'qty', 'weight'].includes(allocation_method)) {
      return res.status(422).json({ error: 'Allocation method must be one of: value, qty, weight.' });
    }

    // companyOf-equivalent: req.scope is the only scope that does not fail open
    // across tenants (project_company_of_scope_helper). NULL = superadmin.
    const companyId = req.scope?.company_id ?? null;
    const poId = po_id ? Number(po_id) : null;
    if (po_id && !Number.isInteger(poId)) {
      return res.status(422).json({ error: 'Invalid purchase order id.' });
    }
    if (poId != null) {
      const { rows } = await pool.query(
        `SELECT id FROM purchase_orders
          WHERE id = $1 AND deleted_at IS NULL
            AND ($2::int IS NULL OR company_id = $2)`,
        [poId, companyId]
      );
      // Same 404 whether the PO is missing or belongs to another tenant —
      // distinguishing them confirms the existence of other companies' orders.
      if (!rows.length) {
        return res.status(404).json({ error: 'Purchase order not found.' });
      }
    }

    const total = parsed.freight_cost + parsed.customs_duty + parsed.insurance + parsed.other_charges;
    const result = await pool.query(
      `INSERT INTO landed_costs
         (po_id, freight_cost, customs_duty, insurance, other_charges, total_landed_cost, allocation_method, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [poId, parsed.freight_cost, parsed.customs_duty, parsed.insurance, parsed.other_charges,
       total, allocation_method, req.user.userId ?? req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    // The FK added in 20260917000002 is the backstop if the check above is ever
    // bypassed; report it as the client error it is rather than a 500.
    if (error.code === '23503') {
      return res.status(422).json({ error: 'That purchase order no longer exists.' });
    }
    res.status(500).json({ error: error.message });
  }
});

router.post('/landed-costs/:id/allocate', requirePermission('inventory', 'edit'), async (req, res) => {
  try {
    // Scoped through the PO like the list above — without this, any tenant
    // could allocate another tenant's landed cost across their PO lines.
    const companyId = req.scope?.company_id ?? null;
    const lcRes = await pool.query(
      `SELECT lc.* FROM landed_costs lc
         LEFT JOIN purchase_orders po ON po.id = lc.po_id
        WHERE lc.id = $1 AND ($2::int IS NULL OR po.company_id = $2)`,
      [req.params.id, companyId]
    );
    if (!lcRes.rows[0]) return res.status(404).json({ error: 'Landed cost record not found' });
    const lc = lcRes.rows[0];

    // Fetch PO items if po_id is set, otherwise return generic allocation
    let allocated_items = [];
    if (lc.po_id) {
      const poItems = await pool.query(
        `SELECT poi.*, ii.item_name, ii.item_code
         FROM purchase_order_items poi
         JOIN inventory_items ii ON poi.item_id = ii.id
         WHERE poi.po_id = $1`,
        [lc.po_id]
      );
      const rows = poItems.rows;
      const totalBase = rows.reduce((s, r) => {
        const base = lc.allocation_method === 'qty'
          ? parseFloat(r.quantity || 0)
          : parseFloat(r.total_amount || (r.quantity * r.unit_price) || 0);
        return s + base;
      }, 0);
      allocated_items = rows.map(r => {
        const base = lc.allocation_method === 'qty'
          ? parseFloat(r.quantity || 0)
          : parseFloat(r.total_amount || (r.quantity * r.unit_price) || 0);
        const share = totalBase > 0 ? base / totalBase : 0;
        return {
          item_id: r.item_id,
          item_code: r.item_code,
          item_name: r.item_name,
          allocated_cost: parseFloat((lc.total_landed_cost * share).toFixed(2)),
        };
      });
    }

    const updated = await pool.query(
      `UPDATE landed_costs
       SET status = 'allocated', allocated_at = NOW(), allocated_items = $1
       WHERE id = $2 RETURNING *`,
      [JSON.stringify(allocated_items), req.params.id]
    );
    res.json({ ...updated.rows[0], allocated_items });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// ADVANCED DASHBOARD  (AdvancedInventoryDashboard.jsx)
// =====================================================
router.get('/advanced-dashboard', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const company_id = req.scope?.company_id ?? null;
    // Dashboard filter bar: ?category_id. No period (these are valuations, i.e.
    // point-in-time balances) and no warehouse — only some of the twelve queries
    // below reach stock_ledger, and Postgres rejects a bound-but-unreferenced
    // $n, so a dimension here must be one EVERY query can apply.
    const categoryId = idDimension(req.query, 'category_id');
    // Both params are always bound and always referenced, via the NULL-tolerant
    // form. The previous conditional fragments silently renumbered $n whenever
    // company_id was null.
    const p = [company_id, categoryId];
    const iif = 'AND ($1::int IS NULL OR ii.company_id = $1) AND ($2::int IS NULL OR ii.category_id = $2)';
    const inf = 'AND ($1::int IS NULL OR company_id = $1) AND ($2::int IS NULL OR category_id = $2)';
    const wf  = 'AND ($1::int IS NULL OR w.company_id = $1)';        // warehouses with alias w

    const [
      totalValRes,
      byCategoryRes,
      byWarehouseRes,
      movementRes,
      issuedValueRes,
      currentValueRes,
      turnoverByCatRes,
      agingRes,
      topValueRes,
      topMovementRes,
      deadStockRes,
      warehouseUtilRes,
    ] = await Promise.all([

      // 1. Total stock valuation
      pool.query(`
        SELECT COALESCE(SUM(sq.sv), 0)::numeric AS total_value
        FROM (
          SELECT COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) * COALESCE(ii.standard_cost, 0) AS sv
          FROM inventory_items ii
          LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
          WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
          GROUP BY ii.id, ii.standard_cost
        ) sq
      `, p),

      // 2. Valuation by item_type (category)
      pool.query(`
        SELECT
          COALESCE(ii.item_type, 'Other') AS category,
          COALESCE(SUM(COALESCE(sq.qty, 0) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS value,
          COUNT(DISTINCT ii.id)::int AS item_count
        FROM inventory_items ii
        LEFT JOIN (
          SELECT item_id, COALESCE(SUM(quantity_in - quantity_out), 0) AS qty
          FROM stock_ledger GROUP BY item_id
        ) sq ON sq.item_id = ii.id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
        GROUP BY COALESCE(ii.item_type, 'Other')
        ORDER BY value DESC
      `, p),

      // 3. Valuation by warehouse
      pool.query(`
        SELECT
          w.warehouse_name AS warehouse,
          COALESCE(SUM(COALESCE(sq.qty, 0) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS value,
          COUNT(DISTINCT ii.id)::int AS item_count
        FROM warehouses w
        LEFT JOIN (
          SELECT warehouse_id, item_id, COALESCE(SUM(quantity_in - quantity_out), 0) AS qty
          FROM stock_ledger GROUP BY warehouse_id, item_id
        ) sq ON sq.warehouse_id = w.id
        LEFT JOIN inventory_items ii ON sq.item_id = ii.id AND ii.deleted_at IS NULL ${iif}
        WHERE w.deleted_at IS NULL ${wf}
        GROUP BY w.id, w.warehouse_name
        ORDER BY value DESC
      `, p),

      // 4. Movement trend — last 12 months (receipts vs issues per month)
      pool.query(`
        WITH months AS (
          SELECT generate_series(
            date_trunc('month', NOW() - INTERVAL '11 months'),
            date_trunc('month', NOW()),
            '1 month'::interval
          ) AS m
        )
        SELECT
          to_char(months.m, 'Mon YYYY') AS month,
          COALESCE(SUM(CASE WHEN sl.quantity_in  > 0 THEN sl.quantity_in  END), 0)::numeric AS receipts_qty,
          COALESCE(SUM(CASE WHEN sl.quantity_out > 0 THEN sl.quantity_out END), 0)::numeric AS issues_qty,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS net_change
        FROM months
        LEFT JOIN stock_ledger sl
          ON date_trunc('month', sl.transaction_date) = months.m
          AND sl.item_id IN (
            SELECT id FROM inventory_items WHERE deleted_at IS NULL ${inf}
          )
        GROUP BY months.m
        ORDER BY months.m
      `, p),

      // 5. Issues value last 12 months (numerator for turnover)
      // Demand value per ledgerSemantics (issues less returns, per item, floored
      // at zero) — not every outward row: transfers, bin moves, vendor returns
      // and count losses are not consumption and used to inflate turnover.
      pool.query(`
        SELECT COALESCE(SUM(GREATEST(iv.v, 0)), 0)::numeric AS issues_value
        FROM (
          SELECT sl.item_id, SUM(${demandValueSql('sl')}) AS v
          FROM stock_ledger sl
          JOIN inventory_items ii ON sl.item_id = ii.id
          WHERE ii.deleted_at IS NULL ${iif}
            AND sl.transaction_date >= NOW() - INTERVAL '12 months'
            AND ${demandRowSql('sl')}
          GROUP BY sl.item_id
        ) iv
      `, p),

      // 6. Current inventory value (denominator for turnover)
      pool.query(`
        SELECT COALESCE(SUM(COALESCE(sq.qty, 0) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS current_value
        FROM inventory_items ii
        LEFT JOIN (
          SELECT item_id, COALESCE(SUM(quantity_in - quantity_out), 0) AS qty
          FROM stock_ledger GROUP BY item_id
        ) sq ON sq.item_id = ii.id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
      `, p),

      // 7. Turnover by category
      pool.query(`
        -- Issues are aggregated per item BEFORE the join. Joining raw ledger
        -- rows multiplied every item's current_value by its number of ledger
        -- rows in the window (a fan-out), so the denominator was inflated too.
        SELECT
          COALESCE(ii.item_type, 'Other') AS category,
          COALESCE(SUM(GREATEST(COALESCE(iv.v, 0), 0)), 0)::numeric AS issues_value,
          COALESCE(SUM(COALESCE(sq.qty, 0) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS current_value
        FROM inventory_items ii
        LEFT JOIN (
          SELECT sl.item_id, SUM(${demandValueSql('sl')}) AS v
          FROM stock_ledger sl
          WHERE sl.transaction_date >= NOW() - INTERVAL '12 months'
            AND ${demandRowSql('sl')}
          GROUP BY sl.item_id
        ) iv ON iv.item_id = ii.id
        LEFT JOIN (
          SELECT item_id, COALESCE(SUM(quantity_in - quantity_out), 0) AS qty
          FROM stock_ledger GROUP BY item_id
        ) sq ON sq.item_id = ii.id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
        GROUP BY COALESCE(ii.item_type, 'Other')
      `, p),

      // 8. Stock aging buckets (days since last movement)
      pool.query(`
        WITH stock AS (
          SELECT
            ii.id,
            COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) AS current_stock,
            COALESCE(ii.standard_cost, 0) AS unit_cost,
            MAX(sl.transaction_date) AS last_move
          FROM inventory_items ii
          LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
          WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
          GROUP BY ii.id, ii.standard_cost
          HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) > 0
        )
        SELECT
          CASE
            WHEN last_move IS NULL OR (CURRENT_DATE - last_move::date) > 90 THEN '90+'
            WHEN (CURRENT_DATE - last_move::date) > 60                       THEN '61-90'
            WHEN (CURRENT_DATE - last_move::date) > 30                       THEN '31-60'
            ELSE '0-30'
          END AS bucket,
          COUNT(*)::int AS count,
          COALESCE(SUM(current_stock * unit_cost), 0)::numeric AS value
        FROM stock
        GROUP BY bucket
      `, p),

      // 9. Top 5 items by stock value
      pool.query(`
        SELECT
          ii.item_code,
          ii.item_name,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          COALESCE(ii.standard_cost, 0)::numeric AS unit_cost,
          (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) * COALESCE(ii.standard_cost, 0))::numeric AS stock_value
        FROM inventory_items ii
        LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.standard_cost
        HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) * COALESCE(ii.standard_cost, 0) > 0
        ORDER BY stock_value DESC
        LIMIT 5
      `, p),

      // 10. Top 5 items by movement count (last 30 days)
      pool.query(`
        SELECT
          ii.item_code,
          ii.item_name,
          COUNT(sl.id)::int AS movement_count,
          COALESCE(SUM(sl.quantity_in + sl.quantity_out), 0)::numeric AS total_movement_qty
        FROM inventory_items ii
        JOIN stock_ledger sl ON ii.id = sl.item_id
          AND sl.transaction_date >= NOW() - INTERVAL '30 days'
        WHERE ii.deleted_at IS NULL ${iif}
        GROUP BY ii.id, ii.item_code, ii.item_name
        ORDER BY movement_count DESC
        LIMIT 5
      `, p),

      // 11. Dead stock — positive balance, no movement in 90+ days
      pool.query(`
        SELECT
          ii.item_code,
          ii.item_name,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          COALESCE(ii.standard_cost, 0)::numeric AS unit_cost,
          MAX(sl.transaction_date) AS last_movement_date
        FROM inventory_items ii
        LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${iif}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.standard_cost
        HAVING
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) > 0
          AND (
            MAX(sl.transaction_date) IS NULL
            OR MAX(sl.transaction_date) < NOW() - INTERVAL '90 days'
          )
        ORDER BY (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) * COALESCE(ii.standard_cost, 0)) DESC
        LIMIT 10
      `, p),

      // 12. Warehouse utilization
      pool.query(`
        SELECT
          w.warehouse_name,
          COUNT(DISTINCT sq.item_id)::int AS item_count,
          COALESCE(SUM(COALESCE(sq.qty, 0) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS total_value
        FROM warehouses w
        LEFT JOIN (
          SELECT warehouse_id, item_id, COALESCE(SUM(quantity_in - quantity_out), 0) AS qty
          FROM stock_ledger
          GROUP BY warehouse_id, item_id
          HAVING COALESCE(SUM(quantity_in - quantity_out), 0) > 0
        ) sq ON sq.warehouse_id = w.id
        LEFT JOIN inventory_items ii ON sq.item_id = ii.id AND ii.deleted_at IS NULL ${iif}
        WHERE w.deleted_at IS NULL ${wf}
        GROUP BY w.id, w.warehouse_name
        ORDER BY total_value DESC
      `, p),
    ]);

    const issuesValue  = parseFloat(issuedValueRes.rows[0]?.issues_value  || 0);
    const currentValue = parseFloat(currentValueRes.rows[0]?.current_value || 0);
    const overallRate  = currentValue > 0 ? issuesValue / currentValue : 0;

    const agingMap = {};
    for (const r of agingRes.rows) {
      agingMap[r.bucket] = { count: r.count, value: parseFloat(r.value) };
    }

    res.json({
      data: {
        valuation: {
          total_value: parseFloat(totalValRes.rows[0]?.total_value || 0),
          by_category: byCategoryRes.rows.map(r => ({
            category: r.category,
            value: parseFloat(r.value),
            item_count: r.item_count,
          })),
          by_warehouse: byWarehouseRes.rows.map(r => ({
            warehouse: r.warehouse,
            value: parseFloat(r.value),
            item_count: r.item_count,
          })),
        },
        movement_trend: movementRes.rows.map(r => ({
          month:        r.month,
          receipts_qty: parseFloat(r.receipts_qty),
          issues_qty:   parseFloat(r.issues_qty),
          net_change:   parseFloat(r.net_change),
        })),
        turnover: {
          overall_rate: parseFloat(overallRate.toFixed(2)),
          by_category: turnoverByCatRes.rows.map(r => {
            const cv = parseFloat(r.current_value || 0);
            return {
              category: r.category,
              rate: cv > 0 ? parseFloat((parseFloat(r.issues_value) / cv).toFixed(2)) : 0,
            };
          }),
        },
        aging: {
          '0-30':  agingMap['0-30']  || { count: 0, value: 0 },
          '31-60': agingMap['31-60'] || { count: 0, value: 0 },
          '61-90': agingMap['61-90'] || { count: 0, value: 0 },
          '90+':   agingMap['90+']   || { count: 0, value: 0 },
        },
        top_items: {
          by_value: topValueRes.rows.map(r => ({
            ...r,
            current_stock: parseFloat(r.current_stock),
            unit_cost:     parseFloat(r.unit_cost),
            stock_value:   parseFloat(r.stock_value),
          })),
          by_movement: topMovementRes.rows.map(r => ({
            ...r,
            total_movement_qty: parseFloat(r.total_movement_qty),
          })),
          dead_stock: deadStockRes.rows.map(r => ({
            ...r,
            current_stock: parseFloat(r.current_stock),
            unit_cost:     parseFloat(r.unit_cost),
          })),
        },
        warehouse_utilization: warehouseUtilRes.rows.map(r => ({
          warehouse_name:    r.warehouse_name,
          item_count:        r.item_count,
          total_value:       parseFloat(r.total_value),
          capacity_used_pct: null,
        })),
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// MATERIAL CONSUMPTION  (MaterialConsumption.jsx)
// =====================================================

// GET /consumption/by-project — grouped by project_id
router.get('/consumption/by-project', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const companyId = req.scopeCompanyId;
    const params = [];
    const cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';

    const result = await pool.query(`
      SELECT
        ia.project_id,
        p.project_name,
        p.project_code,
        ii.item_code,
        ii.item_name,
        ii.unit_of_measure,
        SUM(ia.quantity)              AS total_consumed,
        COALESCE(AVG(NULLIF(ia.rate,0)), 0) AS avg_rate,
        SUM(ia.quantity * ia.rate)    AS total_value,
        COUNT(*)                      AS transaction_count,
        COUNT(*) FILTER (WHERE ia.allocation_source IS NULL)::int AS legacy_transaction_count
      FROM inventory_allocations ia
      JOIN inventory_items ii ON ia.item_id = ii.id
      LEFT JOIN projects p ON ia.project_id = p.id
      WHERE ia.project_id IS NOT NULL AND (ia.allocation_source = 'consumption' OR ia.allocation_source IS NULL) ${cond}
      GROUP BY ia.project_id, p.project_name, p.project_code,
               ii.item_code, ii.item_name, ii.unit_of_measure
      ORDER BY total_value DESC
    `, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// The three consumption reads list physical consumption only:
// allocation_source 'consumption', plus rows from before that column existed
// (NULL: historical, unclassified, labelled as such on the page). Order-promise
// and Advanced Inventory allocations are commitments, not consumption.

// GET /consumption/by-type — grouped by reference_type
router.get('/consumption/by-type', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const companyId = req.scopeCompanyId;
    const params = [];
    const cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';

    const result = await pool.query(`
      SELECT
        COALESCE(ia.reference_type, 'manual') AS reference_type,
        ia.item_id,
        ii.item_code,
        ii.item_name,
        w.warehouse_name,
        ia.reference_id,
        ia.quantity,
        ia.rate,
        ia.quantity * ia.rate AS value,
        ia.allocation_date,
        ia.purpose,
        ia.allocation_source
      FROM inventory_allocations ia
      JOIN inventory_items ii ON ia.item_id = ii.id
      JOIN warehouses w ON ia.warehouse_id = w.id
      WHERE (ia.allocation_source = 'consumption' OR ia.allocation_source IS NULL) ${cond}
      ORDER BY ia.reference_type, ia.allocation_date DESC
    `, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /consumption — full list with optional date filter
router.get('/consumption', requirePermission('inventory', 'view'), companyScope, async (req, res) => {
  try {
    const companyId = req.scopeCompanyId;
    const { start_date, end_date, item_id } = req.query;
    const params = [];
    let cond = '';

    if (companyId != null) {
      params.push(companyId);
      cond += ` AND ii.company_id = $${params.length}`;
    }
    if (start_date) {
      params.push(start_date);
      cond += ` AND ia.allocation_date >= $${params.length}`;
    }
    if (end_date) {
      params.push(end_date);
      cond += ` AND ia.allocation_date <= $${params.length}`;
    }
    if (item_id) {
      params.push(item_id);
      cond += ` AND ia.item_id = $${params.length}`;
    }

    const result = await pool.query(`
      SELECT
        ia.*,
        ii.item_code,
        ii.item_name,
        ii.unit_of_measure,
        w.warehouse_name,
        p.project_name,
        p.project_code
      FROM inventory_allocations ia
      JOIN inventory_items ii ON ia.item_id = ii.id
      JOIN warehouses w ON ia.warehouse_id = w.id
      LEFT JOIN projects p ON ia.project_id = p.id
      WHERE (ia.allocation_source = 'consumption' OR ia.allocation_source IS NULL) ${cond}
      ORDER BY ia.allocation_date DESC
      LIMIT 500
    `, params);
    const stores = await storeFilter(req);
    res.json(stores ? result.rows.filter(r => stores.includes(Number(r.warehouse_id))) : result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /consumption — log a consumption entry, deduct from stock
// What a consumption may reference. Only two kinds are allowed:
//   manual   no reference_id; an optional project_id tags it to a project
//   project  project_id required; reference_id absent or equal to it (stored as it)
// sales_order, production_order and maintenance are refused. A sales_order
// stock issue counts as fulfilment evidence in /orders/fulfilment-reconciliation,
// and since Phase 3G only a dispatched pick list ships stock; production and
// maintenance issues have their own workflows (execution.routes production_issue,
// maintenance.routes maintenance_issue). Pure: checked before any database work.
const CONSUMPTION_REFERENCE_TYPES = ['manual', 'project'];
function consumptionReference(body) {
  const bad = (message) => Object.assign(new Error(message), { status: 422 });
  const positiveId = (v, field) => {
    if (v === undefined || v === null || v === '') return null;
    const t = String(v).trim();
    if (typeof v === 'boolean' || !/^\d+$/.test(t) || Number(t) < 1 || Number(t) > 2147483647) {
      throw bad(`${field} must be a positive whole number`);
    }
    return Number(t);
  };
  const raw = body.reference_type;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') throw bad('reference_type must be text');
  const referenceType = (raw ?? '').trim().toLowerCase() || 'manual';
  if (!CONSUMPTION_REFERENCE_TYPES.includes(referenceType)) {
    throw bad(`reference_type must be one of: ${CONSUMPTION_REFERENCE_TYPES.join(', ')}`);
  }
  const referenceId = positiveId(body.reference_id, 'reference_id');
  const projectId = positiveId(body.project_id, 'project_id');
  if (referenceType === 'manual') {
    if (referenceId !== null) throw bad('reference_id is not used for manual consumption');
    return { referenceType, referenceId: null, projectId };
  }
  if (projectId === null) throw bad('project_id is required for project consumption');
  if (referenceId !== null && referenceId !== projectId) throw bad('reference_id must match project_id for project consumption');
  return { referenceType, referenceId: projectId, projectId };
}

router.post('/consumption', requirePermission('inventory', 'add'), companyScope, async (req, res) => {
  // company_id and reference_type are deliberately not taken from the body as-is.
  const { item_id, warehouse_id, quantity, notes } = req.body;
  if (!item_id || !warehouse_id || !quantity) {
    return res.status(422).json({ error: 'item_id, warehouse_id, and quantity are required' });
  }
  const qty = parseFloat(quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(422).json({ error: 'quantity must be a positive number' });
  }
  let ref;
  try { ref = consumptionReference(req.body); }
  catch (err) { return res.status(err.status || 422).json({ error: err.message }); }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Ownership before any write: item and warehouse in one company (the
    // caller's, or for a super admin the warehouse's), and the project, when
    // given, in that same company and not deleted. A foreign or missing row is
    // the same 404.
    let companyId;
    try {
      companyId = await stockLedgerRepo.resolveStockOwnership(client, {
        warehouseId: warehouse_id, itemIds: [item_id], companyId: req.scopeCompanyId,
      });
      await assertStoreAccess(req, warehouse_id, client);
      if (ref.projectId !== null) {
        const { rows } = await client.query(
          `SELECT 1 FROM projects WHERE id = $1 AND deleted_at IS NULL AND company_id = $2`,
          [ref.projectId, companyId]);
        if (!rows[0]) throw Object.assign(new Error(`Project ${ref.projectId} not found`), { status: 404 });
      }
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(err.status || 500).json({ error: err.message });
    }

    // Guard: sufficient UNRESERVED stock, or an explicit reservation to spend.
    try {
      await authorizeIssue(client, {
        itemId: item_id, warehouseId: warehouse_id, qty,
        reservationId: req.body.reservation_id ?? null,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(err.status || 422).json({ error: err.message });
    }

    // Fetch current rate for valuation
    const rateRes = await client.query(
      `SELECT COALESCE(AVG(NULLIF(rate,0)), 0) AS avg_rate FROM stock_ledger WHERE item_id = $1`,
      [item_id]
    );
    const rate = parseFloat(rateRes.rows[0].avg_rate) || 0;

    // Stock ledger: issue entry
    await stockLedgerRepo.createEntry(client, {
      item_id,
      warehouse_id,
      transaction_type: 'issue',
      quantity_in: 0,
      quantity_out: qty,
      rate,
      reference_type: ref.referenceType,
      reference_id: ref.referenceId,
      transaction_date: new Date().toISOString().split('T')[0],
      remarks: notes || 'Material consumption',
      created_by: req.user?.employee_id ?? null,
      company_id: companyId,
    });

    // Allocation record — the consumption log the three consumption reads list.
    // allocation_source 'consumption': the stock already left on the ledger row
    // above, so MRP and order promising must not count it again as committed.
    const alloc = await client.query(
      `INSERT INTO inventory_allocations
         (item_id, warehouse_id, allocation_type, reference_type, reference_id, quantity, rate, allocation_date, allocated_by, purpose, project_id, allocation_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_DATE, $8, $9, $10, 'consumption')
       RETURNING *`,
      [item_id, warehouse_id, ref.referenceType, ref.referenceType,
       ref.referenceId, qty, rate,
       req.user?.userId ?? req.user?.id,
       notes || null, ref.projectId]
    );

    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'inventory', recordId: alloc.rows[0].id, recordType: 'material_consumption', action: 'create', newData: alloc.rows[0], req });
    res.status(201).json(alloc.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// =====================================================
// INVENTORY REPORT  (InventoryReport.jsx)
// Types: stock_valuation | movement_summary | abc_analysis | aging | low_stock
// =====================================================
router.get('/inventory-report', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const { type = 'stock_valuation', from_date, to_date } = req.query;
    let rows = [];

    if (type === 'stock_valuation') {
      const params = [];
      const companyId = req.scope?.company_id ?? null;
      const cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';
      const result = await pool.query(`
        SELECT
          ii.item_code,
          ii.item_name,
          ii.unit_of_measure,
          COALESCE(ii.item_type, 'Other') AS category,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          COALESCE(AVG(NULLIF(sl.rate, 0)), COALESCE(ii.standard_cost, 0), 0)::numeric AS unit_cost,
          (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) *
           COALESCE(AVG(NULLIF(sl.rate, 0)), COALESCE(ii.standard_cost, 0), 0))::numeric AS stock_value
        FROM inventory_items ii
        LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${cond}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure, ii.item_type, ii.standard_cost
        HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) > 0
        ORDER BY stock_value DESC
      `, params);
      rows = result.rows;

    } else if (type === 'movement_summary') {
      const params = [];
      const companyId = req.scope?.company_id ?? null;
      let cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';
      if (from_date) { params.push(from_date); cond += ` AND sl.transaction_date >= $${params.length}`; }
      if (to_date)   { params.push(to_date);   cond += ` AND sl.transaction_date <= $${params.length}`; }
      const result = await pool.query(`
        SELECT
          ii.item_code,
          ii.item_name,
          ii.unit_of_measure,
          COALESCE(SUM(sl.quantity_in), 0)::numeric  AS total_in,
          COALESCE(SUM(sl.quantity_out), 0)::numeric AS total_out,
          (COALESCE(SUM(sl.quantity_in), 0) - COALESCE(SUM(sl.quantity_out), 0))::numeric AS net_change,
          COUNT(sl.id)::int AS transaction_count
        FROM inventory_items ii
        JOIN stock_ledger sl ON ii.id = sl.item_id
        WHERE ii.deleted_at IS NULL ${cond}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure
        ORDER BY (COALESCE(SUM(sl.quantity_in), 0) + COALESCE(SUM(sl.quantity_out), 0)) DESC
      `, params);
      rows = result.rows;

    } else if (type === 'abc_analysis') {
      // Served from the planning classification (getAbcClassification), not a
      // third Pareto of its own: that one hard-coded 70/90, banded on the
      // cumulative after the item, counted transfers as consumption and ignored
      // manual overrides. Row shape unchanged; abc_class is the operative class,
      // and unclassified items are not banded into C.
      const classified = (await getAbcClassification(companyOf(req)))
        .filter(r => r.abc_class);
      rows = classified.map(r => ({
        item_code: r.item_code, item_name: r.item_name, unit_of_measure: r.unit_of_measure,
        annual_value: r.annual_consumption_value,
        cumulative_pct: r.abc_cumulative_pct,
        abc_class: String(r.abc_class).trim(),
        abc_class_source: r.abc_class_source,
      }));

    } else if (type === 'aging') {
      const params = [];
      const companyId = req.scope?.company_id ?? null;
      const cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';
      const result = await pool.query(`
        SELECT
          ii.item_code, ii.item_name, ii.unit_of_measure,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          COALESCE(AVG(NULLIF(sl.rate, 0)), COALESCE(ii.standard_cost, 0), 0)::numeric AS unit_cost,
          (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) *
           COALESCE(AVG(NULLIF(sl.rate, 0)), COALESCE(ii.standard_cost, 0), 0))::numeric AS stock_value,
          MAX(sl.transaction_date) AS last_movement,
          CASE
            WHEN MAX(sl.transaction_date) IS NULL OR
                 (CURRENT_DATE - MAX(sl.transaction_date)::date) > 90 THEN '90+ days'
            WHEN (CURRENT_DATE - MAX(sl.transaction_date)::date) > 60 THEN '61-90 days'
            WHEN (CURRENT_DATE - MAX(sl.transaction_date)::date) > 30 THEN '31-60 days'
            ELSE '0-30 days'
          END AS aging_bucket
        FROM inventory_items ii
        LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true ${cond}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure, ii.standard_cost
        HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) > 0
        ORDER BY COALESCE(CURRENT_DATE - MAX(sl.transaction_date)::date, 9999) DESC
      `, params);
      rows = result.rows;

    } else if (type === 'low_stock') {
      const params = [];
      const companyId = req.scope?.company_id ?? null;
      const cond = companyId != null ? (params.push(companyId), `AND ii.company_id = $${params.length}`) : '';
      const result = await pool.query(`
        SELECT
          ii.item_code, ii.item_name, ii.unit_of_measure,
          ii.reorder_level,
          COALESCE(ii.safety_stock, 0)::numeric AS safety_stock,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          (ii.reorder_level - COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0))::numeric AS shortfall,
          v.vendor_name AS preferred_vendor
        FROM inventory_items ii
        LEFT JOIN stock_ledger sl ON ii.id = sl.item_id
        LEFT JOIN vendors v ON v.id = ii.preferred_vendor_id
        WHERE ii.deleted_at IS NULL AND ii.is_active = true AND ii.reorder_level > 0 ${cond}
        GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure,
                 ii.reorder_level, ii.safety_stock, ii.preferred_vendor_id, v.vendor_name
        HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0) <= ii.reorder_level
        ORDER BY shortfall DESC
      `, params);
      rows = result.rows;

    } else {
      return res.status(400).json({ error: `Unknown report type: ${type}` });
    }

    res.json({ type, rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// INVENTORY REPORT — MONTHWISE ₹ VIEW  (InventoryReport.jsx)
// Store + Financial-Year (Apr–Mar) tabbed category pivot.
// Same stock_ledger source as /stores-dashboard — the ₹-value
// view of the same quantity-based ledger, per material category.
//   Tabs:  day | purchased | used | balance | place_order
//   Row per item_type (category); 12 FY month columns + opening/total/closing.
//   Closing = Opening + Purchased − Used  (computed here, not stored).
// =====================================================
const FY_MONTH_ORDER = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3]; // Apr → Mar
const FY_MONTH_LABELS = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];

router.get('/inventory-report/monthwise', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;

    // ── Financial year (April–March). ?fy = start calendar year, e.g. 2026 → Apr 2026–Mar 2027.
    const now = new Date();
    const defaultFyStartYear = (now.getMonth() + 1) >= 4 ? now.getFullYear() : now.getFullYear() - 1;
    const fyStartYear = Number.isInteger(+req.query.fy) && +req.query.fy > 1900 ? +req.query.fy : defaultFyStartYear;
    const fyStart = `${fyStartYear}-04-01`;
    const fyEnd   = `${fyStartYear + 1}-03-31`;
    const fyLabel = `FY${fyStartYear}-${String(fyStartYear + 1).slice(-2)} (Apr ${fyStartYear} - Mar ${fyStartYear + 1})`;

    // ── Optional store filter. ?warehouse_id = id | 'all'
    const whRaw = req.query.warehouse_id;
    const warehouseId = whRaw && whRaw !== 'all' && Number.isInteger(+whRaw) ? +whRaw : null;

    // Shared scoping builders — mirror /stores-dashboard: NULL company_id rows stay
    // invisible to scoped users by design (see company_id NULL scoping gotcha).
    const iiScope = (params) => (companyId != null ? (params.push(companyId), ` AND ii.company_id = $${params.length}`) : '');
    const whScope = (params) => (warehouseId != null ? (params.push(warehouseId), ` AND sl.warehouse_id = $${params.length}`) : '');

    // ── A) Opening stock value per category (balance carried in before FY start, at standard cost) ──
    const openParams = [fyStart];
    let openWhScope = '';
    if (warehouseId != null) { openParams.push(warehouseId); openWhScope = ` AND sl.warehouse_id = $${openParams.length}`; }
    const openIiScope = iiScope(openParams);
    const openingRes = await pool.query(`
      SELECT COALESCE(ii.item_type, 'Other') AS category,
             COALESCE(SUM((sl.quantity_in - sl.quantity_out) * COALESCE(ii.standard_cost, 0)), 0)::numeric AS opening_value
      FROM inventory_items ii
      LEFT JOIN stock_ledger sl
        ON sl.item_id = ii.id AND sl.transaction_date < $1${openWhScope}
      WHERE ii.deleted_at IS NULL${openIiScope}
      GROUP BY COALESCE(ii.item_type, 'Other')
    `, openParams);

    // ── B) Monthly purchased / used ₹ per category within the FY ──
    const flowParams = [fyStart, fyEnd];
    const flowIiScope = iiScope(flowParams);
    const flowWhScope = whScope(flowParams);
    const flowRes = await pool.query(`
      SELECT COALESCE(ii.item_type, 'Other') AS category,
             EXTRACT(MONTH FROM sl.transaction_date)::int AS mon,
             COALESCE(SUM(sl.quantity_in  * COALESCE(sl.rate, 0)), 0)::numeric AS purchased,
             COALESCE(SUM(sl.quantity_out * COALESCE(sl.rate, 0)), 0)::numeric AS used
      FROM inventory_items ii
      JOIN stock_ledger sl ON sl.item_id = ii.id
      WHERE ii.deleted_at IS NULL
        AND sl.transaction_date >= $1 AND sl.transaction_date <= $2${flowIiScope}${flowWhScope}
      GROUP BY 1, 2
    `, flowParams);

    // ── Assemble category pivot in JS (small data; avoids a fragile crosstab) ──
    const catMap = new Map();
    const ensureCat = (name) => {
      if (!catMap.has(name)) {
        catMap.set(name, {
          category: name,
          opening_value: 0,
          purchased: new Array(12).fill(0),
          used: new Array(12).fill(0),
          balance: new Array(12).fill(0),
        });
      }
      return catMap.get(name);
    };
    openingRes.rows.forEach(r => { ensureCat(r.category).opening_value = parseFloat(r.opening_value) || 0; });
    flowRes.rows.forEach(r => {
      const idx = FY_MONTH_ORDER.indexOf(r.mon);
      if (idx < 0) return;
      const c = ensureCat(r.category);
      c.purchased[idx] += parseFloat(r.purchased) || 0;
      c.used[idx]      += parseFloat(r.used) || 0;
    });

    // Derived columns: running balance, totals, closing (= opening + purchased − used).
    const categories = [...catMap.values()].map(c => {
      let running = c.opening_value;
      const balance = FY_MONTH_ORDER.map((_, i) => {
        running += c.purchased[i] - c.used[i];
        return running;
      });
      const purchased_total = c.purchased.reduce((a, b) => a + b, 0);
      const used_total = c.used.reduce((a, b) => a + b, 0);
      return {
        ...c,
        balance,
        purchased_total,
        used_total,
        closing_value: c.opening_value + purchased_total - used_total,
      };
    }).sort((a, b) => b.closing_value - a.closing_value);

    // ── C) Day Report — daily purchased/used ₹ across the store for the FY ──
    const dayParams = [fyStart, fyEnd];
    let dayScope = '';
    if (companyId != null) { dayParams.push(companyId); dayScope += ` AND sl.company_id = $${dayParams.length}`; }
    if (warehouseId != null) { dayParams.push(warehouseId); dayScope += ` AND sl.warehouse_id = $${dayParams.length}`; }
    const dayRes = await pool.query(`
      SELECT sl.transaction_date AS day,
             COALESCE(SUM(sl.quantity_in  * COALESCE(sl.rate, 0)), 0)::numeric AS purchased,
             COALESCE(SUM(sl.quantity_out * COALESCE(sl.rate, 0)), 0)::numeric AS used,
             COUNT(*)::int AS txns
      FROM stock_ledger sl
      WHERE sl.transaction_date >= $1 AND sl.transaction_date <= $2${dayScope}
      GROUP BY sl.transaction_date
      ORDER BY sl.transaction_date DESC
    `, dayParams);
    const days = dayRes.rows.map(r => ({
      day: r.day,
      purchased: parseFloat(r.purchased) || 0,
      used: parseFloat(r.used) || 0,
      net: (parseFloat(r.purchased) || 0) - (parseFloat(r.used) || 0),
      txns: r.txns,
    }));

    // ── D) Place Order — items at/below reorder level for the store ──
    const poParams = [];
    const poIiScope = companyId != null ? (poParams.push(companyId), ` AND ii.company_id = $${poParams.length}`) : '';
    const poWhScope = warehouseId != null ? (poParams.push(warehouseId), ` AND sl.warehouse_id = $${poParams.length}`) : '';
    const poRes = await pool.query(`
      SELECT ii.id, ii.item_code, ii.item_name, ii.unit_of_measure,
             COALESCE(ii.item_type, 'Other')                                              AS category,
             ii.reorder_level::numeric                                                    AS reorder_level,
             COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric                  AS current_stock,
             COALESCE(inc.qty, 0)::numeric                                                AS incoming_qty,
             COALESCE(rsv.qty, 0)::numeric                                                AS reserved_qty,
             (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
               + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0))::numeric                    AS available_position,
             GREATEST(ii.reorder_level
               - (COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
                  + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0)), 0)::numeric             AS shortfall,
             ii.eoq, ii.min_order_qty, ii.max_order_qty, ii.lot_size_qty, ii.abc_class,
             v.vendor_name                                                                AS preferred_vendor
      FROM inventory_items ii
      -- Incoming: ordered and not yet received, on a PO that is still live.
      LEFT JOIN LATERAL (
        SELECT SUM(GREATEST(COALESCE(poi.quantity,0) - COALESCE(poi.received_quantity,0), 0)) AS qty
          FROM purchase_order_items poi
          JOIN purchase_orders po ON po.id = poi.po_id
         WHERE poi.item_id = ii.id
           AND po.deleted_at IS NULL
           AND LOWER(COALESCE(po.status,'')) NOT IN ('cancelled','closed','rejected','draft')
      ) inc ON TRUE
      -- Reserved: promised to a requirement and not yet consumed.
      LEFT JOIN LATERAL (
        SELECT SUM(COALESCE(r.quantity_remaining, r.quantity_reserved, 0)) AS qty
          FROM inventory_reservations r
         WHERE r.item_id = ii.id
           AND LOWER(COALESCE(r.status,'')) IN ('active','partially_consumed')
      ) rsv ON TRUE
      LEFT JOIN stock_ledger sl ON sl.item_id = ii.id${poWhScope}
      LEFT JOIN vendors v ON v.id = ii.preferred_vendor_id
      WHERE ii.deleted_at IS NULL AND ii.is_active = true AND ii.reorder_level > 0${poIiScope}
      GROUP BY ii.id, ii.item_code, ii.item_name, ii.unit_of_measure, ii.item_type,
               ii.reorder_level, v.vendor_name, inc.qty, rsv.qty,
               ii.eoq, ii.min_order_qty, ii.max_order_qty, ii.lot_size_qty, ii.abc_class
      HAVING COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)
             + COALESCE(inc.qty, 0) - COALESCE(rsv.qty, 0) <= ii.reorder_level
      ORDER BY shortfall DESC
    `, poParams);

    // This was the third and last place that reinvented `reorder_level * 2` as
    // an order quantity (the audit named all three: this screen, the reorder
    // alerts endpoint and the purchase-suggestions service). It now sizes from
    // EOQ through the one planning service, and reports the basis so a planner
    // overruling the figure can see what they are overruling.
    //
    // The breach test was also on-hand only, so this screen asked a store to
    // reorder a part whose replacement was already on a live purchase order.
    const placeOrder = poRes.rows.map((r) => {
      const sized = suggestedOrderQuantity(r, r.current_stock, r.incoming_qty);
      return {
        ...r,
        suggested_qty: sized.quantity,
        suggested_basis: sized.basis,
        suggested_capped: sized.capped,
      };
    });

    res.json({
      fy: { start_year: fyStartYear, start: fyStart, end: fyEnd, label: fyLabel },
      warehouse_id: warehouseId,
      month_labels: FY_MONTH_LABELS,
      categories,
      days,
      place_order: placeOrder,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// STORES DASHBOARD  (StoresDashboard.jsx)
// =====================================================
router.get('/stores-dashboard', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const company_id = req.scope?.company_id ?? null;
    const p   = company_id != null ? [company_id] : [];
    const iif = company_id != null ? 'AND ii.company_id = $1' : '';
    const wf  = company_id != null ? 'AND w.company_id = $1' : '';

    // Dashboard filter bar: ?warehouse_id / ?category_id. No period — these are
    // stock balances plus a fixed same-day activity strip.
    const warehouseId = idDimension(req.query, 'warehouse_id');
    const categoryId  = idDimension(req.query, 'category_id');
    const whParams = [...p];
    let whFilter = '';
    if (warehouseId) { whParams.push(warehouseId); whFilter += ` AND w.id = $${whParams.length}`; }
    if (categoryId)  { whParams.push(categoryId);  whFilter += ` AND ii.category_id = $${whParams.length}`; }

    const [warehouseRes, todayRes] = await Promise.all([
      pool.query(`
        SELECT
          w.id,
          w.warehouse_name                                                              AS name,
          w.warehouse_code                                                              AS code,
          COUNT(DISTINCT
            CASE WHEN COALESCE(s.balance, 0) > 0 THEN s.item_id END
          )::int                                                                        AS total_skus,
          COUNT(DISTINCT s.item_id)::int                                                AS total_items,
          COALESCE(SUM(
            GREATEST(COALESCE(s.balance, 0), 0) * COALESCE(ii.standard_cost, 0)
          ), 0)::numeric                                                                AS total_value,
          COUNT(DISTINCT
            CASE WHEN COALESCE(s.balance, 0) <= 0 AND s.item_id IS NOT NULL
              THEN s.item_id END
          )::int                                                                        AS out_of_stock_count,
          COUNT(DISTINCT
            CASE WHEN COALESCE(s.balance, 0) > 0
              AND COALESCE(ii.reorder_level, 0) > 0
              AND COALESCE(s.balance, 0) <= COALESCE(ii.reorder_level, 0)
              THEN s.item_id END
          )::int                                                                        AS low_stock_count,
          MAX(s.last_txn)                                                               AS last_activity_at
        FROM warehouses w
        LEFT JOIN (
          SELECT warehouse_id, item_id,
            SUM(quantity_in - quantity_out) AS balance,
            MAX(transaction_date)           AS last_txn
          FROM stock_ledger
          GROUP BY warehouse_id, item_id
        ) s ON s.warehouse_id = w.id
        LEFT JOIN inventory_items ii
          ON ii.id = s.item_id AND ii.deleted_at IS NULL ${iif}
        WHERE w.deleted_at IS NULL ${wf} ${whFilter}
        GROUP BY w.id, w.warehouse_name, w.warehouse_code
        ORDER BY total_value DESC
      `, whParams),

      // company_id was missing here: today's receipt/issue/adjustment counts
      // were summed across EVERY tenant. Same defect as the total-value query in
      // /inventory/dashboard — stock_ledger has a company_id column.
      pool.query(`
        SELECT
          COUNT(DISTINCT CASE WHEN transaction_type = 'receipt'    THEN id END)::int AS receipts_count,
          COUNT(DISTINCT CASE WHEN transaction_type IN ('issue','rm_issue') THEN id END)::int AS issues_count,
          COUNT(DISTINCT CASE WHEN transaction_type = 'adjustment' THEN id END)::int AS adjustments_count
        FROM stock_ledger
        WHERE transaction_date = CURRENT_DATE
          AND ($1::int IS NULL OR company_id = $1)
          AND ($2::int IS NULL OR warehouse_id = $2)
      `, [company_id, warehouseId]),
    ]);

    res.json({
      data: {
        warehouses: warehouseRes.rows.map(r => ({
          id:               r.id,
          name:             r.name,
          code:             r.code,
          total_skus:       r.total_skus,
          total_items:      r.total_items,
          total_value:      parseFloat(r.total_value),
          low_stock_count:  r.low_stock_count,
          out_of_stock_count: r.out_of_stock_count,
          last_activity_at: r.last_activity_at,
        })),
        today: {
          receipts_count:    todayRes.rows[0]?.receipts_count    ?? 0,
          issues_count:      todayRes.rows[0]?.issues_count      ?? 0,
          adjustments_count: todayRes.rows[0]?.adjustments_count ?? 0,
          pending_qc_count:  0,
        },
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// DEPARTMENT STORES COST ANALYSIS  (StoresCostAnalysis.jsx)
// EOQ / ROP / ABC per department store + consolidated
// =====================================================
const DEPT_LABELS = {
  admin: 'Admin Store',
  service: 'Service Store',
  rnd: 'R&D Store',
  production: 'Production Store',
  scm: 'SCM / Procurement Store',
  general: 'General / Main',
};

function computeEoqMetrics(annualDemand, unitCost, orderingCost, holdingRate, leadTimeDays, safetyStock, currentStock) {
  const D = annualDemand;
  const H = unitCost * holdingRate;               // annual holding cost per unit
  const eoq = D > 0 && H > 0 ? Math.sqrt((2 * D * orderingCost) / H) : 0;
  const numOrders = eoq > 0 ? D / eoq : 0;
  const daysBetweenOrders = numOrders > 0 ? 365 / numOrders : 0;
  const dailyDemand = D / 365;
  const rop = dailyDemand * leadTimeDays + safetyStock;
  const maxInventory = eoq + safetyStock;
  const avgInventory = eoq / 2 + safetyStock;
  const annualHoldingCost = avgInventory * H;
  const annualSetupCost = numOrders * orderingCost;
  const annualPurchaseCost = D * unitCost;
  const r2 = n => parseFloat(n.toFixed(2));
  return {
    annual_demand: r2(D),
    unit_cost: r2(unitCost),
    current_stock: r2(currentStock),
    stock_value: r2(currentStock * unitCost),
    annual_consumption_value: r2(D * unitCost),
    eoq: r2(eoq),
    num_orders: r2(numOrders),
    days_between_orders: r2(daysBetweenOrders),
    rop: r2(rop),
    safety_stock: r2(safetyStock),
    lead_time_days: leadTimeDays,
    max_inventory: r2(maxInventory),
    avg_inventory: r2(avgInventory),
    annual_holding_cost: r2(annualHoldingCost),
    annual_setup_cost: r2(annualSetupCost),
    annual_purchase_cost: r2(annualPurchaseCost),
    total_annual_inventory_cost: r2(annualPurchaseCost + annualHoldingCost + annualSetupCost),
  };
}

// The ABC class shown per store is the item's COMPANY class from the planning
// classification — the same class Item Master, MRP and every other screen show,
// manual overrides included. This used to run its own Pareto per store
// (hard-coded 70/90, banded on the cumulative after the item), so one part
// could be A in the Production Store, C in the R&D Store and something else
// again on the Planning screen. A class is a company-level policy decision
// about a part; a store's consumption decides the store's EOQ, not the class.
// Items are still ordered by THIS store's consumption value. cumulative_pct is
// the company-level Pareto cumulative the class was decided on. Unclassified
// items (insufficient history) carry abc_category null, not a default C.
function assignAbc(items, classOf) {
  const sorted = [...items].sort((a, b) => b.annual_consumption_value - a.annual_consumption_value);
  for (const it of sorted) {
    const c = classOf.get(it.item_id);
    it.abc_category = c?.abc_class ? String(c.abc_class).trim() : null;
    it.cumulative_pct = c?.abc_cumulative_pct == null ? null : parseFloat(c.abc_cumulative_pct);
    it.abc_class_source = c?.abc_class_source ?? null;
  }
  return sorted;
}

function summarize(items) {
  const totals = {
    item_count: items.length,
    stock_value: 0,
    annual_consumption_value: 0,
    annual_holding_cost: 0,
    annual_setup_cost: 0,
    annual_purchase_cost: 0,
    total_annual_inventory_cost: 0,
    abc: { A: { count: 0, value: 0 }, B: { count: 0, value: 0 }, C: { count: 0, value: 0 }, Unclassified: { count: 0, value: 0 } },
  };
  for (const it of items) {
    totals.stock_value += it.stock_value;
    totals.annual_consumption_value += it.annual_consumption_value;
    totals.annual_holding_cost += it.annual_holding_cost;
    totals.annual_setup_cost += it.annual_setup_cost;
    totals.annual_purchase_cost += it.annual_purchase_cost;
    totals.total_annual_inventory_cost += it.total_annual_inventory_cost;
    const band = totals.abc[it.abc_category] ? it.abc_category : 'Unclassified';
    totals.abc[band].count++;
    totals.abc[band].value += it.annual_consumption_value;
  }
  for (const k of ['stock_value', 'annual_consumption_value', 'annual_holding_cost', 'annual_setup_cost', 'annual_purchase_cost', 'total_annual_inventory_cost']) {
    totals[k] = parseFloat(totals[k].toFixed(2));
  }
  for (const c of ['A', 'B', 'C', 'Unclassified']) totals.abc[c].value = parseFloat(totals.abc[c].value.toFixed(2));
  return totals;
}

router.get('/dept-cost-analysis', requirePermission('inventory', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const cid = companyId != null ? companyId : 0;

    // Cost parameters: query override → company_settings → env default
    let orderingCost = Number.parseFloat(process.env.DEFAULT_ORDERING_COST ?? '500');
    let holdingRate = Number.parseFloat(process.env.INVENTORY_HOLDING_COST_RATE ?? '0.18');
    if (!Number.isFinite(orderingCost) || orderingCost <= 0) orderingCost = 500;
    if (!Number.isFinite(holdingRate) || holdingRate <= 0) holdingRate = 0.18;
    try {
      const { rows: [cfg] } = await pool.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'inventory' LIMIT 1`, [cid]
      );
      const cfgOrdering = parseFloat(cfg?.settings?.ordering_cost);
      const cfgHolding = parseFloat(cfg?.settings?.holding_cost_rate);
      if (Number.isFinite(cfgOrdering) && cfgOrdering > 0) orderingCost = cfgOrdering;
      if (Number.isFinite(cfgHolding) && cfgHolding > 0) holdingRate = cfgHolding;
    } catch { /* use defaults */ }
    const qOrdering = parseFloat(req.query.ordering_cost);
    const qHolding = parseFloat(req.query.holding_rate);
    if (Number.isFinite(qOrdering) && qOrdering > 0) orderingCost = qOrdering;
    if (Number.isFinite(qHolding) && qHolding > 0) holdingRate = qHolding;

    const p = companyId != null ? [companyId] : [];
    const iif = companyId != null ? 'AND ii.company_id = $1' : '';
    const wf = companyId != null ? 'AND w.company_id = $1' : '';

    // The company classification every store shows (see assignAbc).
    const classOf = new Map((await getAbcClassification(companyId)).map(r => [r.item_id, r]));

    const [deptItemsRes, whListRes] = await Promise.all([
      pool.query(`
        SELECT
          COALESCE(w.department, 'general')                          AS department,
          ii.id                                                       AS item_id,
          ii.item_code,
          ii.item_name,
          ii.unit_of_measure,
          COALESCE(ii.item_type, 'Other')                            AS item_type,
          COALESCE(ii.safety_stock, 0)::numeric                      AS safety_stock,
          COALESCE(ii.lead_time_days, 14)::int                       AS lead_time_days,
          COALESCE(uc.unit_cost, ii.standard_cost, 0)::numeric       AS unit_cost,
          COALESCE(SUM(sl.quantity_in - sl.quantity_out), 0)::numeric AS current_stock,
          -- Demand per ledgerSemantics — the planning engine's definition. This
          -- used to exclude only 'transfer', so bin transfers, vendor returns,
          -- cycle-count losses and adjustments all read as consumption here and
          -- inflated this store's EOQ. Floored at zero per store.
          GREATEST(COALESCE(SUM(
            CASE WHEN sl.transaction_date >= CURRENT_DATE - INTERVAL '12 months'
                  AND sl.transaction_date <= CURRENT_DATE
                 THEN ${demandQtySql('sl')} ELSE 0 END
          ), 0), 0)::numeric                                         AS annual_demand
        FROM stock_ledger sl
        JOIN warehouses w      ON w.id = sl.warehouse_id AND w.deleted_at IS NULL ${wf}
        JOIN inventory_items ii ON ii.id = sl.item_id AND ii.deleted_at IS NULL AND ii.is_active = true ${iif}
        LEFT JOIN (
          SELECT item_id, AVG(rate) AS unit_cost
          FROM stock_ledger WHERE rate > 0 GROUP BY item_id
        ) uc ON uc.item_id = ii.id
        GROUP BY COALESCE(w.department, 'general'), ii.id, ii.item_code, ii.item_name,
                 ii.unit_of_measure, ii.item_type, ii.safety_stock, ii.lead_time_days,
                 uc.unit_cost, ii.standard_cost
      `, p),
      pool.query(`
        SELECT
          COALESCE(w.department, 'general') AS department,
          json_agg(json_build_object(
            'id', w.id,
            'name', COALESCE(w.warehouse_name, w.name),
            'code', w.warehouse_code
          ) ORDER BY w.id) AS warehouses
        FROM warehouses w
        WHERE w.deleted_at IS NULL ${wf}
        GROUP BY COALESCE(w.department, 'general')
      `, p),
    ]);

    const buildItem = r => {
      const metrics = computeEoqMetrics(
        parseFloat(r.annual_demand),
        parseFloat(r.unit_cost),
        orderingCost,
        holdingRate,
        r.lead_time_days,
        parseFloat(r.safety_stock),
        parseFloat(r.current_stock)
      );
      return {
        item_id: r.item_id,
        item_code: r.item_code,
        item_name: r.item_name,
        unit_of_measure: r.unit_of_measure,
        item_type: r.item_type,
        ...metrics,
      };
    };

    // Per-department groups
    const deptMap = {};
    for (const r of deptItemsRes.rows) {
      (deptMap[r.department] ||= []).push(buildItem(r));
    }
    const warehousesByDept = {};
    for (const r of whListRes.rows) warehousesByDept[r.department] = r.warehouses;

    const deptOrder = ['admin', 'service', 'rnd', 'production', 'general'];
    const allDepts = [...new Set([...deptOrder, ...Object.keys(deptMap), ...Object.keys(warehousesByDept)])]
      .filter(d => deptMap[d] || warehousesByDept[d]);

    const departments = allDepts.map(dept => {
      const items = assignAbc(deptMap[dept] || [], classOf);
      return {
        department: dept,
        label: DEPT_LABELS[dept] || `${dept.replace(/(^|\s)\S/g, c => c.toUpperCase())} Store`,
        warehouses: warehousesByDept[dept] || [],
        items,
        totals: summarize(items),
      };
    });

    // Consolidated: aggregate the same rows per item across all departments
    const consolidatedMap = {};
    for (const r of deptItemsRes.rows) {
      const key = r.item_id;
      const acc = (consolidatedMap[key] ||= { ...r, annual_demand: 0, current_stock: 0 });
      acc.annual_demand = parseFloat(acc.annual_demand) + parseFloat(r.annual_demand);
      acc.current_stock = parseFloat(acc.current_stock) + parseFloat(r.current_stock);
    }
    const consolidatedItems = assignAbc(Object.values(consolidatedMap).map(buildItem), classOf);

    res.json({
      config: {
        ordering_cost: orderingCost,
        holding_cost_rate_annual: holdingRate,
        demand_window_months: 12,
        working_days_basis: 365,
      },
      departments,
      consolidated: {
        items: consolidatedItems,
        totals: summarize(consolidatedItems),
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.use('/planning', planningRouter);
router.use('/scm', scmOpsRouter);
router.use('/advanced', advInventoryRouter);
router.use('/serials', serialNumbersRouter);
router.use('/catalog', componentCatalogRouter);
// Sourcing view shares the /catalog base with the price book it reads from.
router.use('/catalog', itemSourcingRouter);

export default router;

