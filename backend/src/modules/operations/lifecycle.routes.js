import { Router } from 'express';
import pool from '../../config/db.js';
import { nextProdOrderNumber, nextAmcNumber, nextWarrantyNumber, nextWarrantyClaimNumber } from '../../shared/docNumber.js';
import { logAudit } from '../../services/AuditService.js';
import { notifyWorkflowEvent } from '../../services/WorkflowNotificationService.js';
import * as drive from '../../services/googleDrive.service.js';
import { copyRoutingToProductionOperations } from '../production/routingCopy.service.js';
import invoiceService from '../finance/services/invoice.service.js';
import { requiresRenewalApproval, isAuthorizedRenewalApprover, RENEWAL_APPROVAL_THRESHOLD } from '../../shared/renewalApproval.js';
import { requirePermission, permissionFor } from '../../middlewares/auth.middleware.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { companyOf } from '../../shared/scope.js';
import { toCsvObjects } from '../../shared/csv.js';
import {
  ensureProject, ProjectSetupError, setupErrorBody, lifecycleCustomerIdForOrder,
} from '../projects/services/projectCreation.service.js';
import {
  stageModel, nextStage, earlierStages, ENTRY_GATES, FINAL_STAGE, OPEN_STATUSES, isLegacyStage, derivedProductionStage,
} from '../../shared/projectStages.js';
import { checkGates, lifecycleScope } from './services/lifecycleGates.service.js';
import { getProjectClosureBlockers } from '../projects/services/projectClosure.service.js';
import { CLOSED_PROJECT_STATUSES } from '../projects/projectStatus.js';

const router = Router();

// companyOf(), not req.scope: the one correct company scope (15 Dec 26).
const cid = (req) => companyOf(req);

const actor = (req) => ({
  id: req.user?.userId || req.user?.id || null,
  name: req.user?.name || req.user?.email || 'System',
});

/*
 * Commissioning-report, warranty and warranty-claim routes only
 * (LEGACY_MIS_TO_PULSE_AUDIT.md, P0 Task 4). cid() above is
 * `req.scope?.company_id ?? null`, and every query here reads null as "all
 * companies" — so a login with no company and no global scope used to read and
 * write every company's records. These routes now refuse it, and refuse links
 * to another company's lifecycle / sales order / warranty / ticket / asset.
 */
const requireCompanyScope = (req, res, next) => {
  if (cid(req) == null && req.scope?.isGlobal !== true) {
    return res.status(403).json({ error: 'No company is assigned to this login.' });
  }
  next();
};

// Every AMC route is held to the caller's company (15 Dec 26: these routes
// alone skipped the guard, so a login with no company read every company's
// contracts).
router.use('/amc-contracts', requireCompanyScope);

// Commissioning lives in ONE place since 15 Dec 26: Service Desk's
// commissioning workflow (/commissioning — check-in, checklist, readings,
// customer sign-off, certificate, warranty). The Operations copy
// (commissioning_reports) is retired.
const commissioningMoved = (req, res) => res.status(410).json({
  error: 'Commissioning reports moved to the commissioning workflow (Operations → Post-Delivery → Commissioning).',
  code: 'COMMISSIONING_MOVED', moved_to: '/commissioning',
});

/** First link that does not belong to `companyId`, as an error message; else null. */
async function foreignLinkIn(companyId, links) {
  for (const [table, value, label] of links) {
    if (value === undefined || value === null || value === '') continue;
    const { rows } = await pool.query(
      `SELECT 1 FROM ${table} WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [parseInt(value, 10) || 0, companyId]
    );
    if (!rows.length) return `${label} not found in your company`;
  }
  return null;
}

/** First link that does not belong to the caller's company, as an error message; else null. */
const foreignLink = (req, links) => foreignLinkIn(cid(req), links);

/*
 * Lifecycle-instance routes (P1_PROJECT_LIFECYCLE_PLAN.md Phase 1, T1/T2): the
 * same company rules. A bootstrap reads the sales order in the caller's
 * company only, and the BOM / project a request names must be in the ORDER's
 * company (a global caller included).
 */
const bootstrapLinkError = (so, body = {}) => foreignLinkIn(so.company_id ?? null, [
  ['bom_headers', body.bom_id, 'BOM'],
  ['projects', body.project_id, 'Project'],
]);

export async function createProductionOrderFromSalesOrder(client, salesOrder, req, opts = {}) {
  const {
    product_name,
    quantity_planned,
    bom_id,
    project_id,
    planned_start_date,
    planned_end_date,
    priority = 'medium',
    notes,
  } = opts;

  const item = await client.query(
    `SELECT description AS item_description, quantity
     FROM sales_order_items
     WHERE order_id = $1
     ORDER BY id
     LIMIT 1`,
    [salesOrder.id]
  );
  const fallbackProductName = item.rows[0]?.item_description || `SO-${salesOrder.order_number || salesOrder.id}`;
  const fallbackQty = Number(item.rows[0]?.quantity || 1);
  const selectedProductName = product_name || fallbackProductName;
  const selectedQty = Number(quantity_planned || fallbackQty);

  const orderNo = await nextProdOrderNumber(client);
  const a = actor(req);

  const createdPo = await client.query(
    `INSERT INTO production_orders
      (production_order_no, sales_order_id, bom_id, project_id, product_name, quantity_planned, priority, planned_start_date, planned_end_date, notes, created_by, company_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [orderNo, salesOrder.id, bom_id || null, project_id || null, selectedProductName, selectedQty, priority, planned_start_date || null, planned_end_date || null, notes || null, a.id, salesOrder.company_id || null]
  );
  const po = createdPo.rows[0];

  if (bom_id) {
    await copyRoutingToProductionOperations(client, bom_id, po.id);
  }

  return po;
}

// Moved to the project creator, which is now its only internal user; kept
// exported from here for existing imports.
export { lifecycleCustomerIdForOrder };

// C4: order -> project + lifecycle (ensureProject(), the one project creator:
// confirmed order, order's company, reuse of the order's / its opportunity's
// project and of that project's single open lifecycle), then the production
// order — reused when the order already has one. Runs in the caller's
// transaction; any failure throws and the caller rolls everything back.
async function bootstrapLifecycleForSalesOrder(client, salesOrder, req, opts = {}) {
  const { auto_create_production_order = true } = opts;
  const a = actor(req);
  const setup = await ensureProject(client, {
    salesOrderId: salesOrder.id,
    projectId: opts.project_id || null,
    scopeCompanyId: cid(req),
    actor: { userId: a.id, name: a.name },
    lifecycleNotes: opts.stage_notes || 'Lifecycle bootstrapped from sales order',
  });
  if (setup.lifecycleExisted) {
    return { lifecycle: setup.lifecycle, production_order: null, existed: true };
  }

  let lifecycle = setup.lifecycle;
  let productionOrder = null;
  if (auto_create_production_order) {
    const { rows: existingPo } = await client.query(
      `SELECT id FROM production_orders WHERE sales_order_id = $1 ORDER BY id LIMIT 1`, [salesOrder.id]);
    productionOrder = existingPo[0]
      ? (await client.query(
        `UPDATE production_orders SET project_id = COALESCE(project_id, $2) WHERE id = $1 RETURNING *`,
        [existingPo[0].id, setup.project.id])).rows[0]
      : await createProductionOrderFromSalesOrder(client, salesOrder, req, { ...opts, project_id: setup.project.id });
    lifecycle = (await client.query(
      `UPDATE lifecycle_instances SET production_order_id = COALESCE(production_order_id, $1), updated_at = NOW()
        WHERE id = $2 RETURNING *`,
      [productionOrder.id, lifecycle.id])).rows[0];
  }
  return { lifecycle, production_order: productionOrder, existed: false };
}

// Gated on the owning module 2026-09-04. A live probe with a plain
// `employee` token returned other people's records from this router, and an
// employee has no routine need for this register — their own record reaches
// them through self-service. `employee` is denied servicedesk in role_permissions,
// which is what makes this gate real rather than decorative.
router.get('/instances', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { sales_order_id, current_stage, status, project_id, q } = req.query;
    const params = [companyId];
    // A lifecycle of a deleted project is not live work (15 Dec 26).
    const where = ['($1::int IS NULL OR li.company_id = $1)', '(li.project_id IS NULL OR pj.deleted_at IS NULL)'];
    if (project_id) { params.push(project_id); where.push(`li.project_id = $${params.length}`); }
    if (q && String(q).trim()) {
      params.push(`%${String(q).trim()}%`);
      const p = `$${params.length}`;
      where.push(`(li.lifecycle_number ILIKE ${p} OR so.order_number ILIKE ${p} OR so.customer_name ILIKE ${p}
                   OR pj.project_name ILIKE ${p} OR pj.project_code ILIKE ${p} OR pj.customer_name ILIKE ${p}
                   OR po.production_order_no ILIKE ${p})`);
    }
    if (sales_order_id) { params.push(sales_order_id); where.push(`li.sales_order_id = $${params.length}`); }
    if (current_stage) { params.push(current_stage); where.push(`li.current_stage = $${params.length}`); }
    if (status) { params.push(status); where.push(`li.status = $${params.length}`); }
    const { rows } = await pool.query(
      `SELECT li.*,
         so.order_number,
         po.production_order_no,
         pj.project_code, pj.project_name,
         COALESCE(pj.customer_name, so.customer_name) AS customer_name
       FROM lifecycle_instances li
       LEFT JOIN projects pj ON pj.id = li.project_id AND pj.company_id IS NOT DISTINCT FROM li.company_id
       -- Only an order / production order of the lifecycle's own company is
       -- shown: a mis-linked id must not leak another company's numbers.
       LEFT JOIN sales_orders so ON so.id = li.sales_order_id AND so.company_id IS NOT DISTINCT FROM li.company_id
       LEFT JOIN production_orders po ON po.id = li.production_order_id AND po.company_id IS NOT DISTINCT FROM li.company_id
       WHERE ${where.join(' AND ')}
       ORDER BY li.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// C5: a manual lifecycle. It belongs to a project — named, or the confirmed
// order's (created through ensureProject() when the order has none) — and a
// project or order that already has an open lifecycle is refused (409) rather
// than given a second one.
router.post('/instances', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  const { sales_order_id, production_order_id, project_id, customer_id, stage_notes } = req.body || {};
  const given = (v) => v !== undefined && v !== null && v !== '';
  if (!given(sales_order_id) && !given(project_id)) {
    return res.status(400).json({ error: 'A lifecycle belongs to a project or a confirmed sales order: give project_id or sales_order_id' });
  }
  // A global caller has no company of its own: the lifecycle takes the
  // company of what it links to, and every link must share it.
  let companyId = cid(req);
  if (companyId == null) {
    for (const [table, value] of [['projects', project_id], ['sales_orders', sales_order_id]]) {
      if (!given(value)) continue;
      const { rows: owner } = await pool.query(`SELECT company_id FROM ${table} WHERE id = $1`, [parseInt(value, 10) || 0]);
      if (owner[0]?.company_id != null) { companyId = owner[0].company_id; break; }
    }
    if (companyId == null) return res.status(400).json({ error: 'A project or sales order is required to place the lifecycle in a company' });
  }
  const foreign = await foreignLinkIn(companyId, [
    ['sales_orders', sales_order_id, 'Sales order'],
    ['production_orders', production_order_id, 'Production order'],
    ['projects', project_id, 'Project'],
    ['accounts', customer_id, 'Customer'],
  ]);
  if (foreign) return res.status(400).json({ error: foreign });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = actor(req);
    const setup = await ensureProject(client, {
      salesOrderId: given(sales_order_id) ? sales_order_id : null,
      projectId: given(project_id) ? project_id : null,
      scopeCompanyId: companyId,
      actor: { userId: a.id, name: a.name },
      lifecycleNotes: stage_notes || 'Lifecycle initiated',
      lifecycleLinks: { production_order_id, customer_id },
      conflictIfLifecycleOpen: true,
    });
    await client.query('COMMIT');
    res.status(201).json(setup.lifecycle);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof ProjectSetupError) return res.status(e.status).json(setupErrorBody(e));
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

router.post('/instances/from-sales-order/:id', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const soRes = await client.query(
      `SELECT * FROM sales_orders WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, cid(req)]
    );
    if (!soRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sales order not found' });
    }
    const so = soRes.rows[0];
    const linkError = await bootstrapLinkError(so, req.body || {});
    if (linkError) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: linkError });
    }

    const { lifecycle, production_order, existed } = await bootstrapLifecycleForSalesOrder(client, so, req, req.body || {});

    await client.query('COMMIT');
    res.status(existed ? 200 : 201).json({
      lifecycle,
      production_order,
      existed,
      sales_order: { id: so.id, order_number: so.order_number, customer_id: so.customer_id },
    });
  } catch (e) {
    await client.query('ROLLBACK');
    // 422 SALES_ORDER_NOT_CONFIRMED: set-up needs a confirmed order.
    if (e instanceof ProjectSetupError) return res.status(e.status).json(setupErrorBody(e));
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

router.post('/instances/auto-bootstrap/:id', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const soRes = await client.query(
      `SELECT * FROM sales_orders WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, cid(req)]
    );
    if (!soRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sales order not found' });
    }
    const so = soRes.rows[0];
    const linkError = await bootstrapLinkError(so, req.body || {});
    if (linkError) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: linkError });
    }
    const status = String(so.order_status || '').toLowerCase();
    const eligible = ['accepted', 'confirmed', 'won', 'approved', 'released'].includes(status);
    if (!eligible) {
      await client.query('ROLLBACK');
      return res.status(422).json({
        error: `Sales order status '${so.order_status}' is not eligible for auto-bootstrap`,
        required_statuses: ['accepted', 'confirmed', 'won', 'approved', 'released'],
      });
    }
    const { lifecycle, production_order, existed } = await bootstrapLifecycleForSalesOrder(client, so, req, req.body || {});
    await client.query('COMMIT');
    res.status(existed ? 200 : 201).json({ lifecycle, production_order, existed });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e instanceof ProjectSetupError) return res.status(e.status).json(setupErrorBody(e));
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ── Stage model, transitions and gates (P1_PROJECT_LIFECYCLE_PLAN.md Phase 4) ──
//
// The stage list, the only forward step from each stage and the gate that
// guards each stage all come from shared/projectStages.js; the evidence comes
// from services/lifecycleGates.service.js. Every route below:
//  - reads the lifecycle in the caller's company only (404 otherwise);
//  - locks it FOR UPDATE, so two transitions of one lifecycle serialise;
//  - writes one lifecycle_stage_history row (actor, reason, gate snapshot) —
//    history is never edited or deleted;
//  - leaves projects.status alone: the administrative state is not a stage.
//
// Permissions: view = servicedesk:view; advance / hold / resume =
// servicedesk:edit; going backwards, cancelling, reopening and completing =
// servicedesk:approve, and those need a written reason.

const REASON_MIN = 5;
const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj?.[k]]));

/** A refusal with its HTTP status and machine code. */
class TransitionError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const reasonOf = (body) => String(body?.reason ?? body?.remarks ?? '').trim();
const requireReason = (body, what) => {
  const reason = reasonOf(body);
  if (reason.length < REASON_MIN) {
    throw new TransitionError(400, 'REASON_REQUIRED', `A reason (at least ${REASON_MIN} characters) is required to ${what}`);
  }
  return reason;
};

/** Refuse moving a lifecycle whose project is administratively closed. */
function assertProjectOpen(scope) {
  if (scope.project && CLOSED_PROJECT_STATUSES.includes(scope.project.status)) {
    throw new TransitionError(409, 'PROJECT_CLOSED',
      `The project is ${scope.project.status}; reopen the project before moving its lifecycle`);
  }
}

async function writeHistory(client, { id, from, to, action, remarks, actor: a, snapshot = {} }) {
  await client.query(
    `INSERT INTO lifecycle_stage_history
       (lifecycle_instance_id, from_stage, to_stage, action, remarks, actor_id, actor_name, gate_snapshot)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, from, to, action, remarks || null, a.id, a.name, JSON.stringify(snapshot)]);
}

/**
 * Run one transition: lock the caller-company lifecycle, call fn, commit.
 * fn(client, instance, a) returns the updated row; a TransitionError becomes
 * its status, anything else a 500, and the transaction is rolled back.
 */
function transition(action, fn) {
  return async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT * FROM lifecycle_instances WHERE id=$1 AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
        [req.params.id, cid(req)]);
      if (!rows.length) throw new TransitionError(404, 'NOT_FOUND', 'Lifecycle instance not found');
      const a = actor(req);
      const { row, from, to } = await fn(client, rows[0], a, req);
      await client.query('COMMIT');
      logAudit({ userId: a.id, module: 'lifecycle', recordId: req.params.id, recordType: 'lifecycle_instance',
        action: 'workflow_transition', newData: { action, from, to, status: row.status }, req });
      if (action === 'advance') {
        notifyWorkflowEvent('lifecycle_advanced', { module: `Lifecycle (${from}→${to})`, recordId: req.params.id,
          submitterUserId: rows[0].created_by ?? null, comments: `${from} → ${to}` });
      }
      res.json(row);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e instanceof TransitionError) return res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
      // ux_lifecycle_open_per_project / _sales_order (Phase 3): another open lifecycle exists.
      if (e.code === '23505') {
        return res.status(409).json({ error: 'Another open lifecycle already exists for this project or sales order', code: 'LIFECYCLE_EXISTS' });
      }
      res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }
  };
}

// The stage model: stages in order, reserved ones, statuses, and the gate per stage.
router.get('/stages', requireCompanyScope, requirePermission('servicedesk', 'view'), (req, res) => {
  res.json(stageModel());
});

router.get('/instances/:id', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    // order_number: the linked order's number, the same field the list returns.
    // Joined only when the order is in the lifecycle's own company and not
    // deleted — otherwise null, never another company's number.
    const { rows } = await pool.query(
      `SELECT li.*, so.order_number, pj.project_code, pj.project_name,
              COALESCE(pj.customer_name, so.customer_name) AS customer_name
         FROM lifecycle_instances li
         LEFT JOIN sales_orders so
           ON so.id = li.sales_order_id AND so.company_id IS NOT DISTINCT FROM li.company_id AND so.deleted_at IS NULL
         LEFT JOIN projects pj ON pj.id = li.project_id AND pj.company_id IS NOT DISTINCT FROM li.company_id
        WHERE li.id=$1 AND ($2::int IS NULL OR li.company_id = $2)`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Lifecycle instance not found' });
    const history = await pool.query(
      `SELECT * FROM lifecycle_stage_history WHERE lifecycle_instance_id=$1 ORDER BY created_at DESC, id DESC`,
      [req.params.id]
    );
    const { gates, details, errors } = await checkGates(pool, rows[0]);
    const next = rows[0].status === 'active' ? nextStage(rows[0].current_stage) : null;
    res.json({
      ...rows[0],
      gates,
      gate_details: details,
      gate_errors: errors,
      next_stage: next,
      next_stage_gates: next ? ENTRY_GATES[next] || [] : [],
      derived_production_stage: derivedProductionStage(rows[0].current_stage),
      history: history.rows,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Forward, one stage, through the stage's gate. An explicit to_stage must be
// that next stage (jumps and reserved stages are refused).
router.post('/instances/:id/advance', requireCompanyScope, requirePermission('servicedesk', 'edit'),
  transition('advance', async (client, inst, a, req) => {
    if (inst.status !== 'active') {
      throw new TransitionError(409, 'NOT_ACTIVE', inst.status === 'on_hold'
        ? 'The lifecycle is on hold; resume it before advancing'
        : `A ${inst.status} lifecycle cannot advance`);
    }
    if (isLegacyStage(inst.current_stage)) {
      throw new TransitionError(409, 'LEGACY_STAGE', `'${inst.current_stage}' is a legacy stage with no transitions`);
    }
    const to = nextStage(inst.current_stage);
    if (!to) throw new TransitionError(409, 'FINAL_STAGE', `Already at ${inst.current_stage}; complete the lifecycle instead`);
    const requested = req.body?.to_stage;
    if (requested && requested !== to) {
      throw new TransitionError(422, 'INVALID_TRANSITION',
        `Cannot move ${inst.current_stage} -> ${requested}; the next stage is ${to}`, { allowed_next: to });
    }
    const evaluation = await checkGates(client, inst);
    assertProjectOpen(evaluation.scope);
    const required = ENTRY_GATES[to] || [];
    const failing = required.filter(k => !evaluation.gates[k]);
    if (failing.length) {
      throw new TransitionError(422, 'GATE_NOT_SATISFIED',
        `Cannot advance ${inst.current_stage} -> ${to}: ${failing.join(', ')} not satisfied`,
        { gates: evaluation.gates, failing, gate_details: pick(evaluation.details, required), gate_errors: evaluation.errors });
    }
    const { rows } = await client.query(
      `UPDATE lifecycle_instances
          SET current_stage=$1, stage_started_at=NOW(), stage_completed_at=NULL,
              stage_notes=COALESCE($2, stage_notes), updated_at=NOW()
        WHERE id=$3 RETURNING *`,
      [to, req.body?.remarks || null, inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to, action: 'advance', remarks: req.body?.remarks, actor: a,
      snapshot: { required, gates: pick(evaluation.gates, required), details: pick(evaluation.details, required) } });
    return { row: rows[0], from: inst.current_stage, to };
  }));

// Backwards, to any earlier active stage (default: the previous one). Approver only, with a reason.
router.post('/instances/:id/rollback', requireCompanyScope, requirePermission('servicedesk', 'approve'),
  transition('rollback', async (client, inst, a, req) => {
    const reason = requireReason(req.body, 'move a lifecycle back');
    if (inst.status !== 'active') {
      throw new TransitionError(409, 'NOT_ACTIVE', `A ${inst.status} lifecycle cannot be moved back`);
    }
    const allowed = earlierStages(inst.current_stage);
    const to = req.body?.to_stage || allowed[allowed.length - 1];
    if (!to || !allowed.includes(to)) {
      throw new TransitionError(422, 'INVALID_TRANSITION',
        `Cannot move ${inst.current_stage} back to ${to || '(none)'}`, { allowed_previous: allowed });
    }
    assertProjectOpen(await lifecycleScope(client, inst));
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET current_stage=$1, stage_started_at=NOW(), stage_completed_at=NULL, updated_at=NOW()
        WHERE id=$2 RETURNING *`, [to, inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to, action: 'rollback', remarks: reason, actor: a });
    return { row: rows[0], from: inst.current_stage, to };
  }));

router.post('/instances/:id/hold', requireCompanyScope, requirePermission('servicedesk', 'edit'),
  transition('hold', async (client, inst, a, req) => {
    if (inst.status !== 'active') throw new TransitionError(409, 'NOT_ACTIVE', `Only an active lifecycle can be put on hold (this one is ${inst.status})`);
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET status='on_hold', stage_notes=COALESCE($1, stage_notes), updated_at=NOW()
        WHERE id=$2 RETURNING *`, [req.body?.remarks || null, inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to: inst.current_stage, action: 'hold', remarks: req.body?.remarks, actor: a });
    return { row: rows[0], from: inst.current_stage, to: inst.current_stage };
  }));

// Resume is only the way back from on_hold. A completed or cancelled
// lifecycle is reopened (approver, reason) — never resumed.
router.post('/instances/:id/resume', requireCompanyScope, requirePermission('servicedesk', 'edit'),
  transition('resume', async (client, inst, a, req) => {
    if (inst.status !== 'on_hold') {
      throw new TransitionError(409, 'NOT_ON_HOLD', ['completed', 'cancelled'].includes(inst.status)
        ? `A ${inst.status} lifecycle cannot be resumed; an approver can reopen it`
        : 'Only a lifecycle on hold can be resumed');
    }
    assertProjectOpen(await lifecycleScope(client, inst));
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET status='active', stage_notes=COALESCE($1, stage_notes), updated_at=NOW()
        WHERE id=$2 RETURNING *`, [req.body?.remarks || null, inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to: inst.current_stage, action: 'resume', remarks: req.body?.remarks, actor: a });
    return { row: rows[0], from: inst.current_stage, to: inst.current_stage };
  }));

router.post('/instances/:id/cancel', requireCompanyScope, requirePermission('servicedesk', 'approve'),
  transition('cancel', async (client, inst, a, req) => {
    const reason = requireReason(req.body, 'cancel a lifecycle');
    if (!OPEN_STATUSES.includes(inst.status)) throw new TransitionError(409, 'NOT_OPEN', `A ${inst.status} lifecycle cannot be cancelled`);
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET status='cancelled', updated_at=NOW() WHERE id=$1 RETURNING *`, [inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to: inst.current_stage, action: 'cancel', remarks: reason, actor: a });
    return { row: rows[0], from: inst.current_stage, to: inst.current_stage };
  }));

// The explicit, authorised way back from completed / cancelled. Refused while
// another lifecycle of the same project or order is open (Phase 3 indexes).
router.post('/instances/:id/reopen', requireCompanyScope, requirePermission('servicedesk', 'approve'),
  transition('reopen', async (client, inst, a, req) => {
    const reason = requireReason(req.body, 'reopen a lifecycle');
    if (!['completed', 'cancelled'].includes(inst.status)) {
      throw new TransitionError(409, 'NOT_CLOSED', `Only a completed or cancelled lifecycle can be reopened (this one is ${inst.status})`);
    }
    assertProjectOpen(await lifecycleScope(client, inst));
    const { rows: open } = await client.query(
      `SELECT id, lifecycle_number FROM lifecycle_instances
        WHERE id <> $1 AND status IN ('active','on_hold')
          AND ((project_id IS NOT NULL AND project_id = $2) OR (sales_order_id IS NOT NULL AND sales_order_id = $3))
        LIMIT 1`, [inst.id, inst.project_id, inst.sales_order_id]);
    if (open.length) {
      throw new TransitionError(409, 'LIFECYCLE_EXISTS',
        `Lifecycle ${open[0].lifecycle_number} is already open for this project or order`, { lifecycle_id: open[0].id });
    }
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET status='active', stage_completed_at=NULL, updated_at=NOW() WHERE id=$1 RETURNING *`, [inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to: inst.current_stage, action: 'reopen', remarks: reason, actor: a });
    return { row: rows[0], from: inst.current_stage, to: inst.current_stage };
  }));

// Completion: only at Closure, approver only, with the project's closure
// blockers (open tasks, unbilled billing milestones, pending timesheets)
// cleared. An approver may complete over blockers only with a written
// override_reason, which is recorded with the blockers in the history.
// The project's own status is not changed here.
router.post('/instances/:id/complete', requireCompanyScope, requirePermission('servicedesk', 'approve'),
  transition('complete', async (client, inst, a, req) => {
    if (inst.status !== 'active') throw new TransitionError(409, 'NOT_ACTIVE', `A ${inst.status} lifecycle cannot be completed`);
    if (inst.current_stage !== FINAL_STAGE) {
      throw new TransitionError(409, 'NOT_AT_CLOSURE', `Only a lifecycle at ${FINAL_STAGE} can be completed (this one is at ${inst.current_stage})`);
    }
    const scope = await lifecycleScope(client, inst);
    const blockers = scope.projectId ? await getProjectClosureBlockers(client, scope.projectId) : [];
    const override = String(req.body?.override_reason ?? '').trim();
    if (blockers.length && override.length < REASON_MIN) {
      throw new TransitionError(422, 'CLOSURE_BLOCKED',
        'The project is not ready to close: ' + blockers.map(b => `${b.count} ${b.type.replace(/_/g, ' ')}`).join(', ')
        + `. An approver may complete anyway with an override_reason (at least ${REASON_MIN} characters).`,
        { blockers });
    }
    const { rows } = await client.query(
      `UPDATE lifecycle_instances SET status='completed', stage_completed_at=NOW(), updated_at=NOW() WHERE id=$1 RETURNING *`, [inst.id]);
    await writeHistory(client, { id: inst.id, from: inst.current_stage, to: inst.current_stage, action: 'complete',
      remarks: override || req.body?.remarks || null, actor: a,
      snapshot: { blockers, overridden: blockers.length > 0 } });
    return { row: rows[0], from: inst.current_stage, to: inst.current_stage };
  }));

router.post('/commissioning', commissioningMoved);
router.put('/commissioning/:id', commissioningMoved);

/**
 * Create an AMC contract on the order's trail (end-to-end order trace).
 *
 * Links: every id the caller names is held to the company (this route used
 * to store any sales order / lifecycle / commissioning id it was given). The
 * machine comes from equipment_id or, failing that, the ONE machine in the
 * company with the serial number; it fills project / sales order the caller
 * left blank. On create, the machine and its warranty point back at the
 * contract (only where they have none), so service tickets raised on that
 * machine pick the AMC up automatically.
 */
/** The customer (accounts.id) of a project, else of a sales order's party. */
async function customerAccountFor(db, { project_id, sales_order_id }) {
  if (project_id) {
    const { rows } = await db.query(`SELECT account_id FROM projects WHERE id = $1`, [project_id]);
    if (rows[0]?.account_id) return rows[0].account_id;
  }
  if (sales_order_id) {
    const { rows } = await db.query(
      `SELECT a.id FROM sales_orders so JOIN accounts a ON a.party_id = so.customer_id AND a.deleted_at IS NULL
        WHERE so.id = $1 LIMIT 1`, [sales_order_id]);
    if (rows[0]?.id) return rows[0].id;
  }
  return null;
}

class AmcInputError extends Error { constructor(m) { super(m); this.status = 400; } }

async function createAmcContract(client, companyId, a, body) {
  const {
    lifecycle_instance_id, commissioning_workflow_id,
    start_date, end_date,
    sla_response_hours = 24,
    preventive_visits_per_year = 4,
    status = 'active',
    coverage_notes,
    contract_value = 0,
    billing_frequency = 'Annual',
    payment_terms = 'Net 30',
    warranty_registration_id,
  } = body;
  let { sales_order_id, project_id, equipment_id, serial_number, account_id } = body;
  if (!start_date || !end_date) throw new AmcInputError('start_date and end_date are required');
  if (new Date(end_date) <= new Date(start_date)) throw new AmcInputError('end_date must be after start_date');

  const bad = await foreignLinkIn(companyId, [
    ['sales_orders', sales_order_id, 'Sales order'],
    ['lifecycle_instances', lifecycle_instance_id, 'Lifecycle'],
    ['commissioning_workflows', commissioning_workflow_id, 'Commissioning workflow'],
    ['projects', project_id, 'Project'],
    ['customer_equipment', equipment_id, 'Machine'],
    ['warranty_registrations', warranty_registration_id, 'Warranty'],
    ['accounts', account_id, 'Customer'],
  ]);
  if (bad) throw new AmcInputError(bad);

  let eq = null;
  if (equipment_id) {
    ({ rows: [eq] } = await client.query(`SELECT * FROM customer_equipment WHERE id = $1`, [equipment_id]));
  } else if (serial_number) {
    const { rows } = await client.query(
      `SELECT * FROM customer_equipment WHERE serial_number = $1 AND ($2::int IS NULL OR company_id = $2) LIMIT 2`,
      [String(serial_number).trim(), companyId]);
    if (rows.length === 1) eq = rows[0];
  }
  if (eq) {
    equipment_id  = eq.id;
    serial_number = serial_number || eq.serial_number;
    project_id    = project_id || eq.project_id || null;
  }
  if (!sales_order_id && project_id) {
    const { rows: [so] } = await client.query(
      `SELECT id FROM sales_orders WHERE project_id = $1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [project_id]);
    sales_order_id = so?.id ?? null;
  }

  account_id = account_id || await customerAccountFor(client, { project_id, sales_order_id });

  const contractNo = await nextAmcNumber();
  const nextRenewal = new Date(end_date);
  nextRenewal.setDate(nextRenewal.getDate() - 30);

  const { rows: [amc] } = await client.query(
    `INSERT INTO amc_contracts
      (lifecycle_instance_id, sales_order_id, commissioning_workflow_id, contract_number, start_date, end_date,
       sla_response_hours, preventive_visits_per_year, status, coverage_notes,
       contract_value, billing_frequency, payment_terms, serial_number, next_renewal_date,
       created_by, created_by_name, company_id, project_id, equipment_id, warranty_registration_id, account_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     RETURNING *`,
    [lifecycle_instance_id||null, sales_order_id||null, commissioning_workflow_id||null, contractNo, start_date, end_date,
     sla_response_hours, preventive_visits_per_year, status, coverage_notes||null,
     Number(contract_value)||0, billing_frequency, payment_terms, serial_number||null,
     nextRenewal.toISOString().slice(0,10), a.id, a.name, companyId,
     project_id||null, equipment_id||null, warranty_registration_id||null, account_id||null]
  );

  if (amc.equipment_id) {
    await client.query(
      `UPDATE customer_equipment SET amc_contract_id = $1 WHERE id = $2 AND amc_contract_id IS NULL`,
      [amc.id, amc.equipment_id]);
  }
  await client.query(
    `UPDATE warranty_registrations SET amc_contract_id = $1, updated_at = NOW()
      WHERE amc_contract_id IS NULL AND ($2::int IS NULL OR company_id = $2)
        AND (id = $3 OR ($4::int IS NOT NULL AND equipment_id = $4))`,
    [amc.id, companyId, amc.warranty_registration_id || 0, amc.equipment_id || null]);
  return amc;
}

router.post('/amc-contracts', requirePermission('servicedesk', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const a = actor(req);
    let amcRow;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      amcRow = await createAmcContract(client, companyId, a, req.body || {});
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e instanceof AmcInputError) return res.status(400).json({ error: e.message });
      throw e;
    } finally { client.release(); }
    const rows = [amcRow];
    logAudit({ userId: a.id, module: 'lifecycle', recordId: rows[0].id, recordType: 'amc_contract', action: 'create', newData: rows[0], req });
    notifyWorkflowEvent('amc_created', { module: 'AMC Contract', recordId: rows[0].contract_number, submitterUserId: a.id });

    // Auto-upload AMC document to Drive under customer folder
    if (drive.isDriveConfigured() && rows[0].sales_order_id) {
      pool.query(`SELECT customer_name FROM sales_orders WHERE id=$1`, [rows[0].sales_order_id])
        .then(async soRes => {
          const customerName = soRes.rows[0]?.customer_name;
          if (!customerName) return;
          const driveRes = await drive.uploadJsonRecord({
            data:         rows[0],
            fileName:     `AMC-${rows[0].contract_number}.json`,
            customerName,
            docType:      drive.DOC_TYPES.AMC_DOCUMENT,
            companyId,
          });
          await pool.query(
            `UPDATE amc_contracts SET drive_file_id=$1, drive_link=$2, updated_at=NOW() WHERE id=$3`,
            [driveRes.drive_file_id, driveRes.drive_link, rows[0].id]
          ).catch(() => {});
        }).catch(e => console.error('[amc/create/drive]', e.message));
    }

    res.status(201).json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/*
 * Warranty → AMC. Nothing proposed an AMC when a machine's warranty ran out,
 * so the hand-over from warranty to paid service was not tracked at all (live:
 * 0 AMC contracts against 5 active warranties). This lists every warranty
 * that ends within `days` (default 90) — or ended in the last 60 — with no AMC
 * on it or on its machine, and one call turns a warranty into a contract that
 * starts the day after the warranty ends.
 */
router.get('/amc-due', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 365);
    const { rows } = await pool.query(
      `SELECT w.id, w.warranty_number, w.serial_number, w.product_name, w.customer_name,
              w.warranty_start, w.warranty_end, w.status, w.equipment_id, w.sales_order_id, w.project_id,
              so.order_number, p.project_code,
              (w.warranty_end - CURRENT_DATE) AS days_left
         FROM warranty_registrations w
         LEFT JOIN sales_orders so ON so.id = w.sales_order_id
         LEFT JOIN projects p      ON p.id  = w.project_id
        WHERE ($1::int IS NULL OR w.company_id = $1)
          AND w.warranty_end IS NOT NULL
          AND w.warranty_end BETWEEN CURRENT_DATE - 60 AND CURRENT_DATE + $2::int
          AND w.amc_contract_id IS NULL
          AND LOWER(COALESCE(w.status, 'active')) NOT IN ('void', 'cancelled')
          AND NOT EXISTS (
            SELECT 1 FROM amc_contracts a
             WHERE a.deleted_at IS NULL AND LOWER(COALESCE(a.status, '')) NOT IN ('cancelled', 'expired')
               AND (a.warranty_registration_id = w.id
                    OR (w.equipment_id IS NOT NULL AND a.equipment_id = w.equipment_id)
                    OR (w.serial_number IS NOT NULL AND a.serial_number = w.serial_number)))
        ORDER BY w.warranty_end`,
      [companyId, days]);
    res.json({ days, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/amc-contracts/from-warranty/:id', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  const companyId = cid(req);
  const a = actor(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [w] } = await client.query(
      `SELECT * FROM warranty_registrations WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, companyId]);
    if (!w) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Warranty not found' }); }
    if (w.amc_contract_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This warranty already has an AMC contract', amc_contract_id: w.amc_contract_id });
    }
    const b = req.body || {};
    const months = Math.min(Math.max(parseInt(b.months, 10) || 12, 1), 60);
    // Starts the day after the warranty ends (or today, if it already has).
    const ymd = (d) => d.toISOString().slice(0, 10);
    const endYmd = w.warranty_end instanceof Date ? w.warranty_end.toLocaleDateString('en-CA') : String(w.warranty_end || '').slice(0, 10);
    const base = endYmd ? new Date(`${endYmd}T00:00:00Z`) : new Date();
    base.setUTCDate(base.getUTCDate() + 1);
    const todayUtc = new Date(`${new Date().toLocaleDateString('en-CA')}T00:00:00Z`);
    const start = base < todayUtc ? todayUtc : base;
    const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + months); end.setUTCDate(end.getUTCDate() - 1);

    const amc = await createAmcContract(client, companyId, a, {
      start_date: b.start_date || ymd(start),
      end_date: b.end_date || ymd(end),
      contract_value: b.contract_value ?? 0,
      billing_frequency: b.billing_frequency || 'Annual',
      preventive_visits_per_year: b.preventive_visits_per_year ?? 4,
      sla_response_hours: b.sla_response_hours ?? 24,
      status: b.status || 'active',
      coverage_notes: b.coverage_notes || `Follows warranty ${w.warranty_number}`,
      sales_order_id: w.sales_order_id, project_id: w.project_id,
      lifecycle_instance_id: w.lifecycle_instance_id, commissioning_workflow_id: w.commissioning_workflow_id,
      equipment_id: w.equipment_id, serial_number: w.serial_number,
      warranty_registration_id: w.id,
    });
    await client.query('COMMIT');
    logAudit({ userId: a.id, module: 'lifecycle', recordId: amc.id, recordType: 'amc_contract', action: 'create_from_warranty', newData: amc, req });
    res.status(201).json(amc);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally { client.release(); }
});

router.get('/amc-contracts', requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { lifecycle_instance_id, status, project_id, account_id, q, expiring_days } = req.query;
    const params = [companyId];
    const where = ['($1::int IS NULL OR ac.company_id = $1)', 'ac.deleted_at IS NULL'];
    if (lifecycle_instance_id) { params.push(lifecycle_instance_id); where.push(`ac.lifecycle_instance_id = $${params.length}`); }
    if (status) { params.push(status); where.push(`ac.status = $${params.length}`); }
    if (account_id) { params.push(account_id); where.push(`ac.account_id = $${params.length}`); }
    if (expiring_days) {
      params.push(Math.min(Math.max(parseInt(expiring_days, 10) || 90, 1), 730));
      where.push(`ac.end_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $${params.length}::int`);
    }
    if (q && String(q).trim()) {
      params.push(`%${String(q).trim()}%`);
      const p = `$${params.length}`;
      where.push(`(ac.contract_number ILIKE ${p} OR ac.serial_number ILIKE ${p} OR ac.product_name ILIKE ${p}
                   OR acc.account_name ILIKE ${p} OR acc.name ILIKE ${p} OR pj.project_name ILIKE ${p}
                   OR pj.project_code ILIKE ${p} OR so.order_number ILIKE ${p} OR so.customer_name ILIKE ${p})`);
    }
    // Projects → Lifecycle → AMC shows this same register filtered to one project (14 Dec 26).
    if (project_id) { params.push(project_id); where.push(`ac.project_id = $${params.length}`); }
    const { rows } = await pool.query(
      `SELECT ac.*,
         li.lifecycle_number,
         so.order_number,
         pj.project_code, pj.project_name,
         COALESCE(acc.account_name, acc.name, pj.customer_name, so.customer_name) AS customer_name,
         (ac.end_date - CURRENT_DATE) AS days_left
       FROM amc_contracts ac
       LEFT JOIN lifecycle_instances li ON li.id = ac.lifecycle_instance_id
       LEFT JOIN sales_orders so ON so.id = ac.sales_order_id
       LEFT JOIN projects pj ON pj.id = ac.project_id
       LEFT JOIN accounts acc ON acc.id = ac.account_id
       WHERE ${where.join(' AND ')}
       ORDER BY ac.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/amc-contracts/:id', requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT ac.*,
         li.lifecycle_number,
         so.order_number,
         wr.id AS linked_warranty_id, wr.warranty_end AS linked_warranty_end,
         wr.status AS linked_warranty_status,
         pj.project_code, pj.project_name,
         COALESCE(acc.account_name, acc.name, pj.customer_name, so.customer_name) AS customer_name
       FROM amc_contracts ac
       LEFT JOIN projects pj ON pj.id = ac.project_id
       LEFT JOIN accounts acc ON acc.id = ac.account_id
       LEFT JOIN lifecycle_instances li ON li.id = ac.lifecycle_instance_id
       LEFT JOIN sales_orders so ON so.id = ac.sales_order_id
       LEFT JOIN LATERAL (
         SELECT id, warranty_end, status FROM warranty_registrations w
          WHERE w.amc_contract_id = ac.id
             OR (w.serial_number IS NOT NULL AND w.serial_number = ac.serial_number)
          ORDER BY (w.amc_contract_id = ac.id) DESC, w.warranty_end DESC
          LIMIT 1
       ) wr ON true
       WHERE ac.id = $1 AND ($2::int IS NULL OR ac.company_id = $2) AND ac.deleted_at IS NULL`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'AMC contract not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/amc-contracts/:id', requirePermission('servicedesk', 'edit'), captureBefore('amc_contracts'), async (req, res) => {
  try {
    const { status, sla_response_hours, preventive_visits_per_year, coverage_notes, end_date,
            contract_value, billing_frequency, payment_terms, serial_number, start_date } = req.body;
    const companyId = cid(req);
    const { rows: [cur] } = await pool.query(
      `SELECT * FROM amc_contracts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`,
      [req.params.id, companyId]);
    if (!cur) return res.status(404).json({ error: 'AMC contract not found' });
    const s0 = start_date || (cur.start_date instanceof Date ? cur.start_date.toLocaleDateString('en-CA') : cur.start_date);
    const e0 = end_date || (cur.end_date instanceof Date ? cur.end_date.toLocaleDateString('en-CA') : cur.end_date);
    if (s0 && e0 && new Date(e0) <= new Date(s0)) return res.status(400).json({ error: 'End date must be after start date' });
    // Links (15 Dec 26: could only be set at creation). '' clears one.
    const LINKS = [['account_id', 'accounts', 'Customer'], ['project_id', 'projects', 'Project'],
                   ['sales_order_id', 'sales_orders', 'Sales order'], ['lifecycle_instance_id', 'lifecycle_instances', 'Lifecycle']];
    const linkVals = {};
    for (const [k, table, label] of LINKS) {
      if (req.body[k] === undefined) continue;
      const v = req.body[k] === '' || req.body[k] === null ? null : parseInt(req.body[k], 10);
      if (v !== null) {
        const bad = await foreignLinkIn(companyId, [[table, v, label]]);
        if (bad) return res.status(400).json({ error: bad });
      }
      linkVals[k] = v;
    }
    if (Object.keys(linkVals).length) {
      const sets = Object.keys(linkVals).map((k, i) => `${k} = $${i + 1}`);
      await pool.query(`UPDATE amc_contracts SET ${sets.join(', ')} WHERE id = $${sets.length + 1}`,
        [...Object.values(linkVals), cur.id]);
    }
    const { rows } = await pool.query(
      `UPDATE amc_contracts
       SET status                     = COALESCE($1,  status),
           sla_response_hours         = COALESCE($2,  sla_response_hours),
           preventive_visits_per_year = COALESCE($3,  preventive_visits_per_year),
           coverage_notes             = COALESCE($4,  coverage_notes),
           end_date                   = COALESCE($5,  end_date),
           contract_value             = COALESCE($6,  contract_value),
           billing_frequency          = COALESCE($7,  billing_frequency),
           payment_terms              = COALESCE($8,  payment_terms),
           serial_number              = COALESCE($9,  serial_number),
           start_date                 = COALESCE($10, start_date),
           next_renewal_date = CASE
             WHEN $5 IS NOT NULL THEN ($5::date - INTERVAL '30 days')::date
             ELSE next_renewal_date
           END,
           updated_at = NOW()
       WHERE id = $11 AND ($12::int IS NULL OR company_id = $12)
       RETURNING *`,
      [status||null, sla_response_hours||null, preventive_visits_per_year||null, coverage_notes||null,
       end_date||null, contract_value != null ? Number(contract_value) : null,
       billing_frequency||null, payment_terms||null, serial_number||null, start_date||null,
       req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'AMC contract not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.delete('/amc-contracts/:id', requirePermission('servicedesk', 'delete'), captureBefore('amc_contracts'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `UPDATE amc_contracts SET deleted_at = NOW(), status = 'cancelled', updated_at = NOW()
        WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL RETURNING id`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'AMC contract not found' });
    res.json({ success: true, id: rows[0].id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/amc-contracts/:id/generate-visits', requirePermission('servicedesk', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = cid(req);
    await client.query('BEGIN');
    const amcRes = await client.query(
      `SELECT * FROM amc_contracts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, companyId]
    );
    if (!amcRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'AMC contract not found' });
    }
    const amc = amcRes.rows[0];
    const start = new Date(amc.start_date);
    const end   = new Date(amc.end_date);
    const visitsPerYear  = Number(amc.preventive_visits_per_year) || 4;
    const intervalMonths = Math.max(1, Math.round(12 / visitsPerYear));
    const visits = [];

    let visitDate = new Date(start);
    while (visitDate <= end) {
      const dateStr = visitDate.toISOString().slice(0, 10);
      const inserted = await client.query(
        `INSERT INTO field_visits
          (customer_name, address, visit_date, visit_time, engineer_name, purpose,
           status, notes, amc_contract_id, serial_number, visit_type, company_id)
         VALUES ($1,$2,$3,'10:00','','Preventive Maintenance (AMC)','Scheduled',$4,$5,$6,'AMC',$7)
         RETURNING *`,
        [
          `AMC Contract #${amc.contract_number}`,
          '',
          dateStr,
          `Auto-generated from AMC contract ${amc.contract_number}`,
          amc.id,
          amc.serial_number || null,
          companyId,
        ]
      );
      visits.push(inserted.rows[0]);
      visitDate.setMonth(visitDate.getMonth() + intervalMonths);
    }

    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: req.params.id, recordType: 'amc_contract', action: 'generate_visits', newData: { count: visits.length }, req });
    res.status(201).json({ generated: visits.length, visits });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ── AMC generate-invoice ──────────────────────────────────────────────────────
router.post('/amc-contracts/:id/generate-invoice', requirePermission('servicedesk', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT * FROM amc_contracts WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'AMC contract not found' });
    const amc = rows[0];
    if (!amc.contract_value || parseFloat(amc.contract_value) === 0) {
      return res.status(422).json({ error: 'contract_value not set. Update the AMC contract first.' });
    }
    let billingAmount = parseFloat(amc.contract_value);
    const periodMonths = { Quarterly: 3, Monthly: 1, 'Half-Yearly': 6 }[amc.billing_frequency] || 12;
    billingAmount = billingAmount * periodMonths / 12;
    billingAmount = Math.round(billingAmount * 100) / 100;

    // This used to build an invoice-shaped object, stamp last_invoice_date
    // and return it — no invoice was ever created, so AMC billing never
    // reached Finance (no receivable, no journal) while the contract said it
    // had been invoiced. It now raises a real invoice through the one invoice
    // service, on the contract's sales order, once per billing period.
    if (!amc.sales_order_id) {
      return res.status(422).json({ error: 'Link this AMC contract to its sales order first — the invoice is raised to that order\'s customer.' });
    }
    if (amc.last_invoice_date) {
      const next = new Date(amc.last_invoice_date);
      next.setMonth(next.getMonth() + periodMonths);
      if (next > new Date() && req.body?.force !== true) {
        return res.status(409).json({
          error: `Already invoiced for this ${String(amc.billing_frequency || 'Annual').toLowerCase()} period (last invoice ${String(amc.last_invoice_date).slice(0, 10)}).`,
          code: 'AMC_PERIOD_INVOICED',
        });
      }
    }
    const { rows: [so] } = await pool.query(
      `SELECT customer_id, customer_name FROM sales_orders WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [amc.sales_order_id, companyId]);
    if (!so?.customer_id) return res.status(422).json({ error: 'The contract\'s sales order has no customer.' });

    const today = new Date().toLocaleDateString('en-CA');
    const due = new Date(Date.now() + 30 * 86400000).toLocaleDateString('en-CA');
    const desc = `AMC ${amc.billing_frequency || 'Annual'} billing — ${amc.contract_number}${amc.serial_number ? ` (S/N ${amc.serial_number})` : ''}`;
    let invoice;
    try {
      invoice = await invoiceService.createInvoice({
        customer_id: so.customer_id,
        invoice_date: today,
        due_date: due,
        subtotal: billingAmount, tax_amount: 0, total_amount: billingAmount,
        company_id: companyId,
        sales_order_id: amc.sales_order_id,
        notes: desc,
        items: [{ description: desc, quantity: 1, unit_price: billingAmount, tax_rate: 0, amount: billingAmount }],
      }, req.user?.employee_id ?? null);
    } catch (invErr) {
      return res.status(invErr.status || 500).json({ error: invErr.message, code: invErr.code });
    }
    await pool.query(`UPDATE amc_contracts SET last_invoice_date = CURRENT_DATE, updated_at = NOW() WHERE id=$1`, [amc.id]);
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: amc.id, recordType: 'amc_contract', action: 'invoice_generated', newData: { invoice_id: invoice.id, invoice_number: invoice.invoice_number, amount: billingAmount }, req });
    res.status(201).json({ success: true, invoice });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AMC renew ─────────────────────────────────────────────────────────────────
// Renewal Engine (Priority 5): added an approval gate (renewals above
// RENEWAL_APPROVAL_THRESHOLD need finance/admin sign-off — this endpoint had
// no role check at all before) and a real Payment step (an actual invoice,
// not just a contract-value field update), matching the same pattern applied
// to subscription renewal (sales.routes.js). Invoice creation happens before
// the contract is updated so a credit-limit (or other) failure blocks the
// renewal instead of silently proceeding.
router.post('/amc-contracts/:id/renew', requirePermission('servicedesk', 'add'), async (req, res) => {
  const client = await pool.connect();
  try {
    const companyId = cid(req);
    const { new_end_date, new_value, notes } = req.body;
    if (!new_end_date) return res.status(422).json({ error: 'new_end_date is required' });
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM amc_contracts WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) FOR UPDATE`,
      [req.params.id, companyId]
    );
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'AMC contract not found' }); }
    const amc = rows[0];
    const renewalValue = new_value || amc.contract_value;

    if (requiresRenewalApproval(renewalValue) && !isAuthorizedRenewalApprover(req)) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: `Renewals above ₹${RENEWAL_APPROVAL_THRESHOLD.toLocaleString('en-IN')} require finance/admin approval`,
      });
    }

    // Resolve the customer via sales_order_id -> sales_orders.customer_id —
    // the same real uuid link customer360.routes.js already uses for this
    // exact table, since amc_contracts has no customer_id of its own.
    let invoiceId = null;
    if (amc.sales_order_id) {
      const { rows: soRows } = await client.query(
        `SELECT customer_id FROM sales_orders WHERE id=$1`, [amc.sales_order_id]
      );
      const customerId = soRows[0]?.customer_id;
      if (customerId) {
        try {
          const invoice = await invoiceService.createInvoice({
            customer_id: customerId,
            invoice_date: new Date().toISOString().split('T')[0],
            due_date: new_end_date,
            subtotal: renewalValue,
            tax_amount: 0,
            total_amount: renewalValue,
            company_id: companyId,
            // AMC billing stays on the order's trail (end-to-end order trace).
            sales_order_id: amc.sales_order_id,
            items: [{
              description: `AMC renewal — ${amc.contract_number}`,
              quantity: 1, unit_price: renewalValue, tax_rate: 0, amount: renewalValue,
            }],
          }, req.user?.employee_id ?? null);
          invoiceId = invoice.id;
        } catch (invErr) {
          await client.query('ROLLBACK');
          return res.status(invErr.status || 500).json({ error: invErr.message, code: invErr.code });
        }
      }
    }

    await client.query(
      `INSERT INTO amc_renewal_history (amc_contract_id, renewed_by, old_end_date, new_end_date, new_value, notes, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [amc.id, req.user?.name || req.user?.email || 'System', amc.end_date, new_end_date, renewalValue, notes || null, companyId]
    );
    const nextRenewal = new Date(new_end_date);
    nextRenewal.setDate(nextRenewal.getDate() - 30);
    const { rows: updated } = await client.query(
      `UPDATE amc_contracts
       SET end_date=$1, contract_value=COALESCE($2,contract_value),
           status='active', renewal_count=COALESCE(renewal_count,0)+1,
           next_renewal_date=$3, updated_at=NOW()
       WHERE id=$4 RETURNING *`,
      [new_end_date, new_value || null, nextRenewal.toISOString().slice(0, 10), amc.id]
    );
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: amc.id, recordType: 'amc_contract', action: 'renew', newData: { old_end_date: amc.end_date, new_end_date }, req });
    res.json({ success: true, contract: updated[0], invoice_id: invoiceId });
  } catch (e) { await client.query('ROLLBACK'); res.status(500).json({ error: e.message }); }
  finally { client.release(); }
});

// ── AMC renewal history ───────────────────────────────────────────────────────
router.get('/amc-contracts/:id/renewals', requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT * FROM amc_renewal_history
       WHERE amc_contract_id=$1 AND ($2::int IS NULL OR company_id=$2)
       ORDER BY created_at DESC`,
      [req.params.id, companyId]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AMC export CSV ────────────────────────────────────────────────────────────
router.get('/amc-contracts/export/csv', requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT ac.contract_number, ac.serial_number, ac.start_date, ac.end_date,
              ac.contract_value, ac.billing_frequency, ac.payment_terms, ac.status,
              ac.sla_response_hours, ac.preventive_visits_per_year, ac.coverage_notes,
              ac.next_renewal_date, ac.renewal_count, ac.last_invoice_date,
              li.lifecycle_number, so.order_number
       FROM amc_contracts ac
       LEFT JOIN lifecycle_instances li ON li.id=ac.lifecycle_instance_id
       LEFT JOIN sales_orders so ON so.id=ac.sales_order_id
       WHERE ($1::int IS NULL OR ac.company_id=$1) AND ac.deleted_at IS NULL
       ORDER BY ac.created_at DESC`,
      [companyId]
    );
    const cols = ['contract_number','serial_number','start_date','end_date','contract_value',
      'billing_frequency','payment_terms','status','sla_response_hours','preventive_visits_per_year',
      'coverage_notes','next_renewal_date','renewal_count','last_invoice_date','lifecycle_number','order_number'];
    // Shared writer: same conditional quoting, plus neutralisation of values a
    // spreadsheet would evaluate as formulas. See shared/csv.js.
    const csv = toCsvObjects(rows, { columns: cols, minimal: true });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="amc_contracts_${new Date().toISOString().slice(0,10)}.csv"`);
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Commissioning sign-off — moved to /commissioning/:id/signoff ─────────────
router.put('/commissioning/:id/signoff', commissioningMoved);

// ── Warranty Registrations ────────────────────────────────────────────────────
router.get('/warranty', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { status, expiring_days, project_id, account_id, q: search } = req.query;
    let q = `SELECT wr.*, pj.project_code, pj.project_name, so.order_number, li.lifecycle_number,
                    COALESCE(acc.account_name, acc.name, wr.customer_name) AS customer_display
               FROM warranty_registrations wr
               LEFT JOIN projects pj ON pj.id = wr.project_id
               LEFT JOIN sales_orders so ON so.id = wr.sales_order_id
               LEFT JOIN lifecycle_instances li ON li.id = wr.lifecycle_instance_id
               LEFT JOIN accounts acc ON acc.id = wr.account_id
              WHERE ($1::int IS NULL OR wr.company_id=$1)`;
    const params = [companyId];
    if (account_id) { params.push(account_id); q += ` AND wr.account_id=$${params.length}`; }
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      const p = `$${params.length}`;
      q += ` AND (wr.warranty_number ILIKE ${p} OR wr.serial_number ILIKE ${p} OR wr.product_name ILIKE ${p}
                OR wr.customer_name ILIKE ${p} OR acc.account_name ILIKE ${p} OR pj.project_name ILIKE ${p})`;
    }
    if (status === 'expired') q += ' AND wr.warranty_end < CURRENT_DATE';
    else if (status) { params.push(status); q += ` AND LOWER(wr.status)=LOWER($${params.length}) AND (wr.warranty_end IS NULL OR wr.warranty_end >= CURRENT_DATE)`; }
    // Projects → Lifecycle → Warranty shows this register filtered to one project (14 Dec 26).
    if (project_id) { params.push(project_id); q += ` AND wr.project_id=$${params.length}`; }
    if (expiring_days) {
      const days = parseInt(expiring_days) || 30;
      params.push(days);
      q += ` AND wr.warranty_end <= NOW() + ($${params.length} || ' days')::INTERVAL AND wr.warranty_end >= NOW()`;
    }
    q += ' ORDER BY wr.warranty_end ASC';
    const now = new Date();
    const { rows } = await pool.query(q, params);
    res.json(rows.map(r => ({
      ...r,
      is_expired    : r.warranty_end && new Date(r.warranty_end) < now,
      days_remaining: r.warranty_end ? Math.ceil((new Date(r.warranty_end) - now) / 86400000) : null,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/warranty/:id', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT wr.*, wr.warranty_end < NOW() AS is_expired
       FROM warranty_registrations wr
       WHERE wr.id=$1 AND ($2::int IS NULL OR wr.company_id=$2)`,
      [req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Warranty not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/warranty', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { serial_number, product_name, customer_name, customer_id, site_id,
            warranty_start, warranty_end, warranty_type, coverage_parts, coverage_labour,
            coverage_travel, notes, lifecycle_instance_id, sales_order_id, asset_id, project_id } = req.body;
    let { account_id } = req.body;
    if (!serial_number || !warranty_start || !warranty_end) {
      return res.status(422).json({ error: 'serial_number, warranty_start, warranty_end are required' });
    }
    if (new Date(warranty_end) <= new Date(warranty_start)) {
      return res.status(422).json({ error: 'Warranty end must be after warranty start' });
    }
    const foreign = await foreignLink(req, [
      ['lifecycle_instances', lifecycle_instance_id, 'Lifecycle'],
      ['sales_orders', sales_order_id, 'Sales order'],
      ['assets_register', asset_id, 'Asset'],
      ['projects', project_id, 'Project'],
      ['accounts', account_id, 'Customer'],
    ]);
    if (foreign) return res.status(400).json({ error: foreign });
    account_id = account_id || await customerAccountFor(pool, { project_id, sales_order_id });
    let custName = customer_name;
    if (!custName && account_id) {
      const { rows: an } = await pool.query(`SELECT COALESCE(account_name, name) AS n FROM accounts WHERE id = $1`, [account_id]);
      custName = an[0]?.n;
    }
    const warrantyNumber = await nextWarrantyNumber();
    const { rows } = await pool.query(
      `INSERT INTO warranty_registrations
         (warranty_number, asset_id, sales_order_id, lifecycle_instance_id, serial_number,
          product_name, customer_name, customer_id, site_id, warranty_start, warranty_end,
          warranty_type, coverage_parts, coverage_labour, coverage_travel, notes, company_id, project_id, account_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [warrantyNumber, asset_id||null, sales_order_id||null, lifecycle_instance_id||null,
       serial_number, product_name||serial_number, custName||'Unknown',
       customer_id||null, site_id||null, warranty_start, warranty_end,
       warranty_type||'Comprehensive', coverage_parts !== false, coverage_labour !== false,
       coverage_travel === true, notes||null, companyId, project_id||null, account_id||null]
    );
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: rows[0].id, recordType: 'warranty_registration', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/warranty/:id', requireCompanyScope, requirePermission('servicedesk', 'edit'), captureBefore('warranty_registrations'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows: [cur] } = await pool.query(
      `SELECT * FROM warranty_registrations WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
    if (!cur) return res.status(404).json({ error: 'Warranty not found' });
    const b = req.body || {};
    // Every field of the registration can be corrected (15 Dec 26: only end
    // date, type, coverage, notes and status could, and there was no screen).
    const TEXT = ['serial_number', 'product_name', 'customer_name', 'warranty_type', 'notes', 'status', 'coverage_description'];
    const DATE = ['warranty_start', 'warranty_end'];
    const BOOL = ['coverage_parts', 'coverage_labour', 'coverage_travel'];
    const LINK = [['account_id', 'accounts', 'Customer'], ['project_id', 'projects', 'Project'],
                  ['sales_order_id', 'sales_orders', 'Sales order'], ['lifecycle_instance_id', 'lifecycle_instances', 'Lifecycle']];
    const set = {};
    for (const k of TEXT) if (b[k] !== undefined) set[k] = b[k] === '' ? null : String(b[k]);
    for (const k of DATE) if (b[k] !== undefined && b[k]) set[k] = b[k];
    for (const k of BOOL) if (b[k] !== undefined) set[k] = b[k] === true || b[k] === 'true';
    for (const [k, table, label] of LINK) {
      if (b[k] === undefined) continue;
      const v = b[k] === '' || b[k] === null ? null : parseInt(b[k], 10);
      if (v !== null) {
        const bad = await foreignLink(req, [[table, v, label]]);
        if (bad) return res.status(400).json({ error: bad });
      }
      set[k] = v;
    }
    if (set.serial_number === null) return res.status(422).json({ error: 'Serial number is required' });
    const ymd = (d) => (d instanceof Date ? d.toLocaleDateString('en-CA') : String(d || '').slice(0, 10));
    const start = set.warranty_start || ymd(cur.warranty_start);
    const end = set.warranty_end || ymd(cur.warranty_end);
    if (start && end && new Date(end) <= new Date(start)) return res.status(422).json({ error: 'Warranty end must be after warranty start' });
    if (!Object.keys(set).length) return res.json(cur);
    const keys = Object.keys(set);
    const { rows } = await pool.query(
      `UPDATE warranty_registrations SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW()
        WHERE id = $${keys.length + 1} RETURNING *`, [...Object.values(set), cur.id]);
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: cur.id, recordType: 'warranty_registration', action: 'update', newData: rows[0], req });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/warranty/:id', requireCompanyScope, requirePermission('servicedesk', 'delete'), captureBefore('warranty_registrations'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `DELETE FROM warranty_registrations w WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)
         AND NOT EXISTS (SELECT 1 FROM warranty_claims c WHERE c.warranty_registration_id = w.id)
         AND NOT EXISTS (SELECT 1 FROM amc_contracts a WHERE a.warranty_registration_id = w.id AND a.deleted_at IS NULL)
       RETURNING id`,
      [req.params.id, companyId]
    );
    if (!rows.length) {
      const { rows: ex } = await pool.query(`SELECT 1 FROM warranty_registrations WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
      if (ex.length) return res.status(409).json({ error: 'This warranty has claims or an AMC contract against it. Set its status to Void instead of deleting it.' });
    }
    if (!rows.length) return res.status(404).json({ error: 'Warranty not found' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Warranty Claims ───────────────────────────────────────────────────────────
router.get('/warranty-claims', requireCompanyScope, requirePermission('servicedesk', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { status, warranty_registration_id, project_id } = req.query;
    let q = `SELECT wc.*, wr.serial_number AS warranty_serial, wr.product_name, wr.warranty_number,
                    COALESCE(acc.account_name, acc.name, wr.customer_name) AS customer_name
             FROM warranty_claims wc
             LEFT JOIN warranty_registrations wr ON wr.id=wc.warranty_registration_id
             LEFT JOIN accounts acc ON acc.id = wr.account_id
             WHERE ($1::int IS NULL OR wc.company_id=$1)`;
    const params = [companyId];
    if (req.query.q && String(req.query.q).trim()) {
      params.push(`%${String(req.query.q).trim()}%`);
      const p = `$${params.length}`;
      q += ` AND (wc.claim_number ILIKE ${p} OR wc.serial_number ILIKE ${p} OR wr.serial_number ILIKE ${p}
                OR wc.issue_description ILIKE ${p} OR wc.failure_mode ILIKE ${p} OR wr.customer_name ILIKE ${p})`;
    }
    if (project_id) { params.push(project_id); q += ` AND wr.project_id=$${params.length}`; }
    if (status) { params.push(status); q += ` AND wc.status=$${params.length}`; }
    if (warranty_registration_id) { params.push(warranty_registration_id); q += ` AND wc.warranty_registration_id=$${params.length}`; }
    q += ' ORDER BY wc.created_at DESC';
    res.json((await pool.query(q, params)).rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/warranty-claims', requireCompanyScope, requirePermission('servicedesk', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { warranty_registration_id, ticket_id, serial_number, issue_description,
            failure_mode, parts_replaced, labour_hours, claim_value } = req.body;
    if (!issue_description) return res.status(422).json({ error: 'issue_description is required' });
    const foreign = await foreignLink(req, [
      ['warranty_registrations', warranty_registration_id, 'Warranty'],
      ['support_tickets', ticket_id, 'Ticket'],
    ]);
    if (foreign) return res.status(400).json({ error: foreign });
    const claimNumber = await nextWarrantyClaimNumber();
    const { rows } = await pool.query(
      `INSERT INTO warranty_claims
         (claim_number, warranty_registration_id, ticket_id, serial_number, issue_description,
          failure_mode, parts_replaced, labour_hours, claim_value, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [claimNumber, warranty_registration_id||null, ticket_id||null, serial_number||null,
       issue_description, failure_mode||null, JSON.stringify(parts_replaced||[]),
       labour_hours||0, claim_value||0, companyId]
    );
    logAudit({ userId: req.user?.userId, module: 'lifecycle', recordId: rows[0].id, recordType: 'warranty_claim', action: 'create', newData: rows[0], req });
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/warranty-claims/:id', requireCompanyScope, requirePermission('servicedesk', 'edit'), captureBefore('warranty_claims'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { status, resolution_notes } = req.body;
    // Claim details stay correctable until the claim is decided (15 Dec 26).
    const DETAIL = ['issue_description', 'failure_mode', 'serial_number', 'labour_hours', 'claim_value'];
    if (DETAIL.some(k => req.body[k] !== undefined)) {
      const { rows: [cl] } = await pool.query(`SELECT status FROM warranty_claims WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`, [req.params.id, companyId]);
      if (!cl) return res.status(404).json({ error: 'Claim not found' });
      if (['approved', 'rejected', 'closed'].includes(String(cl.status).toLowerCase())) {
        return res.status(409).json({ error: 'A decided claim cannot be edited' });
      }
      if (req.body.issue_description !== undefined && !String(req.body.issue_description).trim()) {
        return res.status(422).json({ error: 'Issue description is required' });
      }
      for (const k of ['labour_hours', 'claim_value']) {
        if (req.body[k] !== undefined && (!Number.isFinite(Number(req.body[k])) || Number(req.body[k]) < 0)) {
          return res.status(422).json({ error: `${k.replace('_', ' ')} must be 0 or more` });
        }
      }
      await pool.query(
        `UPDATE warranty_claims SET issue_description = COALESCE($1, issue_description), failure_mode = COALESCE($2, failure_mode),
           serial_number = COALESCE($3, serial_number), labour_hours = COALESCE($4, labour_hours), claim_value = COALESCE($5, claim_value),
           updated_at = NOW() WHERE id = $6`,
        [req.body.issue_description ?? null, req.body.failure_mode ?? null, req.body.serial_number ?? null,
         req.body.labour_hours != null ? Number(req.body.labour_hours) : null,
         req.body.claim_value != null ? Number(req.body.claim_value) : null, req.params.id]);
    }
    // Deciding a claim is an approval: it needs servicedesk:approve, and the
    // approver recorded is the logged-in user, never body.approved_by.
    const deciding = ['approved', 'rejected'].includes(status);
    let approved_by = null;
    if (deciding) {
      const perm = await permissionFor(req, 'servicedesk');
      if (!perm?.can_approve) {
        return res.status(403).json({ error: 'Approving or rejecting a warranty claim needs servicedesk approve permission' });
      }
      const { rows: me } = await pool.query(`SELECT name, email FROM users WHERE id = $1`, [actor(req).id]);
      approved_by = me[0]?.name || me[0]?.email || String(actor(req).id);
    }
    const { rows } = await pool.query(
      `UPDATE warranty_claims
       SET status           = COALESCE($1, status),
           resolution_notes = COALESCE($2, resolution_notes),
           approved_by      = COALESCE($3, approved_by),
           approved_at = CASE WHEN $1='approved' AND approved_at IS NULL THEN NOW() ELSE approved_at END,
           closed_at   = CASE WHEN $1 IN ('closed','rejected') AND closed_at IS NULL THEN NOW() ELSE closed_at END,
           updated_at  = NOW()
       WHERE id=$4 AND ($5::int IS NULL OR company_id=$5) RETURNING *`,
      [status||null, resolution_notes||null, approved_by||null, req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Claim not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/commissioning', commissioningMoved);
router.get('/commissioning/:id', commissioningMoved);

export default router;
