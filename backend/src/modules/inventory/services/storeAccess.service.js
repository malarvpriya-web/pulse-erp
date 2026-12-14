/**
 * Store access — which stores (warehouses) a user may see and move stock in.
 *
 * Owner decision 10 Dec 26: every department can have its own store (Admin,
 * SCM/procurement, R&D, Service, Production…) and new stores are added as
 * needed. A store is worked by its own department; managers see all of them.
 *
 * The rule, in order:
 *   1. ALL_STORE_ROLES (super admin, admin, procurement manager, store keeper)
 *      → every store of the company.
 *   2. Everyone else → a store when ANY of these holds:
 *        · the store has no department (a common store, e.g. Main Warehouse) —
 *          it behaves exactly as every store did before this existed;
 *        · the store's department is the user's own department
 *          (warehouses.department_id → master_departments.name, matched to
 *          employees.department, which is stored as a name);
 *        · the user is listed as a member of the store (warehouse_members),
 *          which is how R&D staff are given the SCM store, a keeper is given
 *          two stores, and so on — editable on Warehouse & Stores → Stores.
 *
 * The company boundary is NOT decided here — callers already scope by
 * companyOf(req); this narrows within the company.
 */
import pool from '../../shared/db.js';
import { rolesOf } from '../../../middlewares/auth.middleware.js';
import { companyOf } from '../../../shared/scope.js';

export const ALL_STORE_ROLES = ['super_admin', 'admin', 'procurement_manager', 'store_keeper'];

const userIdOf = (req) => {
  const v = req?.user?.userId ?? req?.user?.id;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};

export function seesAllStores(req) {
  const roles = rolesOf(req);
  return roles.some(r => ALL_STORE_ROLES.includes(r));
}

/** SQL fragment (for a `warehouses` alias) that is true when the user may work the store. */
function accessPredicate(alias, userParam) {
  return `(
    ${alias}.department_id IS NULL
    OR EXISTS (SELECT 1 FROM warehouse_members wm
                WHERE wm.warehouse_id = ${alias}.id AND wm.user_id = ${userParam})
    OR EXISTS (SELECT 1 FROM users u
                 JOIN employees e ON e.id = u.employee_id
                 JOIN master_departments md ON md.id = ${alias}.department_id
                WHERE u.id = ${userParam}
                  AND LOWER(TRIM(e.department)) = LOWER(TRIM(md.name)))
  )`;
}

/**
 * The stores this request may work.
 * → { all: true } for the all-store roles, otherwise { all: false, ids: number[] }.
 * Cached on the request so several checks in one call cost one query.
 */
export async function storeScope(req, db = pool) {
  if (req._storeScope) return req._storeScope;
  if (seesAllStores(req)) return (req._storeScope = { all: true });
  const uid = userIdOf(req);
  if (uid == null) return (req._storeScope = { all: false, ids: [] });
  const cid = companyOf(req);
  const { rows } = await db.query(
    `SELECT w.id FROM warehouses w
      WHERE w.deleted_at IS NULL
        AND ($1::int IS NULL OR w.company_id = $1)
        AND ${accessPredicate('w', '$2')}`,
    [cid, uid]
  );
  return (req._storeScope = { all: false, ids: rows.map(r => Number(r.id)) });
}

/** true when the request may work this store. */
export async function canUseStore(req, warehouseId, db = pool) {
  if (warehouseId == null || warehouseId === '') return true;   // nothing named, nothing to refuse
  const scope = await storeScope(req, db);
  return scope.all || scope.ids.includes(Number(warehouseId));
}

/**
 * Throw a 403 naming the store when the request may not work it. Each id given
 * is checked; null/undefined ids are skipped.
 */
export async function assertStoreAccess(req, warehouseIds, db = pool) {
  const ids = (Array.isArray(warehouseIds) ? warehouseIds : [warehouseIds])
    .filter(v => v != null && v !== '');
  for (const id of ids) {
    if (!(await canUseStore(req, id, db))) {
      const { rows: [w] } = await db.query(
        'SELECT COALESCE(warehouse_name, name) AS name FROM warehouses WHERE id = $1', [id]);
      throw Object.assign(
        new Error(`You do not have access to ${w?.name || 'this store'}. Ask an inventory admin to add you to it.`),
        { status: 403, code: 'STORE_ACCESS_DENIED' }
      );
    }
  }
}

/**
 * Express helper for list routes: returns the store-id filter to apply, or null
 * when the request sees every store. An explicitly requested warehouse the user
 * may not see yields [] (an empty list, not a 403 — it is a filter).
 */
export async function storeFilter(req, requestedId = null, db = pool) {
  const scope = await storeScope(req, db);
  if (requestedId != null && requestedId !== '') {
    const id = Number(requestedId);
    return scope.all || scope.ids.includes(id) ? [id] : [];
  }
  return scope.all ? null : scope.ids;
}

/**
 * Load a store for a stock WRITE and prove the caller may use it: it exists, is
 * not retired, belongs to the caller's company (a global super admin takes the
 * store's company) and passes the store-access rule. Returns the store row.
 */
export async function resolveStoreForWrite(req, warehouseId, db = pool) {
  const id = parseInt(warehouseId, 10);
  if (!Number.isFinite(id)) throw Object.assign(new Error('Pick a store'), { status: 422 });
  const { rows: [w] } = await db.query(
    `SELECT id, company_id, COALESCE(warehouse_name, name) AS name, department_id
       FROM warehouses WHERE id = $1 AND deleted_at IS NULL`, [id]);
  const cid = companyOf(req);
  if (!w || (cid != null && Number(w.company_id) !== cid)) {
    throw Object.assign(new Error('Store not found'), { status: 404 });
  }
  await assertStoreAccess(req, id, db);
  return w;
}

/** Send a store-access error (or any error carrying .status) as JSON. */
export function sendStoreError(res, err) {
  return res.status(err.status || 500).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
}
