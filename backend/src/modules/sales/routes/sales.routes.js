import express from 'express';
const router = express.Router();
import { verifyToken, requirePermission, allowRoles } from '../../../middlewares/auth.middleware.js';
import { logAudit } from '../../../services/AuditService.js';
import { notifyWorkflowEvent } from '../../../services/WorkflowNotificationService.js';
import quotationsRepository from '../repositories/quotations.repository.js';
import salesOrdersRepository from '../repositories/salesOrders.repository.js';
import salesTargetsRepository from '../repositories/salesTargets.repository.js';
import pool from '../../../config/db.js';
import * as drive from '../../../services/googleDrive.service.js';
// Commission is paid on the yearly target achieved (owner, 9 Dec 26): one system,
// salesIncentive.service.js. Orders no longer create per-order commission
// entries; clawback stays for entries made before the change.
import { clawbackOrderCommission } from '../../../services/commissionService.js';
import { incentiveReport, incentiveRule, businessToday } from '../services/salesIncentive.service.js';
import { ruleValueProblems } from '../../payroll/statutoryRules.js';
import { permissionFor as permissionOf } from '../../../middlewares/auth.middleware.js';
import { companyOf } from '../../../shared/scope.js';
import { resolveCampaignId } from '../../marketing/campaignLink.js';
import { priceForItem } from '../services/priceLookup.service.js';
import { cleanPrefix } from '../../../shared/docNumber.js';
import partyCredit, { evaluateCredit } from '../../finance/services/partyCredit.service.js';
import orderPromising from '../services/orderPromising.service.js';
import { sqlEmployeeActive, sqlSalesOrderCounted, sqlOpportunityOpen } from '../../../shared/statusSets.js';
import { employeeOf } from '../../../shared/scope.js';
import invoiceService from '../../finance/services/invoice.service.js';
import { createProductionOrderFromSalesOrder } from '../../operations/lifecycle.routes.js';
import { ensureProject } from '../../projects/services/projectCreation.service.js';
import { requiresRenewalApproval, isAuthorizedRenewalApprover, RENEWAL_APPROVAL_THRESHOLD } from '../../../shared/renewalApproval.js';
import { createInstallationRequest } from '../../servicedesk/routes/installation.routes.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { WorkflowError, assertFinalInspectionGate, nextDispatchRef, qcRequirementStatus } from '../../warehouse/pickListWorkflow.service.js';
import { toCsv } from '../../../shared/csv.js';
import { notifyApprovers } from '../services/discountApprovals.service.js';
import { renewSubscription } from '../services/subscriptionRenewal.service.js';
import { resolveActivityLinks } from '../../crm/services/activityLinks.js';
import multer from 'multer';
import { uploadFile, deleteFile } from '../../../services/StorageService.js';

// SO acceptance -> lifecycle + project + production order, as ONE transaction.
//
// All-or-nothing on purpose (LEGACY_MIS_TO_PULSE_AUDIT.md §4). The project and
// production-order steps used to sit in SAVEPOINTs that swallowed their errors,
// so a failure committed a lifecycle with no project or no production order —
// and because a lifecycle now existed, every retry returned 'already_exists'
// and the gap could never be filled. Now any failure rolls everything back and
// is reported with the step it failed at; re-confirming the order retries.
//
// Never duplicates:
//  - the sales order row is locked FOR UPDATE, so concurrent confirms of the
//    same order serialise and the second sees the first one's lifecycle;
//  - project and lifecycle come from ensureProject() (projects/services/
//    projectCreation.service.js), the one project creator: it locks the order's
//    opportunity (the same lock a Won conversion takes), so a won opportunity
//    and its order cannot each create a project; it reuses the opportunity's or
//    the order's project and that project's single open lifecycle;
//  - an existing production order for the order is reused.
async function autoBootstrapLifecycleOnOrderAccept(salesOrderId, user) {
  const client = await pool.connect();
  let step = 'sales order';
  try {
    await client.query('BEGIN');
    const soRes = await client.query(
      `SELECT * FROM sales_orders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [salesOrderId]
    );
    if (!soRes.rows.length) {
      await client.query('ROLLBACK');
      return { skipped: true, reason: 'sales_order_not_found' };
    }
    const so = soRes.rows[0];
    const status = String(so.order_status || '').toLowerCase();
    const eligible = ['accepted', 'confirmed', 'won', 'approved', 'released'].includes(status);
    if (!eligible) {
      await client.query('ROLLBACK');
      return { skipped: true, reason: 'status_not_eligible', status: so.order_status };
    }

    const existing = await client.query(
      `SELECT id FROM lifecycle_instances WHERE sales_order_id=$1 AND status IN ('active','on_hold') LIMIT 1`,
      [salesOrderId]
    );
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return { skipped: true, reason: 'already_exists', lifecycle_id: existing.rows[0].id };
    }

    const actorId = user?.userId || user?.id || null;
    const actorName = user?.name || user?.email || 'System';

    // Project + lifecycle through the one project creator: it re-reads the
    // (already locked) order, locks the order's own opportunity, reuses that
    // opportunity's or this order's project, and reuses the project's open
    // lifecycle — attaching this order to it — instead of starting a second.
    step = 'project';
    const setup = await ensureProject(client, {
      salesOrderId,
      actor: { userId: actorId, name: actorName },
      lifecycleNotes: 'Auto-bootstrapped on sales order acceptance',
    });
    const projectId = setup.project.id;
    const lifecycleId = setup.lifecycle.id;

    // The Production Order this Sales Order is meant to trigger, reusing one
    // that already exists for the order (e.g. raised by hand in Production).
    step = 'production order';
    let productionOrderId;
    const existingPo = await client.query(
      `SELECT id FROM production_orders WHERE sales_order_id=$1 ORDER BY id LIMIT 1`,
      [salesOrderId]
    );
    if (existingPo.rows.length) {
      productionOrderId = existingPo.rows[0].id;
      await client.query(
        `UPDATE production_orders SET project_id=COALESCE(project_id, $2) WHERE id=$1`,
        [productionOrderId, projectId]
      );
    } else {
      // Best-effort BOM match by product name, same pattern the lifecycle "design"
      // gate already uses, so a matched BOM also seeds production_operations.
      const firstItem = await client.query(
        `SELECT description AS item_description FROM sales_order_items WHERE order_id=$1 ORDER BY id LIMIT 1`,
        [salesOrderId]
      );
      let bomId = null;
      if (firstItem.rows[0]?.item_description) {
        const bomMatch = await client.query(
          `SELECT id FROM bom_headers
            WHERE product_name ILIKE '%' || $1 || '%' AND status='active'
              AND company_id IS NOT DISTINCT FROM $2
            LIMIT 1`,
          [firstItem.rows[0].item_description, so.company_id ?? null]
        );
        bomId = bomMatch.rows[0]?.id || null;
      }
      const po = await createProductionOrderFromSalesOrder(client, so, { user }, { bom_id: bomId, project_id: projectId });
      productionOrderId = po.id;
    }
    await client.query(
      `UPDATE lifecycle_instances SET production_order_id=COALESCE(production_order_id, $1), updated_at=NOW() WHERE id=$2`,
      [productionOrderId, lifecycleId]
    );

    await client.query('COMMIT');
    return { skipped: false, lifecycle_id: lifecycleId, project_id: projectId, production_order_id: productionOrderId };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    // ensureProject() names its own step (sales order / opportunity / project / lifecycle).
    const failedAt = e.step || step;
    console.error(`[autoBootstrap] SO ${salesOrderId}: failed at ${failedAt}, everything rolled back:`, e.message);
    // reason:'error' shares the skipped:true shape with legitimate no-ops
    // (sales_order_not_found/status_not_eligible/already_exists) on purpose,
    // but carries failed:true + the step, which bootstrapWarning() turns into
    // the response warning.
    return { skipped: true, failed: true, reason: 'error', step: failedAt, error: e.message };
  } finally {
    client.release();
  }
}

// The response warning for a failed bootstrap: what failed, why, and that
// nothing was left half-created, so confirming the order again is a safe retry.
function bootstrapWarning(bootstrap, done) {
  if (!bootstrap?.failed) return null;
  return `${done}, but automatic project / production set-up failed while creating the ${bootstrap.step}: ${bootstrap.error}. `
    + 'Nothing was created — fix the cause and confirm the order again to retry.';
}

router.use(verifyToken);

// ── Quotations ────────────────────────────────────────────────────────────────

router.get('/quotations', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const quotations = await quotationsRepository.findAll({
      ...req.query,
      company_id: companyOf(req),
    });
    res.json(quotations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Static sub-routes MUST come before /:id
router.get('/quotations/next-number', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const number = await quotationsRepository.peekNextQuotationNumber(companyOf(req));
    res.json({ number, preview: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/quotations/stats', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const r = await pool.query(`
      SELECT
        COUNT(*)::int                                                                      AS total,
        COUNT(*) FILTER (WHERE status = 'accepted')::int                                  AS accepted,
        COUNT(*) FILTER (WHERE status IN ('sent','draft'))::int                            AS sent_pending,
        COALESCE(SUM(total_amount) FILTER (WHERE status NOT IN ('rejected','expired')), 0) AS total_value,
        ROUND(
          COUNT(*) FILTER (WHERE status = 'accepted')::numeric
          / NULLIF(COUNT(*), 0) * 100, 1
        )                                                                                  AS acceptance_rate
      FROM quotations
      WHERE deleted_at IS NULL
        AND ($1::int IS NULL OR company_id = $1)
    `, [companyId]);
    res.json({ data: r.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Quotations CSV Export ─────────────────────────────────────────────────────
router.get('/quotations/export', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const rows = await quotationsRepository.findAll({ company_id: cid, status: req.query.status });

    const headers = ['Quotation #','Version','Customer','Status','Date','Valid Until','Subtotal','Tax','Total','Notes'];
    const toRow = r => [
      r.quotation_number, r.version || 1, r.customer_name, r.status,
      r.quotation_date ? new Date(r.quotation_date).toISOString().split('T')[0] : '',
      r.validity_date  ? new Date(r.validity_date).toISOString().split('T')[0]  : '',
      r.subtotal, r.tax_amount, r.total_amount,
      (r.notes || '').replace(/[\r\n,]/g, ' '),
    ];

    // Customer names and quotation notes are user-entered. See shared/csv.js.
    const csv = toCsv(headers, rows.map(toRow));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="quotations_${Date.now()}.csv"`);
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/quotations/:id', requirePermission('sales', 'view'), async (req, res) => {
  try {
    // Scoped to the caller's company (any company's quotation was readable by id).
    const quotation = await quotationsRepository.findById(req.params.id, companyOf(req));
    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    res.json(quotation);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/quotations', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const userId    = req.user?.userId ?? req.user?.id;
    const companyId = companyOf(req);
    // Always taken here, never from the form (its number is a preview).
    const quotation_number = await quotationsRepository.getNextQuotationNumber(undefined, companyOf(req));
    // A quotation raised from Sales can name the opportunity it answers. The
    // deal must be this company's; it then links back (opportunities.quotation_id)
    // so the board shows it and conversion counts it. Only 1 of 9 quotations
    // carried an opportunity before (3 Dec 26).
    const oppId = req.body.opportunity_id || null;
    if (oppId) {
      const ok = await pool.query(
        `SELECT id FROM opportunities WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
        [oppId, companyId]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Opportunity not found' });
    }
    const quotation = await quotationsRepository.create({
      ...req.body,
      opportunity_id: oppId,
      quotation_number,
      company_id: companyId,
      created_by: userId,
    });
    if (oppId) {
      await pool.query(
        `UPDATE opportunities SET quotation_id = $1, updated_at = NOW() WHERE id = $2 AND quotation_id IS NULL`,
        [quotation.id, oppId]).catch(() => {});
    }
    logAudit({ userId, module: 'sales', recordId: quotation.id, recordType: 'quotation', action: 'create', newData: quotation, req });
    res.status(201).json(quotation);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// The caller's own quotation, or null. PUT and DELETE had no company check, so
// any quotation id from another tenant could be edited or deleted (3 Dec 26).
async function ownQuotation(req) {
  const { rows } = await pool.query(
    `SELECT id FROM quotations WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
    [req.params.id, companyOf(req)]);
  return rows[0] || null;
}

router.put('/quotations/:id', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    if (!(await ownQuotation(req))) return res.status(404).json({ error: 'Quotation not found' });
    const body = { ...req.body };
    delete body.company_id;
    // Status by hand (9 Dec 26): only sent / accepted / rejected, and never on a
    // quotation that is already closed — converted, revised and expired belong to
    // their own workflows (convert, revise, the expiry job). Rejecting needs a reason.
    if (body.status !== undefined) {
      const next = String(body.status || '').toLowerCase();
      const cur = await quotationsRepository.findById(req.params.id, companyOf(req));
      const now = String(cur?.status || '').toLowerCase();
      if (next !== now) {
        if (!['sent', 'accepted', 'rejected'].includes(next)) {
          return res.status(400).json({ error: `A quotation cannot be set to "${body.status}" by hand.` });
        }
        if (['converted', 'revised', 'expired', 'rejected'].includes(now)) {
          return res.status(409).json({ error: `This quotation is ${now} — make a revision to change it.` });
        }
        if (next === 'rejected') {
          const reason = String(body.reject_reason || '').trim();
          if (!reason) return res.status(400).json({ error: 'Say why the customer rejected it.' });
          body.reject_reason = reason;
        }
      }
      body.status = next;
    }
    if (body.status !== 'rejected') delete body.reject_reason;
    // Marking it sent or accepted here must pass the same review as Send.
    if (['sent', 'accepted'].includes(String(body.status || '').toLowerCase())) {
      const q = await quotationsRepository.findById(req.params.id, companyOf(req));
      const review = await quotationReviewGate(q, companyOf(req), req);
      if (review) return res.status(review.status).json(review.body);
    }
    if (body.campaign_id !== undefined) {
      body.campaign_id = body.campaign_id === '' || body.campaign_id === null
        ? null : await resolveCampaignId(pool, companyOf(req), { campaign_id: body.campaign_id });
    }
    req.body = body;
    const quotation = await quotationsRepository.update(req.params.id, req.body);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'quotation', action: 'update', newData: quotation, req });
    res.json(quotation);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/quotations/:id', requirePermission('sales', 'delete'), async (req, res) => {
  try {
    if (!(await ownQuotation(req))) return res.status(404).json({ error: 'Quotation not found' });
    await quotationsRepository.delete(req.params.id);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'quotation', action: 'delete', req });
    res.json({ message: 'Quotation deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/quotations/:id/items', requirePermission('sales', 'view'), async (req, res) => {
  try {
    // Company check: any company's lines could be read by id (7 Dec 26).
    if (!(await ownQuotation(req))) return res.status(404).json({ error: 'Quotation not found' });
    const items = await quotationsRepository.getItems(req.params.id);
    res.json(items);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/quotations/:id/items', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    // The caller's own quotation (lines could be added to any company's).
    const companyId = companyOf(req);
    const { rows: [q] } = await pool.query(
      `SELECT id, customer_id FROM quotations WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, companyId]);
    if (!q) return res.status(404).json({ error: 'Quotation not found' });
    // Price list (7 Dec 26): a line for an inventory item records the list price
    // and minimum it was priced against, and starts at the list price when no
    // rate was typed. Below the minimum is allowed — it sends the quotation for
    // approval (quotationReviewGate) rather than being refused here.
    const itemId = parseInt(req.body.item_id ?? req.body.product_id, 10) || null;
    let priced = null;
    if (itemId || req.body.item_code) {
      priced = await priceForItem(pool, companyId, q.customer_id, { item_id: itemId, item_code: req.body.item_code, qty: req.body.quantity });
    }
    const body = { ...req.body, quotation_id: q.id, item_id: itemId };
    if (priced) {
      body.list_price = priced.list_price; body.min_price = priced.min_price; body.price_list_id = priced.price_list_id;
      if (body.rate === undefined || body.rate === null || body.rate === '' || Number(body.rate) === 0) body.rate = priced.list_price ?? 0;
    }
    body.quantity = parseFloat(body.quantity || 1); body.rate = parseFloat(body.rate || 0);
    body.tax_percentage = parseFloat(body.tax_percentage ?? 18);
    const item = await quotationsRepository.addItem(body);
    res.status(201).json(item);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /quotations/:id/items — replace every line of a DRAFT quotation in one
// transaction (7 Dec 26). A draft could be created but never corrected: the
// only edit was its status. Anything past draft is changed by Revise (a new
// version), so the sent/accepted history stays as the customer saw it.
// Lines are priced by the same rule as POST /items (priceForItem).
router.put('/quotations/:id/items', requirePermission('sales', 'edit'), async (req, res) => {
  const companyId = companyOf(req);
  const lines = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!lines) return res.status(400).json({ error: 'items must be a list' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [q] } = await client.query(
      `SELECT id, customer_id, status FROM quotations
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [req.params.id, companyId]);
    if (!q) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Quotation not found' }); }
    if (String(q.status || '').toLowerCase() !== 'draft') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `This quotation is ${q.status}. Use Revise to change it — that keeps the version the customer saw.` });
    }
    await client.query('DELETE FROM quotation_items WHERE quotation_id = $1', [q.id]);
    for (const raw of lines) {
      if (!raw?.item_id && !raw?.product_id && !String(raw?.item_description || '').trim()) continue;
      const itemId = parseInt(raw.item_id ?? raw.product_id, 10) || null;
      const priced = (itemId || raw.item_code)
        ? await priceForItem(client, companyId, q.customer_id, { item_id: itemId, item_code: raw.item_code, qty: raw.quantity })
        : null;
      const quantity = parseFloat(raw.quantity || 1);
      let rate = raw.rate === undefined || raw.rate === null || raw.rate === '' ? null : parseFloat(raw.rate);
      if ((rate == null || rate === 0) && priced) rate = Number(priced.list_price ?? 0);
      rate = rate || 0;
      const taxPct = parseFloat(raw.tax_percentage ?? 18);
      const taxAmt = (quantity * rate * taxPct) / 100;
      await client.query(
        `INSERT INTO quotation_items
           (quotation_id, item_description, quantity, rate, tax_percentage, tax_amount, total,
            item_id, item_code, list_price, min_price, price_list_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [q.id, raw.item_description || '', quantity, rate, taxPct, taxAmt, quantity * rate + taxAmt,
         itemId, raw.item_code || null, priced?.list_price ?? null, priced?.min_price ?? null, priced?.price_list_id ?? null]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    return res.status(500).json({ error: error.message });
  }
  client.release();
  try {
    await quotationsRepository.updateTotals(req.params.id);
    const items = await quotationsRepository.getItems(req.params.id);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id,
               recordType: 'quotation', action: 'update', newData: { items: items.length }, req });
    res.json(items);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Status transitions
router.patch('/quotations/:id/send', requirePermission('sales', 'edit'), captureBefore('quotations'), async (req, res) => {
  try {
    // Not sent until approved when it needs it (quotationReviewGate, 7 Dec 26);
    // also the caller's own quotation — this updated any id.
    const own = await quotationsRepository.findById(req.params.id, companyOf(req));
    if (!own) return res.status(404).json({ error: 'Quotation not found' });
    const review = await quotationReviewGate(own, companyOf(req), req);
    if (review) return res.status(review.status).json(review.body);
    const quotation = await quotationsRepository.update(req.params.id, { status: 'sent' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'quotation', action: 'update', newData: { status: 'sent' }, req });

    // Auto-upload quotation record to Drive under customer folder
    if (drive.isDriveConfigured() && quotation?.customer_name) {
      const qNo = quotation.quotation_number || `QT-${quotation.id}`;
      drive.uploadJsonRecord({
        data:         quotation,
        fileName:     `${qNo}-Quotation.json`,
        customerName: quotation.customer_name,
        docType:      drive.DOC_TYPES.QUOTATION,
        companyId:    companyOf(req),
      }).then(driveRes =>
        pool.query(
          `UPDATE quotations SET drive_file_id=$1, drive_link=$2, drive_folder_id=$3, updated_at=NOW() WHERE id=$4`,
          [driveRes.drive_file_id, driveRes.drive_link, driveRes.drive_folder_id, quotation.id]
        )
      ).catch(e => console.error('[quotation/send/drive]', e.message));
    }

    res.json(quotation);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Discount-approval gate at Quotation -> Sales Order conversion.
// discount_rules already has a real requires_approval/approval_threshold_pct
// policy engine and discount_approvals already has a full request/pending/
// approved/rejected workflow with its own UI (PricingEngine.jsx's Approvals
// tab, PUT /pricing/discount-approvals/:id) -- neither was ever triggered by
// an actual quotation, and quotations had no discount column to check against
// at all until this change. Mirrors the credit-check gate's auto-detecting
// style (no separate manual "request approval" click) rather than requiring
// the salesperson to remember a step; the pre-existing manual endpoint
// (POST /discount-rules/request-approval) had no frontend caller anywhere.
// Uses `pool`, not the caller's transactional `client` -- the pending request
// this creates must survive even when the conversion itself gets rolled back.
/** A quotation line's rate after the quotation's overall discount, to 2 dp. */
function discountedRate(line, quotation) {
  const rate = Number(line.rate || line.unit_price || 0);
  const pct = Math.min(Math.max(Number(quotation?.discount_pct || 0), 0), 100);
  return Math.round(rate * (1 - pct / 100) * 100) / 100;
}

async function checkDiscountApprovalGate(quotation, companyId, req) {
  const discountPct = parseFloat(quotation.discount_pct || 0);
  if (discountPct <= 0) return null;

  const ruleRes = await pool.query(
    `SELECT id, approval_threshold_pct FROM discount_rules
     WHERE company_id = $1 AND is_active = true AND requires_approval = true
     ORDER BY approval_threshold_pct ASC LIMIT 1`,
    [companyId]
  );
  if (!ruleRes.rows.length) return null; // no approval policy configured for this company
  const rule = ruleRes.rows[0];
  if (discountPct < parseFloat(rule.approval_threshold_pct)) return null;

  const existing = (await pool.query(
    `SELECT * FROM discount_approvals WHERE quotation_id = $1 AND kind = 'discount' ORDER BY requested_at DESC LIMIT 1`,
    [quotation.id]
  )).rows[0];

  if (existing?.status === 'approved') return null;
  if (existing?.status === 'pending') {
    return { status: 409, body: { error: `Discount approval already pending for this quotation (${discountPct}% requested) — awaiting sales-manager sign-off.` } };
  }
  if (existing?.status === 'rejected') {
    return { status: 409, body: { error: `This quotation's discount request was rejected: ${existing.reason || 'no reason given'}. Adjust the discount or resubmit.` } };
  }

  const requestedBy = req.user?.name || req.user?.email || 'system';
  const requesterUserId = req.user?.userId ?? req.user?.id ?? null;
  const { rows: [created] } = await pool.query(
    `INSERT INTO discount_approvals
       (company_id, discount_rule_id, quotation_id, requested_discount_pct, requested_by, requested_by_employee_id, status, order_value, requested_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8) RETURNING id`,
    [companyId, rule.id, quotation.id, discountPct, requestedBy, req.user?.employee_id ?? null, quotation.total_amount || 0, requesterUserId]
  );
  notifyApprovers({ companyId, approvalId: created.id, quotationId: quotation.id, kind: 'discount',
    note: `${discountPct}% discount requested`, requesterEmployeeId: req.user?.employee_id ?? null, requesterUserId });
  return {
    status: 409,
    body: { error: `This quotation's ${discountPct}% discount exceeds the ${rule.approval_threshold_pct}% approval threshold — a request has been submitted for sales-manager sign-off (Pricing → Approvals).` },
  };
}

// Quotation review (7 Dec 26, owner). Two more reasons a quotation needs a
// manager's sign-off before it is sent or becomes an order, through the same
// queue as discounts (Pricing Engine → Approvals; discount_approvals.kind):
//   'value'     — total above Sales Settings → "require approval above" (₹)
//   'min_price' — a line priced below its price list's minimum
// An approval covers the total it was given for (review_value): change the
// quotation and it needs approving again. Auto-requested, like the discount
// gate, so nobody has to remember a step. Uses `pool` so the request survives a
// rolled-back conversion.
async function quotationReviewGate(quotation, companyId, req) {
  const total = Math.round(Number(quotation.total_amount || 0) * 100) / 100;
  const { rows: [st] } = await pool.query(
    `SELECT require_approval_above FROM sales_settings WHERE company_id = $1`, [companyId]);
  const limit = st?.require_approval_above != null ? Number(st.require_approval_above) : null;
  const { rows: below } = await pool.query(
    `SELECT COALESCE(item_description, description) AS name, rate, min_price FROM quotation_items
      WHERE quotation_id = $1 AND min_price IS NOT NULL AND COALESCE(rate, unit_price, 0) < min_price`, [quotation.id]);

  const needs = [];
  if (limit != null && limit > 0 && total > limit) {
    needs.push({ kind: 'value', note: `Total ₹${total.toLocaleString('en-IN')} is above the ₹${limit.toLocaleString('en-IN')} approval limit` });
  }
  if (below.length) {
    needs.push({ kind: 'min_price', note: below.map(b => `${b.name || 'Line'} at ₹${Number(b.rate).toLocaleString('en-IN')} (minimum ₹${Number(b.min_price).toLocaleString('en-IN')})`).join('; ') });
  }
  if (!needs.length) return null;

  const waiting = [];
  for (const n of needs) {
    const { rows: [ex] } = await pool.query(
      `SELECT * FROM discount_approvals WHERE quotation_id = $1 AND kind = $2 ORDER BY requested_at DESC LIMIT 1`,
      [quotation.id, n.kind]);
    const current = ex && Number(ex.review_value) === total;
    if (current && ex.status === 'approved') continue;
    if (current && ex.status === 'rejected') {
      return { status: 409, body: { code: 'QUOTE_REVIEW_REJECTED', error: `Approval was refused: ${ex.reason || n.note}. Change the quotation to ask again.` } };
    }
    if (!(current && ex.status === 'pending')) {
      const requesterUserId = req.user?.userId ?? req.user?.id ?? null;
      const { rows: [created] } = await pool.query(
        `INSERT INTO discount_approvals
           (company_id, quotation_id, kind, review_value, request_note, requested_by, requested_by_employee_id, status, order_value, requested_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$4,$8) RETURNING id`,
        [companyId, quotation.id, n.kind, total, n.note, req.user?.name || req.user?.email || 'system', req.user?.employee_id ?? null, requesterUserId]);
      notifyApprovers({ companyId, approvalId: created.id, quotationId: quotation.id, kind: n.kind, note: n.note,
        requesterEmployeeId: req.user?.employee_id ?? null, requesterUserId });
    }
    waiting.push(n.note);
  }
  if (!waiting.length) return null;
  return { status: 409, body: { code: 'QUOTE_REVIEW_PENDING',
    error: `Needs a sales manager's approval first (Pricing Engine → Approvals): ${waiting.join('. ')}.` } };
}

router.patch('/quotations/:id/convert-to-order', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    // Company-scoped: an unscoped read let another company's quotation become
    // an order here, which then started project set-up on it.
    const quotation = await quotationsRepository.findById(req.params.id, companyId);
    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    const userId    = req.user?.userId ?? req.user?.id;

    // This path had neither the credit-check gate that /accept-and-convert and
    // /orders/from-quotation already have, nor the discount-approval gate —
    // it's a live, reachable conversion path (Quotations.jsx's "Convert to
    // Sales Order" button for accepted quotations), not dead code.
    // The one credit rule (finance/services/partyCredit.service, 2 Dec 26): the
    // party's limit and hold — the figures on Customers & Suppliers. This read
    // the retired credit_limits table, so a limit set anywhere else never applied.
    if (quotation.customer_id) {
      const credit = await evaluateCredit({ partyId: quotation.customer_id, companyId, amount: quotation.total_amount, kind: 'order' });
      if (credit.status === 'blocked') return res.status(409).json({ error: credit.message, code: credit.code });
    }
    const gateResult = await checkDiscountApprovalGate(quotation, companyId, req);
    if (gateResult) return res.status(gateResult.status).json(gateResult.body);
    const reviewResult = await quotationReviewGate(quotation, companyId, req);
    if (reviewResult) return res.status(reviewResult.status).json(reviewResult.body);

    const items     = await quotationsRepository.getItems(req.params.id);
    const orderNumber = await salesOrdersRepository.getNextOrderNumber(undefined, companyOf(req));
    const order = await salesOrdersRepository.create({
      order_number:  orderNumber,
      company_id:    companyId,
      customer_id:   quotation.customer_id,
      customer_name: quotation.customer_name,
      quotation_id:  quotation.id,
      order_date:    new Date().toISOString().split('T')[0],
      subtotal:      quotation.subtotal,
      tax_amount:    quotation.tax_amount,
      total_amount:  quotation.total_amount,
      notes:         quotation.notes,
      order_status:  'confirmed',
      created_by:    userId,
    });
    for (const it of items) {
      await salesOrdersRepository.addItem({
        order_id:         order.id,
        item_id:          it.item_id ?? null,
        item_code:        it.item_code ?? null,
        unit:             it.unit ?? null,
        item_description: it.item_description || it.description,
        quantity:         it.quantity,
        // The quotation's discount on each line (9 Dec 26): addItem() re-totals the
        // order from its lines, so undiscounted lines made it dearer than the quote.
        rate:             discountedRate(it, quotation),
        tax_percentage:   it.tax_percentage || 0,
        tax_amount:       it.tax_amount || 0,
        total:            it.total || it.amount || 0,
      });
    }
    await quotationsRepository.update(req.params.id, { status: 'converted' });
    logAudit({ userId, module: 'sales', recordId: req.params.id, recordType: 'quotation', action: 'update', newData: { status: 'converted' }, req });
    // The order lands 'confirmed' here directly (never via PATCH /orders/:id/confirm),
    // so the SO->Production auto-bootstrap — and the commission calc that
    // /confirm also triggers — never ran for this conversion path at all, not
    // just silently failed. Same warning-surfacing pattern as /confirm.
    const bootstrap = await autoBootstrapLifecycleOnOrderAccept(order.id, req.user);
    const productionOrderWarning = bootstrapWarning(bootstrap, 'Order created');
    if (productionOrderWarning) console.warn(`[quotations/:id/convert-to-order] project/production set-up failed for SO ${order.id}`);
    notifyWorkflowEvent('order_confirmed', { module: 'Sales Order', recordId: order.id, submitterUserId: order.created_by ?? null });
    res.status(201).json({
      quotation_id: quotation.id, order_id: order.id, order_number: order.order_number || orderNumber,
      ...(productionOrderWarning ? { warning: productionOrderWarning } : {}),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Atomic accept + convert — avoids the two-step race condition in the frontend
router.patch('/quotations/:id/accept-and-convert', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);

    // Pre-checks run on an unlocked read, BEFORE the FOR UPDATE transaction
    // below opens. The discount-approval gate's pending-request INSERT has an
    // FK to quotations(id); running it on a separate pool connection while
    // this handler's own client holds FOR UPDATE on that same row deadlocks
    // at the application level (Postgres's FK check needs a FOR KEY SHARE
    // lock the FOR UPDATE holder won't release until this same request's own
    // code — blocked awaiting the gate — moves on). Not a DB-detectable
    // deadlock cycle, just a hang until query_timeout. Gates must run first.
    const preCheck = await quotationsRepository.findById(req.params.id, companyId);
    if (!preCheck) return res.status(404).json({ error: 'Quotation not found' });
    if (preCheck.status === 'converted') return res.status(409).json({ error: 'Quotation is already converted to a Sales Order' });

    // Credit-check gate: the built /credit-check logic existed but nothing
    // called it before a quotation converted to a confirmed Sales Order — any
    // quotation converted regardless of customer credit standing. Only
    // 'blocked' stops the conversion, matching /credit-check ('warning' still
    // approves, just flags high utilization).
    // The one credit rule (finance/services/partyCredit.service, 2 Dec 26): the
    // party's limit and hold — the figures on Customers & Suppliers. This read
    // the retired credit_limits table, so a limit set anywhere else never applied.
    if (preCheck.customer_id) {
      const credit = await evaluateCredit({ partyId: preCheck.customer_id, companyId, amount: preCheck.total_amount, kind: 'order' });
      if (credit.status === 'blocked') return res.status(409).json({ error: credit.message, code: credit.code });
    }

    const gateResult = await checkDiscountApprovalGate(preCheck, companyId, req);
    if (gateResult) return res.status(gateResult.status).json(gateResult.body);
    const reviewResult = await quotationReviewGate(preCheck, companyId, req);
    if (reviewResult) return res.status(reviewResult.status).json(reviewResult.body);

    // All pre-checks passed — now do the actual atomic accept+convert.
    // `created` holds the outcome once the transaction commits; the actual
    // response (and the post-commit bootstrap call below) happens after this
    // try/finally exits, once the connection is safely released either way —
    // restructured from a single try/catch/finally so client.release() still
    // covers every early-return path (not-found/already-converted) exactly as
    // before, while still letting the success path run the bootstrap call
    // only after release.
    const client = await pool.connect();
    let created = null;
    let earlyResponse = null;
    try {
      await client.query('BEGIN');
      const userId = req.user?.userId ?? req.user?.id;

      const qRes = await client.query(
        `SELECT * FROM quotations WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [req.params.id, companyId]
      );
      if (!qRes.rows.length) {
        await client.query('ROLLBACK');
        earlyResponse = { status: 404, body: { error: 'Quotation not found' } };
      } else {
        const quotation = qRes.rows[0];
        // Re-check post-lock — a concurrent request could have converted it
        // between the pre-check above and acquiring this lock.
        if (quotation.status === 'converted') {
          await client.query('ROLLBACK');
          earlyResponse = { status: 409, body: { error: 'Quotation is already converted to a Sales Order' } };
        } else {
          const items = await quotationsRepository.getItems(req.params.id);
          const orderNumber = await salesOrdersRepository.getNextOrderNumber(undefined, companyOf(req));
          // create()/addItem() must run on this same `client` -- sales_orders.quotation_id
          // and sales_order_items.order_id both FK rows this transaction still holds
          // FOR UPDATE / hasn't committed yet. Running them on the default pool (a
          // different connection) previously deadlocked every single accept-and-convert
          // call: Postgres's FK check blocks on this transaction's lock, and this
          // transaction's own code was blocked awaiting that exact call to return.
          const order = await salesOrdersRepository.create({
            order_number:  orderNumber,
            company_id:    companyId,
            customer_id:   quotation.customer_id,
            customer_name: quotation.customer_name,
            quotation_id:  quotation.id,
            order_date:    new Date().toISOString().split('T')[0],
            subtotal:      quotation.subtotal,
            tax_amount:    quotation.tax_amount,
            total_amount:  quotation.total_amount,
            notes:         quotation.notes,
            order_status:  'confirmed',
            created_by:    userId,
          }, client);
          for (const it of items) {
            await salesOrdersRepository.addItem({
              order_id:         order.id,
              item_id:          it.item_id ?? null,
              item_code:        it.item_code ?? null,
              unit:             it.unit ?? null,
              item_description: it.item_description || it.description,
              quantity:         it.quantity,
              // The quotation's discount on each line (9 Dec 26): addItem() re-totals the
              // order from its lines, so undiscounted lines made it dearer than the quote.
              rate:             discountedRate(it, quotation),
              tax_percentage:   it.tax_percentage || 0,
              tax_amount:       it.tax_amount || 0,
              total:            it.total || it.amount || 0,
            }, client);
          }
          await client.query(
            `UPDATE quotations SET status = 'converted', updated_at = NOW() WHERE id = $1`,
            [req.params.id]
          );
          // Sync the source opportunity to Won. Previously nothing did this — an
          // opportunity could sit "Negotiation" forever even after its quotation
          // became a real Sales Order, inflating open-pipeline/forecast reports
          // indefinitely. Matches the casing/side-effects PATCH /opportunities/:id/stage
          // applies when the Kanban board itself moves a card to Won.
          if (quotation.opportunity_id) {
            await client.query(
              `UPDATE opportunities
               SET stage = 'won', closed_date = NOW(), probability_percentage = 100, updated_at = NOW()
               WHERE id = $1 AND LOWER(stage) NOT IN ('won','lost')
                 AND company_id IS NOT DISTINCT FROM $2`,
              [quotation.opportunity_id, quotation.company_id ?? null]
            ).catch(() => {});
          }
          await client.query('COMMIT');
          logAudit({ userId, module: 'sales', recordId: req.params.id, recordType: 'quotation', action: 'update', newData: { status: 'converted' }, req });
          created = { quotation, order, orderNumber };
        }
      }
    } catch (error) {
      await client.query('ROLLBACK');
      earlyResponse = { status: 500, body: { error: error.message } };
    } finally {
      client.release();
    }

    if (earlyResponse) return res.status(earlyResponse.status).json(earlyResponse.body);

    // Must run after the transaction above is committed and the client
    // released — autoBootstrapLifecycleOnOrderAccept opens its own separate
    // pool connection, and calling it while this handler's client still held
    // FOR UPDATE on the quotation row is exactly the self-deadlock class this
    // route's own comments above already document and fix for the order/item
    // inserts; the same reasoning applies to any call made before release.
    const { quotation, order, orderNumber } = created;
    const bootstrap = await autoBootstrapLifecycleOnOrderAccept(order.id, req.user);
    const productionOrderWarning = bootstrapWarning(bootstrap, 'Order created');
    if (productionOrderWarning) console.warn(`[quotations/:id/accept-and-convert] project/production set-up failed for SO ${order.id}`);
    notifyWorkflowEvent('order_confirmed', { module: 'Sales Order', recordId: order.id, submitterUserId: order.created_by ?? null });
    res.status(201).json({
      quotation_id: quotation.id, order_id: order.id, order_number: order.order_number || orderNumber,
      ...(productionOrderWarning ? { warning: productionOrderWarning } : {}),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Revision routes
router.get('/quotations/:id/revisions', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const revisions = await quotationsRepository.getRevisions(req.params.id);
    res.json(revisions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/quotations/:id/revise', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const newRevision = await quotationsRepository.createRevision(req.params.id, req.user?.userId ?? req.user?.id);
    res.status(201).json(newRevision);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Orders
router.get('/orders', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const orders = await salesOrdersRepository.findAll({
      ...req.query,
      company_id: companyOf(req),
    });
    res.json({ data: orders });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/orders/next-number', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const number = await salesOrdersRepository.peekNextOrderNumber(companyOf(req));
    res.json({ number, preview: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/orders/stats', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         COUNT(*)::int                                                           AS total,
         COALESCE(SUM(total_amount), 0)::numeric                                AS total_value,
         COUNT(*) FILTER (WHERE order_status = 'draft')::int                   AS draft,
         COUNT(*) FILTER (WHERE order_status = 'confirmed')::int               AS confirmed,
         COUNT(*) FILTER (WHERE order_status = 'pending')::int                 AS pending,
         COUNT(*) FILTER (WHERE order_status = 'picking')::int                 AS picking,
         COUNT(*) FILTER (WHERE order_status = 'packed')::int                  AS packed,
         COUNT(*) FILTER (WHERE order_status = 'completed')::int               AS completed,
         COUNT(*) FILTER (WHERE order_status = 'rejected')::int                AS rejected,
         COUNT(*) FILTER (WHERE order_status = 'dispatched')::int              AS dispatched,
         COUNT(*) FILTER (WHERE order_status = 'delivered')::int               AS delivered,
         COUNT(*) FILTER (WHERE order_status = 'invoiced')::int                AS invoiced,
         COUNT(*) FILTER (WHERE order_status = 'cancelled')::int               AS cancelled
       FROM sales_orders
       WHERE deleted_at IS NULL
         AND ($1::int IS NULL OR company_id = $1)`,
      [cid ?? null]
    );
    const r = rows[0];
    res.json({
      data: {
        total:       parseInt(r.total)       || 0,
        total_value: parseFloat(r.total_value) || 0,
        by_status: {
          draft:      parseInt(r.draft)      || 0,
          confirmed:  parseInt(r.confirmed)  || 0,
          pending:    parseInt(r.pending)    || 0,
          picking:    parseInt(r.picking)    || 0,
          packed:     parseInt(r.packed)     || 0,
          // The 24 reconciled legacy orders: the tiles added up to 10 of 34 without it.
          completed:  parseInt(r.completed)  || 0,
          rejected:   parseInt(r.rejected)   || 0,
          dispatched: parseInt(r.dispatched) || 0,
          delivered:  parseInt(r.delivered)  || 0,
          invoiced:   parseInt(r.invoiced)   || 0,
          cancelled:  parseInt(r.cancelled)  || 0,
        },
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/orders/customer-summary', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         p.id,
         p.name   AS customer_name,
         p.city,
         COUNT(so.id)::int                                                             AS total_orders,
         COALESCE(SUM(so.total_amount), 0)::numeric                                   AS total_value,
         COALESCE(SUM(so.tax_amount),   0)::numeric                                   AS total_gst,
         COUNT(so.id) FILTER (WHERE so.order_status NOT IN ('cancelled','draft'))::int AS active_orders,
         MAX(so.order_date)::text                                                      AS last_order_date
       FROM sales_orders so
       JOIN parties p ON p.id = so.customer_id
       WHERE so.deleted_at IS NULL
         AND ($1::int IS NULL OR so.company_id = $1)
       GROUP BY p.id, p.name, p.city
       ORDER BY total_value DESC
       LIMIT 100`,
      [cid ?? null]
    );
    res.json({ data: rows });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* GET /orders/fulfilment-reconciliation — READ ONLY (Phase 3H).
   Orders past dispatch whose stock lines (item_id) were NOT shipped through a
   dispatched pick list — the only path that now ships stock (Phase 3G) — with
   the evidence for each and a recommended action. Writes nothing; creates no
   stock movement, invoice or return. Each order is classified by what the
   records show, per stock line:
     fulfilled_by_legacy_ledger  a stock issue referencing the order
                                 (stock_ledger reference_type 'sales_order')
                                 equal to the ordered quantity
     partially_recorded          such an issue exists but differs from the
                                 ordered quantity
     shipped_without_stock_issue a shipment / package exists, no stock issue
     no_fulfilment_record        neither
   The current safeguards stay in force: none of these orders can be invoiced
   as goods or returned until it is reconciled through an approved workflow. */
router.get('/orders/fulfilment-reconciliation', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT so.id, so.company_id, so.order_number, so.order_status, so.order_date, so.dispatched_at, so.delivered_at,
             so.created_at,
             (SELECT json_agg(json_build_object(
                       'sales_order_item_id', s.id, 'item_id', s.item_id, 'ordered', s.quantity::float,
                       'issued_via_order', COALESCE((SELECT SUM(sl.quantity_out - sl.quantity_in) FROM stock_ledger sl
                                                      WHERE sl.reference_type = 'sales_order' AND sl.reference_id = so.id
                                                        AND sl.item_id = s.item_id AND sl.company_id = so.company_id), 0)::float,
                       'packed', COALESCE((SELECT SUM(pl.quantity) FROM package_lines pl JOIN packages pk ON pk.id = pl.package_id
                                            WHERE pk.sales_order_id = so.id AND pl.item_id = s.item_id AND NOT pl.unpacked), 0)::float,
                       'legacy_link', (SELECT json_build_object('stock_ledger_id', k.stock_ledger_id, 'quantity', k.quantity::float,
                                                                'approved_by', k.approved_by, 'linked_at', k.created_at)
                                         FROM legacy_fulfilment_links k WHERE k.sales_order_item_id = s.id))
                       ORDER BY s.id)
                FROM sales_order_items s WHERE s.order_id = so.id AND s.item_id IS NOT NULL) AS stock_lines,
             (SELECT json_agg(json_build_object('id', sh.id, 'dispatch_ref', sh.dispatch_ref, 'status', sh.status,
                                                'pick_list_id', sh.pick_list_id, 'dispatch_date', sh.dispatch_date))
                FROM shipments sh WHERE sh.sales_order_id = so.id) AS shipments,
             (SELECT COUNT(*) FROM invoices i WHERE i.sales_order_id = so.id AND LOWER(COALESCE(i.status, '')) <> 'cancelled')::int AS invoices,
             (SELECT COUNT(*) FROM sales_returns r WHERE r.sales_order_id = so.id)::int AS returns,
             (SELECT MIN(sl.created_at) FROM stock_ledger sl WHERE sl.reference_type = 'sales_order' AND sl.reference_id = so.id) AS ledger_recorded_at,
             (SELECT string_agg(DISTINCT sl.remarks, '; ') FROM stock_ledger sl WHERE sl.reference_type = 'sales_order' AND sl.reference_id = so.id) AS ledger_remarks
        FROM sales_orders so
       WHERE ($1::int IS NULL OR so.company_id = $1)
         AND so.deleted_at IS NULL
         AND LOWER(COALESCE(so.order_status, '')) IN ('dispatched', 'delivered', 'completed', 'invoiced')
         AND EXISTS (SELECT 1 FROM sales_order_items s WHERE s.order_id = so.id AND s.item_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM pick_lists p WHERE p.sales_order_id = so.id AND LOWER(p.status) = 'dispatched')
       ORDER BY so.company_id, so.id`, [companyOf(req)]);

    const ACTIONS = {
      reconciled_legacy_fulfilment: 'None — reconciled: every stock line is linked to the stock issue that fulfilled it (legacy_fulfilment_links). Invoicing and returns stay blocked.',
      fulfilled_by_legacy_ledger: 'Stock left through the pre-pick-list sales-order dispatch, quantities matching. Approve as legacy fulfilment (record the link between these ledger issues and the order) before any invoicing or return; no stock movement is needed.',
      partially_recorded: 'A stock issue exists but does not match the order. Reconcile the difference against physical records before invoicing, returning or adjusting stock.',
      shipped_without_stock_issue: 'Shipment/package recorded but stock never left the ledger. Verify physically: if shipped, an approved stock-issue adjustment is needed; if not, reverse the shipment record. Do not invoice or return until then.',
      no_fulfilment_record: 'No shipment and no stock issue: the order status says shipped but nothing records it. Verify with the customer and warehouse; correct the order status through an approved workflow.',
    };
    const orders = rows.map(o => {
      const lines = o.stock_lines || [];
      const issued = lines.some(l => l.issued_via_order > 0);
      const exact = lines.length > 0 && lines.every(l => Math.abs(l.issued_via_order - l.ordered) < 1e-6);
      const shipped = (o.shipments || []).length > 0 || lines.some(l => l.packed > 0);
      const linked = lines.length > 0 && lines.every(l => l.legacy_link);
      const classification = linked ? 'reconciled_legacy_fulfilment'
        : issued ? (exact ? 'fulfilled_by_legacy_ledger' : 'partially_recorded')
        : shipped ? 'shipped_without_stock_issue' : 'no_fulfilment_record';
      return { ...o, classification, recommended_action: ACTIONS[classification] };
    });
    const summary = {};
    for (const o of orders) summary[o.classification] = (summary[o.classification] || 0) + 1;
    res.json({ orders, summary, total: orders.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/orders/:id', requirePermission('sales', 'view'), async (req, res) => {
  try {
    // Company-scoped (9 Dec 26): this read any company's order by id.
    if (!await ownOrder(pool, req.params.id, companyOf(req))) return res.status(404).json({ error: 'Order not found' });
    const order = await salesOrdersRepository.findById(req.params.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/orders', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const userId    = req.user?.userId ?? req.user?.id;
    const companyId = companyOf(req);
    // An order needs a customer, and its customer and quotation must be this
    // company's. It accepted neither check (3 Dec 26): an empty order saved, and
    // a foreign quotation id was marked 'accepted' below.
    if (!req.body.customer_id && !String(req.body.customer_name || '').trim()) {
      return res.status(400).json({ error: 'Pick the customer for this order' });
    }
    if (req.body.customer_id) {
      const ok = await pool.query(`SELECT 1 FROM parties WHERE id = $1 AND ($2::int IS NULL OR company_id = $2 OR company_id IS NULL)`, [req.body.customer_id, companyId]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Customer not found' });
    }
    if (req.body.quotation_id) {
      const ok = await pool.query(`SELECT 1 FROM quotations WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [req.body.quotation_id, companyId]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Quotation not found' });
    }
    // Same credit rule as converting a quotation — a new order used to skip it.
    if (req.body.customer_id) {
      const credit = await evaluateCredit({ partyId: req.body.customer_id, companyId, amount: req.body.total_amount, kind: 'order' });
      if (credit.status === 'blocked') return res.status(409).json({ error: credit.message, code: credit.code });
    }
    // Always taken here, never from the form (its number is a preview).
    const orderNumber = await salesOrdersRepository.getNextOrderNumber(undefined, companyOf(req));
    const order = await salesOrdersRepository.create({
      ...req.body,
      order_number: orderNumber,
      company_id:   companyId,
      created_by:   userId,
    });
    logAudit({ userId, module: 'sales', recordId: order.id, recordType: 'sales_order', action: 'create', newData: order, req });

    if (req.body.quotation_id) {
      await quotationsRepository.update(req.body.quotation_id, { status: 'accepted' });
    }

    // Promise the order: ATP check, allocate what exists, backorder the rest and
    // consume the forecast it was planned against. Advisory — a promising
    // failure must never lose an order that has already been written, so the
    // result is attached and any error is surfaced rather than thrown.
    try {
      order.promise = await orderPromising.promiseOrder({
        orderId: order.id, companyId,
        actor: { id: userId, name: req.user?.name || req.user?.username },
      });
    } catch (e) {
      console.error('[orders/promise]', e);
      order.warning = 'Order created, but availability could not be checked — review allocation manually.';
    }

    res.status(201).json({ data: order });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Order ownership and workflow-owned statuses ──────────────────────────────
// These routes matched orders by id alone, so any user holding the sales
// permission could edit, delete or read the lines of another company's order.
// Every one now resolves the order inside the caller's company first.

/** The caller's own (non-deleted) order, or null. Pass FOR UPDATE / FOR SHARE as `lock`. */
async function ownOrder(db, id, companyId, lock = '') {
  if (!/^\d+$/.test(String(id ?? ''))) return null;
  const { rows: [so] } = await db.query(
    `SELECT * FROM sales_orders WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) ${lock}`,
    [id, companyId]);
  return so || null;
}

/**
 * Statuses a workflow owns. Each is reached only through its own route, which
 * does the work the status stands for — dispatch creates the shipment behind
 * the quality gate, invoicing raises the invoice and journal, cancellation
 * checks for open pick lists. Writing them by edit skipped all of that.
 */
const WORKFLOW_STATUSES = {
  dispatched: 'PUT /sales/orders/:id/dispatch (or the warehouse dispatch)',
  delivered:  'PUT /sales/orders/:id/deliver',
  invoiced:   'PATCH /sales/orders/:id/invoice',
  cancelled:  'PATCH /sales/orders/:id/cancel',
};
function workflowStatusRefusal(status) {
  const s = String(status ?? '').trim().toLowerCase();
  if (!WORKFLOW_STATUSES[s]) return null;
  return { error: `An order cannot be set to '${s}' by editing it; use ${WORKFLOW_STATUSES[s]}.`,
           code: 'WORKFLOW_STATUS' };
}

router.put('/orders/:id', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const own = await ownOrder(pool, req.params.id, companyId);
    if (!own) return res.status(404).json({ error: 'Order not found' });
    const refusal = req.body?.order_status !== undefined ? workflowStatusRefusal(req.body.order_status) : null;
    if (refusal) return res.status(409).json(refusal);
    // What may change depends on where the order is (9 Dec 26). Totals always
    // come from the lines; customer, dates and status are a draft's; once
    // confirmed only the delivery date, notes and campaign; a closed order
    // (cancelled / invoiced / completed) only its notes.
    const st = String(own.order_status || '').toLowerCase();
    const allowed = st === 'draft'
      ? ['customer_id', 'customer_name', 'order_date', 'delivery_date', 'notes', 'campaign_id', 'supply_type']
      : ['cancelled', 'invoiced', 'completed', 'rejected'].includes(st)
        ? ['notes']
        : ['delivery_date', 'notes', 'campaign_id', 'carrier', 'tracking_number'];
    const blocked = Object.keys(req.body || {}).filter(k => !allowed.includes(k) && k !== 'order_status' && req.body[k] !== undefined);
    if (blocked.length) {
      return res.status(409).json({ error: `A ${st} order cannot change: ${blocked.join(', ')}.`, code: 'FIELD_LOCKED' });
    }
    if (req.body?.order_status !== undefined && String(req.body.order_status).toLowerCase() !== st) {
      return res.status(409).json({ error: 'Use Confirm, Dispatch, Deliver, Invoice or Cancel to move an order.', code: 'WORKFLOW_STATUS' });
    }
    if (req.body?.customer_id) {
      const ok = await pool.query(`SELECT name FROM parties WHERE id = $1 AND ($2::int IS NULL OR company_id = $2 OR company_id IS NULL)`, [req.body.customer_id, companyId]);
      if (!ok.rowCount) return res.status(400).json({ error: 'Customer not found' });
      req.body.customer_name = ok.rows[0].name;
    }
    const body = { ...req.body };
    delete body.order_status;
    if (body.campaign_id !== undefined) {
      body.campaign_id = body.campaign_id === '' || body.campaign_id === null
        ? null : await resolveCampaignId(pool, companyId, { campaign_id: body.campaign_id });
    }
    const order = await salesOrdersRepository.update(req.params.id, body, companyId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', oldData: own, newData: order, req });
    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Deleting an order that stock, a shipment or an invoice already hangs off would
// orphan them — the goods, the dispatch record and the receivable would point
// at an order that no longer exists. Those orders are cancelled or credited,
// not deleted.
router.delete('/orders/:id', requirePermission('sales', 'delete'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const own = await ownOrder(client, req.params.id, companyOf(req), 'FOR UPDATE');
    if (!own) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }
    const { rows: [deps] } = await client.query(`
      SELECT (SELECT COUNT(*) FROM pick_lists WHERE sales_order_id = $1 AND LOWER(COALESCE(status,'')) <> 'cancelled')::int AS pick_lists,
             (SELECT COUNT(*) FROM shipments  WHERE sales_order_id = $1)::int AS shipments,
             (SELECT COUNT(*) FROM invoices   WHERE sales_order_id = $1)::int AS invoices`, [own.id]);
    if (own.invoice_id != null || deps.pick_lists || deps.shipments || deps.invoices) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'This order has pick lists, shipments or an invoice; it cannot be deleted. Cancel it (or credit the invoice) instead.',
        code: 'ORDER_HAS_DEPENDENTS', ...deps });
    }
    await client.query(`UPDATE sales_orders SET deleted_at = CURRENT_TIMESTAMP WHERE id = $1`, [own.id]);
    // Nothing stays on order for a deleted order (its allocations read as 0).
    await orderPromising.closeOrderBackorders(client, own.id);
    await clawbackOrderCommission(client, own.id, companyOf(req), 'order deleted');
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: own.id, recordType: 'sales_order', action: 'delete', oldData: own, req });
    res.json({ message: 'Order deleted' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

router.get('/orders/:id/items', requirePermission('sales', 'view'), async (req, res) => {
  try {
    if (!await ownOrder(pool, req.params.id, companyOf(req))) return res.status(404).json({ error: 'Order not found' });
    const items = await salesOrdersRepository.getItems(req.params.id);
    res.json(items);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * One order line, checked (9 Dec 26). A line picked from inventory carries its
 * item, so stock promising and dispatch can see it (direct orders were free
 * text only). Its rate may not go below the customer's price-list minimum: a
 * direct order has no approval step, so a lower price needs a quotation, where
 * a manager can approve it.
 */
async function checkedOrderLine(db, companyId, order, raw) {
  const quantity = Number(raw.quantity);
  const rate = Number(raw.rate);
  if (!(quantity > 0)) throw Object.assign(new Error('Quantity must be more than 0.'), { status: 400 });
  if (!(rate >= 0)) throw Object.assign(new Error('Rate cannot be negative.'), { status: 400 });
  const itemId = raw.item_id != null && raw.item_id !== '' ? parseInt(raw.item_id, 10) : null;
  let item = null;
  if (itemId) {
    const { rows: [it] } = await db.query(
      `SELECT id, item_code, item_name, unit_of_measure AS uom FROM inventory_items
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2 OR company_id IS NULL)`, [itemId, companyId]);
    if (!it) throw Object.assign(new Error('Item not found.'), { status: 400 });
    item = it;
    const priced = await priceForItem(db, companyId, order.customer_id, { item_id: itemId, item_code: it.item_code, qty: quantity });
    if (priced?.min_price != null && rate < priced.min_price) {
      throw Object.assign(new Error(
        `${it.item_name}: ₹${rate.toLocaleString('en-IN')} is below the minimum price ₹${priced.min_price.toLocaleString('en-IN')} (${priced.price_list_name}). `
        + 'Raise a quotation to have a lower price approved.'), { status: 409, code: 'BELOW_MIN_PRICE' });
    }
  }
  const description = String(raw.item_description || '').trim() || item?.item_name || '';
  if (!description) throw Object.assign(new Error('Each line needs an item or a description.'), { status: 400 });
  return {
    item_id: item?.id ?? null, item_code: item?.item_code ?? null, unit: item?.uom ?? null,
    item_description: description, quantity, rate,
    tax_percentage: raw.tax_percentage === '' || raw.tax_percentage == null ? 18 : Number(raw.tax_percentage),
  };
}
const orderLineError = (res, e) => res.status(e.status || 500).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });

router.post('/orders/:id/items', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const order = await ownOrder(pool, req.params.id, companyOf(req));
    if (!order) return res.status(404).json({ error: 'Order not found' });
    // Lines change only while the order is a draft — a confirmed order has
    // already been promised stock and started project / production set-up.
    if (String(order.order_status || '').toLowerCase() !== 'draft') {
      return res.status(409).json({ error: 'Lines can be changed only while the order is a draft.' });
    }
    const line = await checkedOrderLine(pool, companyOf(req), order, req.body || {});
    const item = await salesOrdersRepository.addItem({ ...line, order_id: order.id });
    res.status(201).json(item);
  } catch (error) {
    orderLineError(res, error);
  }
});

// Replace every line of a DRAFT order (the edit form saves the whole set).
router.put('/orders/:id/items', requirePermission('sales', 'edit'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await ownOrder(client, req.params.id, companyOf(req), 'FOR UPDATE');
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }
    if (String(order.order_status || '').toLowerCase() !== 'draft') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Lines can be changed only while the order is a draft.' });
    }
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!raw.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'An order needs at least one line.' }); }
    const lines = [];
    for (const r of raw) lines.push(await checkedOrderLine(client, companyOf(req), order, r));
    await client.query('DELETE FROM sales_order_items WHERE order_id = $1', [order.id]);
    for (const l of lines) await salesOrdersRepository.addItem({ ...l, order_id: order.id }, client);
    await salesOrdersRepository.updateTotals(order.id, client);
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: order.id, recordType: 'sales_order', action: 'update', newData: { lines: lines.length }, req });
    res.json(await salesOrdersRepository.getItems(order.id));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    orderLineError(res, error);
  } finally {
    client.release();
  }
});

router.get('/orders/:id/linked-invoice', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT id, invoice_number, total_amount, status, created_at
       FROM invoices WHERE sales_order_id = $1 AND company_id = $2 LIMIT 1`,
      [req.params.id, companyOf(req)]
    );
    res.json(r.rows[0] || null);
  } catch {
    res.json(null);
  }
});

// ── PATCH status transitions ─────────────────────────────────────────────────

router.patch('/orders/:id/confirm', requirePermission('sales', 'edit'), captureBefore('sales_orders'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE sales_orders SET order_status='confirmed', updated_at=NOW()
       WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) RETURNING *`,
      [req.params.id, companyOf(req)]
    );
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', newData: { order_status: 'confirmed' }, req });
    // A failed set-up never blocks the confirmation itself (the order is
    // already committed above); autoBootstrapLifecycleOnOrderAccept rolls its
    // own work back and the failure is surfaced as a response warning.
    const bootstrap = await autoBootstrapLifecycleOnOrderAccept(req.params.id, req.user);
    const productionOrderWarning = bootstrapWarning(bootstrap, 'Order confirmed');
    if (productionOrderWarning) console.warn(`[orders/:id/confirm] project/production set-up failed for SO ${req.params.id}`);
    notifyWorkflowEvent('order_confirmed', { module: 'Sales Order', recordId: req.params.id, submitterUserId: order.created_by ?? null });
    res.json({ data: order, ...(productionOrderWarning ? { warning: productionOrderWarning } : {}) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── PATCH /orders/:id/invoice ── bill what has shipped, once ──────────────────
   One transaction: the order row and the pick lines it bills are locked, the
   invoice, its lines, its journal and its COGS are written through
   invoiceService on THIS connection, and the order is updated — one commit or
   none. (It used to commit the invoice on its own connection and then stamp the
   order on another, so a failure between the two left an invoice with no order.)

   What it bills:
     - goods (an order line with item_id): only what left stock on the order's
       DISPATCHED pick lists and is not yet invoiced (pick_line_invoiced_qty —
       less any quantity a posted credit note released), as lines linked to the
       pick line, priced from the order line it fulfils. COGS at the pick's
       verified FIFO cost; no stock moves (the pick moved it).
     - lines without item_id: once each (invoice_items.sales_order_item_id).
   Goods with nothing shipped from stock are listed in not_invoiced — a
   sales-order-level dispatch moves no stock, so there is nothing to bill them
   against (an open decision, see SALES_WAREHOUSE_PHASE3D_DESIGN.md).

   Refused, nothing written: 404 another company's order; 409 cancelled;
   409 ALREADY_INVOICED (nothing left to bill, or an older whole-order invoice
   whose lines name neither a pick line nor an order line — billing again would
   bill the same goods twice); 409 NOTHING_TO_INVOICE; 422 SO_LINE_UNRESOLVED
   (a pick line whose order line cannot be identified, so it cannot be priced);
   and every invoice-service refusal (cost unverified, credit limit, …). */
// The invoicing of one order — the "Invoice" button and auto-invoice on
// delivery (Sales Settings, 7 Dec 26) run exactly this. Returns { status, body }.
export async function invoiceSalesOrder({ orderId, companyId, userId = null, employeeId = null, req = null }) {
  if (!/^\d+$/.test(String(orderId))) return { status: 400, body: { error: 'Order id must be a number' } };

  const client = await pool.connect();
  const refuse = async (status, body) => { await client.query('ROLLBACK'); return { status, body }; };
  try {
    await client.query('BEGIN');

    // The caller's own order (this read once had no company filter).
    const soRes = await client.query(
      `SELECT * FROM sales_orders WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)
         FOR UPDATE`,
      [orderId, companyId]
    );
    if (!soRes.rows.length) return refuse(404, { error: 'Order not found' });
    const so = soRes.rows[0];
    const soStatus = String(so.order_status || '').toLowerCase();
    if (soStatus === 'cancelled') return refuse(409, { error: 'A cancelled order cannot be invoiced.' });

    const { rows: [legacy] } = await client.query(`
      SELECT COUNT(*)::int AS n FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
       WHERE i.sales_order_id = $1 AND i.company_id = $2 AND LOWER(COALESCE(i.status, '')) <> 'cancelled'
         AND ii.pick_list_line_id IS NULL AND ii.sales_order_item_id IS NULL`, [so.id, so.company_id]);
    // Not the 'invoiced' status: a fully invoiced order may have quantity a
    // posted credit note released, which is billable again.
    if (legacy.n > 0) {
      return refuse(409, { error: 'This order has already been invoiced.', code: 'ALREADY_INVOICED', invoice_id: so.invoice_id });
    }

    const { rows: soItems } = await client.query(
      `SELECT * FROM sales_order_items WHERE order_id = $1 ORDER BY id`, [so.id]);
    const byId = new Map(soItems.map(i => [i.id, i]));

    // Shipped goods not yet invoiced, pick lines locked in id order (the order
    // invoice.service locks them in too).
    const { rows: picks } = await client.query(`
      SELECT l.id, l.item_id, l.item_name, l.picked_qty, l.sales_order_item_id
        FROM pick_list_lines l JOIN pick_lists p ON p.id = l.pick_list_id
       WHERE p.sales_order_id = $1 AND p.company_id = $2 AND LOWER(p.status) = 'dispatched'
         AND COALESCE(l.picked_qty, 0) > 0 AND l.item_id IS NOT NULL
       ORDER BY l.id FOR UPDATE OF l`, [so.id, so.company_id]);

    const round2 = (v) => Math.round(v * 100) / 100;
    const priced = (soItem, qty) => {
      const gross = qty * Number(soItem.unit_price || 0) * (1 - Number(soItem.discount_pct || 0) / 100);
      const amount = round2(gross);
      return { amount, tax: round2(amount * Number(soItem.tax_rate || 0) / 100) };
    };
    const lines = [];
    const shippedBySoItem = new Map();
    const itemRoom = new Map();
    for (const p of picks) {
      let soItem = p.sales_order_item_id != null ? byId.get(p.sales_order_item_id) : null;
      if (!soItem) {
        const matches = soItems.filter(i => i.item_id != null && Number(i.item_id) === Number(p.item_id));
        if (matches.length === 1) soItem = matches[0];
      }
      if (!soItem || Number(soItem.item_id) !== Number(p.item_id)) {
        return refuse(422, { error: `Pick line ${p.id} (${p.item_name || `item ${p.item_id}`}) cannot be matched to one line of this order, so it cannot be priced.`,
                             code: 'SO_LINE_UNRESOLVED', pick_list_line_id: p.id });
      }
      const { rows: [inv] } = await client.query(`SELECT pick_line_invoiced_qty($1)::float AS q`, [p.id]);
      // Billable per item, across the order's pick lines: shipped less
      // returned less invoiced (net of releases). A returned unit is never
      // offered again, even where a credit note released it (Phase 3G).
      if (!itemRoom.has(p.item_id)) {
        const { rows: [a] } = await client.query(`
          SELECT COALESCE(SUM(l.picked_qty), 0)::float AS shipped,
                 COALESCE(SUM(pick_line_invoiced_qty(l.id)), 0)::float AS invoiced,
                 so_item_returned_qty($1, $2)::float AS returned
            FROM pick_list_lines l JOIN pick_lists pk ON pk.id = l.pick_list_id
           WHERE pk.sales_order_id = $1 AND l.item_id = $2 AND LOWER(pk.status) = 'dispatched'`, [so.id, p.item_id]);
        itemRoom.set(p.item_id, Math.max(0, a.shipped - a.returned - a.invoiced));
      }
      const open = Math.min(Number(p.picked_qty) - inv.q, itemRoom.get(p.item_id));
      itemRoom.set(p.item_id, itemRoom.get(p.item_id) - Math.max(0, open));
      shippedBySoItem.set(soItem.id, (shippedBySoItem.get(soItem.id) || 0) + Number(p.picked_qty));
      if (open <= 1e-9) continue;
      const { amount, tax } = priced(soItem, open);
      lines.push({ description: soItem.description || p.item_name, quantity: open, unit_price: Number(soItem.unit_price || 0),
                   tax_rate: Number(soItem.tax_rate || 0), amount, tax, item_id: p.item_id, pick_list_line_id: p.id,
                   sales_order_item_id: soItem.id });
    }

    // Lines that are not stock goods: billed once each.
    for (const it of soItems.filter(i => i.item_id == null)) {
      const { rows: [b] } = await client.query(`
        SELECT COUNT(*)::int AS n FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
         WHERE ii.sales_order_item_id = $1 AND LOWER(COALESCE(i.status, '')) <> 'cancelled'`, [it.id]);
      if (b.n > 0) continue;
      const qty = Number(it.quantity || 0);
      const { amount, tax } = priced(it, qty);
      lines.push({ description: it.description, quantity: qty, unit_price: Number(it.unit_price || 0),
                   tax_rate: Number(it.tax_rate || 0), amount, tax, sales_order_item_id: it.id });
    }
    const notInvoiced = soItems
      .filter(i => i.item_id != null && !(shippedBySoItem.get(i.id) > 0))
      .map(i => ({ sales_order_item_id: i.id, item_id: i.item_id, reason: 'not_shipped_from_stock' }));

    if (!lines.length) {
      const { rows: [prior] } = await client.query(
        `SELECT COUNT(*)::int AS n FROM invoices WHERE sales_order_id = $1 AND company_id = $2
            AND LOWER(COALESCE(status, '')) <> 'cancelled'`, [so.id, so.company_id]);
      return prior.n > 0
        ? refuse(409, { error: 'Everything shipped on this order has already been invoiced.', code: 'ALREADY_INVOICED', invoice_id: so.invoice_id, not_invoiced: notInvoiced })
        : refuse(409, { error: 'Nothing on this order has shipped from stock, so there is nothing to invoice yet.', code: 'NOTHING_TO_INVOICE', not_invoiced: notInvoiced });
    }

    const subtotal = round2(lines.reduce((s, l) => s + l.amount, 0));
    const taxAmount = round2(lines.reduce((s, l) => s + l.tax, 0));
    const today = new Date().toISOString().split('T')[0];
    const due = new Date(); due.setDate(due.getDate() + 30);
    let invoice;
    try {
      invoice = await invoiceService.createInvoice({
        customer_id: so.customer_id ?? null,
        invoice_date: today,
        due_date: due.toISOString().split('T')[0],
        subtotal, tax_amount: taxAmount, total_amount: round2(subtotal + taxAmount),
        sales_order_id: so.id,
        company_id: so.company_id,
        items: lines.map(({ tax: _tax, ...l }) => l),
      }, employeeId, { client });
    } catch (invErr) {
      // A credit-limit block, an unverified cost, …: surfaced, never swallowed,
      // and nothing of this request is kept.
      console.error(`[PATCH /orders/${so.id}/invoice] invoice creation refused:`, invErr.message);
      return refuse(invErr.status || 500, { error: invErr.message, code: invErr.code });
    }
    await client.query(`UPDATE invoices SET sales_order_id = $1 WHERE id = $2`, [so.id, invoice.id]);

    // Fully invoiced once every order line is billed: lines without item_id
    // once, goods for their whole ordered quantity.
    const { rows: [left] } = await client.query(`
      SELECT COUNT(*)::int AS n FROM sales_order_items s
       WHERE s.order_id = $1 AND (
         (s.item_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
             WHERE ii.sales_order_item_id = s.id AND LOWER(COALESCE(i.status, '')) <> 'cancelled'))
         OR (s.item_id IS NOT NULL AND COALESCE((
            SELECT SUM(pick_line_invoiced_qty(l.id)) FROM pick_list_lines l JOIN pick_lists p ON p.id = l.pick_list_id
             WHERE p.sales_order_id = s.order_id AND l.sales_order_item_id = s.id), 0) < COALESCE(s.quantity, 0)))`,
      [so.id]);
    const fully = left.n === 0;
    const { rows } = await client.query(
      `UPDATE sales_orders
          SET invoice_id = COALESCE(invoice_id, $1), updated_at = NOW(),
              order_status = CASE WHEN $3 THEN 'invoiced' ELSE order_status END,
              invoiced_at  = CASE WHEN $3 THEN NOW() ELSE invoiced_at END
        WHERE id = $2 RETURNING *`,
      [invoice.id, so.id, fully]);
    await client.query('COMMIT');
    logAudit({ userId, module: 'sales', recordId: so.id, recordType: 'sales_order', action: 'update',
               newData: { invoice_id: invoice.id, fully_invoiced: fully }, req, company_id: so.company_id });
    return { status: 200, body: { data: rows[0], invoice_id: invoice.id, invoice_number: invoice.invoice_number,
               fully_invoiced: fully, lines: lines.length, not_invoiced: notInvoiced } };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[invoiceSalesOrder ${orderId}]`, e);
    return { status: 500, body: { error: e.message } };
  } finally {
    client.release();
  }
}

router.patch('/orders/:id/invoice', requirePermission('sales', 'edit'), async (req, res) => {
  const r = await invoiceSalesOrder({
    orderId: req.params.id, companyId: companyOf(req),
    userId: req.user?.userId ?? req.user?.id, employeeId: req.user?.employee_id ?? null, req,
  });
  res.status(r.status).json(r.body);
});

// Auto-invoice on delivery (Sales Settings → auto_invoice_on_delivery). Runs
// after the delivery is committed; a refusal (nothing shipped from stock, credit
// limit, unverified cost …) never undoes the delivery — it is returned as a
// warning so the person sees why no invoice was raised.
export async function autoInvoiceOnDelivery({ orderId, companyId, userId = null, employeeId = null, req = null }) {
  try {
    const { rows: [st] } = await pool.query(
      `SELECT auto_invoice_on_delivery FROM sales_settings WHERE company_id = $1`, [companyId]);
    if (!st?.auto_invoice_on_delivery) return null;
    const r = await invoiceSalesOrder({ orderId, companyId, userId, employeeId, req });
    return r.status === 200
      ? { invoiced: true, invoice_id: r.body.invoice_id, invoice_number: r.body.invoice_number }
      : { invoiced: false, reason: r.body.error, code: r.body.code };
  } catch (e) {
    return { invoiced: false, reason: e.message };
  }
}

// Cancelling an order that still has a live warehouse pick list used to leave
// that list — and the stock it had picked — attached to a cancelled order.
// It is now REFUSED while any pick list on the order is not cancelled: the
// pick lists are cancelled first (which returns their stock, exactly once, in
// the warehouse workflow), then the order. A combined "cancel everything"
// could not be atomic for the cases that matter — a packed list has no unpack
// step and a dispatched list's goods have left — so the safe rule is one owner
// per step. The order row is locked; pick-list creation takes a share lock on
// the same row and refuses a cancelled order, so a list cannot be raised
// against an order in the middle of being cancelled.
router.patch('/orders/:id/cancel', requirePermission('sales', 'edit'), captureBefore('sales_orders'), async (req, res) => {
  const { reason } = req.body || {};
  if (!reason) return res.status(400).json({ error: 'reason is required to cancel an order' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Scoped to the caller's company — this matched by id alone, so any user
    // with sales:edit could cancel another company's order.
    const so = await ownOrder(client, req.params.id, companyOf(req), 'FOR UPDATE');
    if (!so) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }
    if (String(so.order_status || '').toLowerCase() === 'cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This order is already cancelled.', code: 'ALREADY_CANCELLED' });
    }
    const { rows: openPicks } = await client.query(
      `SELECT id, status FROM pick_lists
        WHERE sales_order_id = $1 AND LOWER(COALESCE(status,'')) <> 'cancelled' ORDER BY id`, [so.id]);
    if (openPicks.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `This order has ${openPicks.length} pick list(s) that are not cancelled (${openPicks.map(p => `${p.id}: ${p.status}`).join(', ')}). `
             + 'Cancel them in the warehouse first, which returns their stock; a packed or dispatched list needs a return instead.',
        code: 'OPEN_PICK_LISTS', pick_lists: openPicks });
    }
    const { rows } = await client.query(
      `UPDATE sales_orders SET order_status='cancelled', cancel_reason=$1, updated_at=NOW() WHERE id=$2 RETURNING *`,
      [reason, so.id]);
    // Nothing stays on order for a cancelled order (its allocations read as 0).
    await orderPromising.closeOrderBackorders(client, so.id);
    // Its commission goes back too (9 Dec 26).
    await clawbackOrderCommission(client, so.id, companyOf(req), reason);
    await client.query('COMMIT');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', oldData: so, newData: { order_status: 'cancelled', cancel_reason: reason }, req });
    res.json({ data: rows[0] });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Convert quotation → sales order
router.post('/orders/from-quotation/:quotationId', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const userId    = req.user?.userId ?? req.user?.id;
    const companyId = companyOf(req);
    const quotation = await quotationsRepository.findById(req.params.quotationId, companyId);
    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });

    // Same credit-check gate as /quotations/:id/accept-and-convert — this is
    // a second, alternate quotation-to-order path and was missing it too.
    // The one credit rule (finance/services/partyCredit.service, 2 Dec 26): the
    // party's limit and hold — the figures on Customers & Suppliers. This read
    // the retired credit_limits table, so a limit set anywhere else never applied.
    if (quotation.customer_id) {
      const credit = await evaluateCredit({ partyId: quotation.customer_id, companyId, amount: quotation.total_amount, kind: 'order' });
      if (credit.status === 'blocked') return res.status(409).json({ error: credit.message, code: credit.code });
    }

    const gateResult = await checkDiscountApprovalGate(quotation, companyId, req);
    if (gateResult) return res.status(gateResult.status).json(gateResult.body);
    const reviewResult = await quotationReviewGate(quotation, companyId, req);
    if (reviewResult) return res.status(reviewResult.status).json(reviewResult.body);

    const items   = await quotationsRepository.getItems(req.params.quotationId);
    const orderNumber = await salesOrdersRepository.getNextOrderNumber(undefined, companyOf(req));
    const order = await salesOrdersRepository.create({
      order_number:  orderNumber,
      company_id:    companyId,
      customer_id:   quotation.customer_id,
      customer_name: quotation.customer_name,
      quotation_id:  quotation.id,
      order_date:    new Date().toISOString().split('T')[0],
      subtotal:      quotation.subtotal,
      tax_amount:    quotation.tax_amount,
      total_amount:  quotation.total_amount,
      notes:         quotation.notes,
      order_status:  'confirmed',
      created_by:    userId,
    });
    for (const it of (items || [])) {
      await salesOrdersRepository.addItem({
        order_id:         order.id,
        item_id:          it.item_id ?? null,
        item_code:        it.item_code ?? null,
        unit:             it.unit ?? null,
        item_description: it.item_description || it.description,
        quantity:         it.quantity,
        // The quotation's discount on each line (9 Dec 26): addItem() re-totals the
        // order from its lines, so undiscounted lines made it dearer than the quote.
        rate:             discountedRate(it, quotation),
        tax_percentage:   it.tax_percentage || 0,
        tax_amount:       it.tax_amount || 0,
        total:            it.total || it.amount || 0,
      });
    }
    await quotationsRepository.update(req.params.quotationId, { status: 'converted' });
    logAudit({ userId, module: 'sales', recordId: order.id, recordType: 'sales_order', action: 'create', newData: order, req });
    // This order lands 'confirmed' directly here too — same gap as
    // /quotations/:id/convert-to-order, see the comment there.
    const bootstrap = await autoBootstrapLifecycleOnOrderAccept(order.id, req.user);
    const setupWarning = bootstrapWarning(bootstrap, 'Order created');
    if (setupWarning) {
      order.warning = setupWarning;
      console.warn(`[orders/from-quotation] project/production set-up failed for SO ${order.id}`);
    }
    notifyWorkflowEvent('order_confirmed', { module: 'Sales Order', recordId: order.id, submitterUserId: order.created_by ?? null });
    res.status(201).json({ data: order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Order status transitions
router.put('/orders/:id/status', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    // The status change below starts project / production set-up, so the order
    // must be the caller's own.
    const own = await pool.query(
      `SELECT 1 FROM sales_orders WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`,
      [req.params.id, companyOf(req)]
    );
    if (!own.rows.length) return res.status(404).json({ error: 'Order not found' });
    // dispatched / delivered / invoiced / cancelled belong to their workflows;
    // this generic setter could write 'dispatched' with no shipment and no
    // quality gate.
    const refusal = workflowStatusRefusal(req.body.status);
    if (refusal) return res.status(409).json(refusal);
    const order = await salesOrdersRepository.update(req.params.id, { order_status: req.body.status }, companyOf(req));
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', newData: { order_status: req.body.status }, req });
    const status = String(req.body.status || '').toLowerCase();
    if (['accepted', 'confirmed', 'won', 'approved', 'released'].includes(status)) {
      // See the matching comment in PATCH /orders/:id/confirm — surface a
      // failed project/production set-up instead of discarding it.
      const bootstrap = await autoBootstrapLifecycleOnOrderAccept(req.params.id, req.user);
      const setupWarning = bootstrapWarning(bootstrap, 'Order status updated');
      if (setupWarning) {
        order.warning = setupWarning;
        console.warn(`[orders/:id/status] project/production set-up failed for SO ${req.params.id}`);
      }
      notifyWorkflowEvent('order_confirmed', { module: 'Sales Order', recordId: req.params.id, submitterUserId: order?.created_by ?? null });
    }
    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Sales-order-level dispatch — an order shipped without a warehouse pick list
// (trading / direct orders). It used to be a bare status flip: no shipment row,
// no final-inspection gate, any company's order. It now does what the warehouse
// dispatch does, in one transaction:
//   - the caller's own order, locked; not cancelled / already dispatched / delivered
//   - refused while the order has an open warehouse pick list — those goods are
//     shipped by the warehouse dispatch, which also moves their stock
//   - the production gate (open production orders; `force` overrides THIS one
//     only, as before)
//   - the final-inspection gate — the same assertFinalInspectionGate the
//     warehouse uses; `force` does not bypass it (the gate has its own switch
//     in Quality Settings)
//   - a shipment row, so 'dispatched' always has its dispatch record
// It moves no stock: an order with stock to move is fulfilled through a pick list.
router.put('/orders/:id/dispatch', requirePermission('sales', 'edit'), captureBefore('sales_orders'), async (req, res) => {
  const { carrier, tracking_number, dispatch_date, force } = req.body || {};
  const companyId = companyOf(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The caller's own order, checked before anything about it is disclosed.
    const so = await ownOrder(client, req.params.id, companyId, 'FOR UPDATE');
    if (!so) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }); }
    const status = String(so.order_status || '').toLowerCase();
    if (['cancelled', 'dispatched', 'delivered'].includes(status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `A ${status} order cannot be dispatched.`, code: 'ORDER_NOT_DISPATCHABLE' });
    }

    const { rows: openPicks } = await client.query(
      `SELECT id, status FROM pick_lists
        WHERE sales_order_id = $1 AND LOWER(COALESCE(status,'')) NOT IN ('cancelled', 'dispatched')`, [so.id]);
    if (openPicks.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `This order is being fulfilled through the warehouse (pick list ${openPicks.map(p => p.id).join(', ')}); dispatch it there.`,
        code: 'WAREHOUSE_FULFILMENT', pick_lists: openPicks });
    }

    // Stock goods leave through the warehouse (Phase 3G). This dispatch moves
    // no stock, so an order line that bills stock goods (item_id) and is not
    // already shipped through a dispatched pick list would leave the ledger
    // untouched — goods "shipped" that never left stock, which then could be
    // neither invoiced nor returned against anything. Refused; `force` does
    // not override it. Orders of non-stock lines only still dispatch here.
    const { rows: unshipped } = await client.query(`
      SELECT s.id, s.item_id, s.description, COALESCE(s.quantity, 0)::float AS ordered,
             COALESCE((SELECT SUM(l.picked_qty) FROM pick_list_lines l JOIN pick_lists p ON p.id = l.pick_list_id
                        WHERE p.sales_order_id = s.order_id AND LOWER(p.status) = 'dispatched'
                          AND (l.sales_order_item_id = s.id OR (l.sales_order_item_id IS NULL AND l.item_id = s.item_id))), 0)::float AS shipped
        FROM sales_order_items s
       WHERE s.order_id = $1 AND s.item_id IS NOT NULL
       ORDER BY s.id`, [so.id]);
    const goodsLeft = unshipped.filter(l => l.shipped < l.ordered);
    if (goodsLeft.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'This order has stock goods; they must leave through a warehouse pick list so their stock movement is recorded. Create and dispatch a pick list instead.',
        code: 'STOCK_REQUIRES_PICK_LIST',
        lines: goodsLeft.map(l => ({ sales_order_item_id: l.id, item_id: l.item_id, ordered: l.ordered, shipped: l.shipped })) });
    }

    // Production completion previously never reached this endpoint at all —
    // it was a blind status flip. Block dispatch while any linked production
    // order is still open; allow if none exist (e.g. a trading/service order
    // with nothing to manufacture) or an explicit override is passed for a
    // genuine edge case.
    if (!force) {
      const openProd = await client.query(
        `SELECT COUNT(*)::int AS n FROM production_orders
         WHERE sales_order_id = $1 AND status NOT IN ('completed','cancelled')`,
        [so.id]
      );
      if ((openProd.rows[0]?.n || 0) > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Cannot dispatch — this order still has production in progress. Complete or cancel the linked production order(s) first, or pass force:true to override.',
        });
      }
    }

    await assertFinalInspectionGate(client, so.company_id, so.id);
    const qcPlan = (await qcRequirementStatus(client, so.company_id, so.id)).length ? 'configured' : 'not_configured';

    const dispatchedAt = dispatch_date ? new Date(dispatch_date) : new Date();
    const dispatchRef = await nextDispatchRef(client, so.company_id);
    const { rows: [shipment] } = await client.query(`
      INSERT INTO shipments
        (company_id, reference_type, reference_id, sales_order_id, pick_list_id, courier_partner,
         tracking_number, dispatch_ref, package_count, status, direction, dispatch_date, promised_date,
         dispatched_by, dispatched_by_name)
      VALUES ($1,'sales_order',$2,$2,NULL,$3,$4,$5,0,'in_transit','outbound',$6::date,$7,$8,$9) RETURNING *`,
      [so.company_id, so.id, carrier || null, tracking_number || null, dispatchRef,
       dispatchedAt.toISOString().slice(0, 10), so.promised_date || so.delivery_date || null,
       req.user?.id ?? null, req.user?.name || req.user?.username || null]);

    const { rows } = await client.query(
      `UPDATE sales_orders
       SET order_status='dispatched', carrier=$1, tracking_number=$2, dispatched_at=$3, updated_at=NOW()
       WHERE id=$4 RETURNING *`,
      [carrier || null, tracking_number || null, dispatchedAt, so.id]
    );
    await client.query('COMMIT');
    const order = rows[0];
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', oldData: so, newData: { order_status: 'dispatched', carrier, tracking_number, shipment_id: shipment.id }, req });
    notifyWorkflowEvent('dispatched', { module: 'Sales Order', recordId: req.params.id, submitterUserId: order?.created_by ?? null });

    // Installation as a First-Class Module (Priority 6) — Dispatch is the
    // chain's entry point. Only auto-creates when a project can be resolved
    // (via lifecycle_instances, the same bridge autoBootstrapLifecycleOnOrderAccept
    // sets up) — a trading/service order with nothing on-site to install has
    // no project and is correctly skipped, not force-fitted.
    try {
      const { rows: liRows } = await pool.query(
        `SELECT project_id FROM lifecycle_instances WHERE sales_order_id=$1 AND project_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
        [req.params.id]
      );
      if (liRows[0]?.project_id) {
        await createInstallationRequest(order.company_id, {
          sales_order_id: order.id,
          project_id: liRows[0].project_id,
          customer_name: order.customer_name,
        }, req.user?.employee_id ?? null);
      }
    } catch (instErr) {
      console.error(`[orders/${req.params.id}/dispatch] installation request auto-creation failed (non-fatal):`, instErr.message);
    }

    res.json({ ...order, shipment_id: shipment.id, dispatch_ref: dispatchRef, qc_plan: qcPlan });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof WorkflowError) {
      return res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}),
                                             ...(error.blockers ? { blockers: error.blockers } : {}) });
    }
    res.status(500).json({ error: error.message });
  } finally {
    client.release();
  }
});

router.put('/orders/:id/deliver', requirePermission('sales', 'edit'), captureBefore('sales_orders'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE sales_orders
       SET order_status='delivered', delivered_at=NOW(), updated_at=NOW()
       WHERE id=$1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) RETURNING *`,
      [req.params.id, companyOf(req)]
    );
    const order = rows[0];
    // Scoped to the caller's company (this matched by id alone).
    if (!order) return res.status(404).json({ error: 'Order not found' });
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id, recordType: 'sales_order', action: 'update', newData: { order_status: 'delivered' }, req });
    // Sales Settings → "Invoice automatically on delivery".
    const auto = await autoInvoiceOnDelivery({
      orderId: order.id, companyId: order.company_id,
      userId: req.user?.userId ?? req.user?.id, employeeId: req.user?.employee_id ?? null, req,
    });
    res.json(auto ? { ...order, auto_invoice: auto } : order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Fulfilment & Credit Control ──────────────────────────────────────────────

router.get('/fulfilment/delivery-orders', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         so.id, so.order_number, so.total_amount, so.order_status AS status,
         so.delivery_date, so.dispatched_at, so.delivered_at,
         so.tracking_number, so.carrier,
         so.created_at,
         p.name AS customer_name,
         CASE WHEN so.delivery_date < CURRENT_DATE
              AND so.order_status NOT IN ('delivered','invoiced','cancelled')
              THEN true ELSE false END AS is_overdue,
         COUNT(soi.id)::int AS item_count
       FROM sales_orders so
       LEFT JOIN parties p ON p.id = so.customer_id
       LEFT JOIN sales_order_items soi ON soi.order_id = so.id
       WHERE so.deleted_at IS NULL
         AND ($1::int IS NULL OR so.company_id = $1)
         AND so.order_status IN ('confirmed','pending','dispatched')
       GROUP BY so.id, p.name
       ORDER BY so.delivery_date ASC NULLS LAST`,
      [cid]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/fulfilment/stats', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE order_status = 'confirmed')::int             AS pending_dispatch,
         COUNT(*) FILTER (WHERE order_status = 'dispatched')::int            AS in_transit,
         COUNT(*) FILTER (
           WHERE delivery_date < CURRENT_DATE
             AND order_status NOT IN ('delivered','invoiced','cancelled')
         )::int                                                               AS overdue,
         COUNT(*) FILTER (
           WHERE order_status = 'delivered'
             AND DATE_TRUNC('month', delivered_at) = DATE_TRUNC('month', NOW())
         )::int                                                               AS delivered_this_month
       FROM sales_orders
       WHERE deleted_at IS NULL
         AND ($1::int IS NULL OR company_id = $1)`,
      [cid]
    );
    res.json(rows[0] || { pending_dispatch: 0, in_transit: 0, overdue: 0, delivered_this_month: 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/fulfilment/credit-control', requirePermission('sales', 'view'), async (req, res) => {
  // 2 Dec 26: the party is the one credit store (owner decision). This screen
  // used to read customer_credit_settings, a second store that disagreed with
  // the limit invoices were checked against. Customer and Both parties are
  // listed (Both were missing). NULL limit = no limit, 0 = cash only.
  try {
    const rows = await partyCredit.creditPositions(companyOf(req));
    res.json(rows.map(r => ({
      id: r.party_id,
      customer: r.name,
      party_code: r.party_code,
      credit_limit: r.credit_limit,
      credit_terms_days: r.payment_terms ?? 30,
      is_blocked: r.credit_hold,
      block_reason: r.credit_hold_reason,
      open_orders_value: r.open_orders,
      outstanding_invoices: r.receivable,
      available_credit: r.available_credit,
      utilization_pct: r.utilization_pct,
      credit_status: r.credit_status,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/fulfilment/credit-control/:partyId', requirePermission('sales', 'edit'), async (req, res) => {
  // Writes the party (partyCredit.setCredit — the one writer). A genuine PATCH:
  // an omitted field keeps its value; credit_limit null clears the limit.
  try {
    const { partyId } = req.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(partyId)) {
      return res.status(400).json({ error: 'Invalid customer id.' });
    }
    const { before, after } = await partyCredit.setCredit(partyId, companyOf(req), req.body || {}, req.user?.userId ?? req.user?.id);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: partyId, recordType: 'party_credit', action: 'update',
      oldData: { credit_limit: before.credit_limit, payment_terms: before.payment_terms, credit_hold: before.credit_hold },
      newData: { credit_limit: after.credit_limit, payment_terms: after.payment_terms, credit_hold: after.credit_hold, credit_hold_reason: after.credit_hold_reason }, req });
    res.json({ party_id: after.party_id, credit_limit: after.credit_limit, credit_terms_days: after.payment_terms,
      is_blocked: after.credit_hold, block_reason: after.credit_hold_reason, credit_status: after.credit_status });
  } catch (e) {
    res.status(e.status && e.status < 500 ? e.status : 500).json({ error: e.message });
  }
});

router.get('/fulfilment/analytics', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);

    const [monthly, timing, topCustomers] = await Promise.all([
      pool.query(
        `SELECT
           TO_CHAR(DATE_TRUNC('month', delivered_at), 'Mon YY') AS month,
           DATE_TRUNC('month', delivered_at)                    AS month_start,
           COUNT(*)::int                                         AS count
         FROM sales_orders
         WHERE order_status = 'delivered'
           AND delivered_at >= NOW() - INTERVAL '12 months'
           AND deleted_at IS NULL
           AND ($1::int IS NULL OR company_id = $1)
         GROUP BY DATE_TRUNC('month', delivered_at)
         ORDER BY month_start`,
        [cid]
      ),
      pool.query(
        `SELECT
           ROUND(AVG(EXTRACT(EPOCH FROM (dispatched_at - created_at)) / 86400)
             FILTER (WHERE dispatched_at IS NOT NULL), 1)          AS avg_dispatch_days,
           ROUND(AVG(EXTRACT(EPOCH FROM (delivered_at - dispatched_at)) / 86400)
             FILTER (WHERE delivered_at IS NOT NULL AND dispatched_at IS NOT NULL), 1) AS avg_delivery_days,
           ROUND(
             100.0 * COUNT(*) FILTER (
               WHERE order_status = 'delivered'
                 AND delivered_at IS NOT NULL
                 AND delivery_date IS NOT NULL
                 AND delivered_at::date <= delivery_date
             ) / NULLIF(COUNT(*) FILTER (WHERE order_status = 'delivered'), 0),
           1)                                                       AS on_time_rate
         FROM sales_orders
         WHERE deleted_at IS NULL
           AND ($1::int IS NULL OR company_id = $1)`,
        [cid]
      ),
      pool.query(
        `SELECT
           p.name AS customer,
           COUNT(so.id)::int AS order_count,
           COALESCE(SUM(so.total_amount), 0)::numeric AS total_value
         FROM sales_orders so
         JOIN parties p ON p.id = so.customer_id
         WHERE so.deleted_at IS NULL
           AND ($1::int IS NULL OR so.company_id = $1)
         GROUP BY p.id, p.name
         ORDER BY order_count DESC
         LIMIT 5`,
        [cid]
      ),
    ]);

    const t = timing.rows[0] || {};
    res.json({
      monthly_fulfilled: monthly.rows.map(r => ({ month: r.month, count: r.count })),
      avg_dispatch_time_days: parseFloat(t.avg_dispatch_days) || 0,
      avg_delivery_time_days: parseFloat(t.avg_delivery_days) || 0,
      on_time_delivery_rate:  parseFloat(t.on_time_rate) || 0,
      top_customers:          topCustomers.rows,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Credit limits
router.get('/credit-limits', requirePermission('sales', 'view'), async (req, res) => {
  // From the party (2 Dec 26) — this read the retired credit_limits table, across companies.
  try {
    const rows = await partyCredit.creditPositions(companyOf(req));
    res.json(rows.filter(r => r.credit_limit != null || r.credit_hold).map(r => ({
      ...r, id: r.party_id, customer_id: r.party_id, customer_name: r.name, credit_terms_days: r.payment_terms,
      current_outstanding: r.exposure, credit_hold: r.credit_hold, hold_reason: r.credit_hold_reason,
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/credit-limits', requirePermission('sales', 'edit'), async (req, res) => {
  // Sets the limit ON THE PARTY; there is no separate credit-limit record any more.
  try {
    const { customer_id, credit_limit, credit_terms_days } = req.body || {};
    const { after } = await partyCredit.setCredit(customer_id, companyOf(req), { credit_limit, credit_terms_days }, req.user?.userId ?? req.user?.id);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: after.party_id, recordType: 'party_credit', action: 'update', newData: { credit_limit: after.credit_limit, payment_terms: after.payment_terms }, req });
    res.status(201).json(after);
  } catch (error) {
    res.status(error.status && error.status < 500 ? error.status : 500).json({ error: error.message });
  }
});

router.put('/credit-limits/:id/release-hold', requirePermission('sales', 'edit'), async (req, res) => {
  // :id is the customer's party id (the hold lives on the party since 2 Dec 26).
  try {
    const { before, after } = await partyCredit.setCredit(req.params.id, companyOf(req), { credit_hold: false }, req.user?.userId ?? req.user?.id);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: after.party_id, recordType: 'party_credit', action: 'update',
      oldData: { credit_hold: before.credit_hold, credit_hold_reason: before.credit_hold_reason }, newData: { credit_hold: false }, req });
    res.json(after);
  } catch (error) {
    res.status(error.status && error.status < 500 ? error.status : 500).json({ error: error.message });
  }
});

router.post('/credit-check', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const { customer_id, order_amount } = req.body || {};
    const r = await evaluateCredit({ partyId: customer_id, companyId: companyOf(req), amount: order_amount, kind: 'order' });
    res.json({ status: r.status, message: r.message, available_credit: r.available ?? r.position?.available_credit ?? null,
      credit_limit: r.position?.credit_limit ?? null, credit_hold: r.position?.credit_hold ?? false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Targets
router.get('/targets/stats', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const stats = await salesTargetsRepository.getStats(req.query, companyOf(req));
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Month by month (10 Dec 26): every holder's target and achieved for each month
// of the FY. ?fy_year= is the FY start year (2026 = Apr 2026 – Mar 2027).
router.get('/targets/by-month', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const now = new Date();
    const y = parseInt(req.query.fy_year, 10) || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
    res.json(await salesTargetsRepository.monthGrid(y, companyOf(req)));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/targets', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const targets = await salesTargetsRepository.findAll(req.query, companyOf(req));
    res.json(targets);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/targets', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const createdBy = req.user?.employee_id ?? null;
    const target = await salesTargetsRepository.upsert({ ...req.body, created_by: createdBy }, companyId);
    res.json(target);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/targets/:id', requirePermission('sales', 'edit'), captureBefore('sales_targets'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { owner_id, period_type, period_year, period_value, target_amount, notes } = req.body;
    const { rows } = await pool.query(
      `UPDATE sales_targets
       SET owner_id     = COALESCE($1, owner_id),
           period_type  = COALESCE($2, period_type),
           period_year  = COALESCE($3, period_year),
           period_value = COALESCE($4, period_value),
           target_amount = COALESCE($5, target_amount),
           notes        = $6,
           updated_at   = NOW()
       WHERE id = $7 AND company_id = $8 RETURNING *`,
      [owner_id || null, period_type || null, period_year || null, period_value || null,
       target_amount || null, notes || null, req.params.id, cid]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Target not found' });
    res.json(rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/targets/:id', requirePermission('sales', 'delete'), async (req, res) => {
  try {
    await salesTargetsRepository.deleteById(req.params.id, companyOf(req));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Commission = the yearly incentive on target achieved (9 Dec 26) ─────────
// The same figures as Payroll → Yearly sales incentive (incentiveReport): each
// salesperson's yearly target, what they achieved, the slab and the amount.
// Payroll adds it to salary after 31 March. A sales manager (sales:approve) or
// admin sees everyone; a salesperson sees only their own row — the amount can
// be a % of salary.
/** A sales manager (sales:approve) or an admin: sees everyone's commission and sets the rules. */
async function isSalesManager(req) {
  const perm = await permissionOf(req, 'sales').catch(() => null);
  return perm?.can_approve === true || ['admin', 'super_admin', 'superadmin'].some(r => (req.user?.roles || [req.user?.role]).map(x => String(x || '').toLowerCase()).includes(r));
}

// Commission rules (9 Dec 26, owner: "only sales should change the rules"). Stored as
// the payroll rule 'incentive.sales' — the one Payroll pays from — but written only
// here, by a sales manager or admin; Payroll's own rule screen no longer edits it.
// Saving on a date that already has a version corrects that version.
router.get('/commission/rules', requirePermission('sales', 'view'), async (req, res) => {
  try {
    res.json({ rule: await incentiveRule(companyOf(req), businessToday()), can_edit: await isSalesManager(req) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
router.put('/commission/rules', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    if (!(await isSalesManager(req))) return res.status(403).json({ error: 'Only a sales manager or an admin can change the commission rules.' });
    const value = req.body?.value;
    const problems = ruleValueProblems('incentive.sales', value);
    if (problems.length) return res.status(400).json({ error: problems.join('; ') });
    const cid = companyOf(req), on = businessToday();
    const { rows: [before] } = await pool.query(
      `SELECT * FROM payroll_statutory_rules WHERE company_id = $1 AND rule_key = 'incentive.sales' AND effective_from = $2::date`, [cid, on]);
    const { rows: [row] } = await pool.query(
      `INSERT INTO payroll_statutory_rules (company_id, rule_key, effective_from, value, source_reference, created_by)
       VALUES ($1, 'incentive.sales', $2::date, $3::jsonb, 'Set in Sales → Settings → Commission rules', $4)
       ON CONFLICT (COALESCE(company_id, 0), rule_key, effective_from)
       DO UPDATE SET value = EXCLUDED.value, source_reference = EXCLUDED.source_reference, created_by = EXCLUDED.created_by, created_at = NOW()
       RETURNING *`, [cid, on, JSON.stringify(value), req.user?.id ?? null]);
    logAudit({ userId: req.user?.id, module: 'sales', recordId: row.id, recordType: 'commission_rules', action: before ? 'update' : 'create', oldData: before, newData: row, req });
    res.json({ rule: row.value, effective_from: on });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/commission', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const now = new Date();
    const fy = parseInt(req.query.fy, 10) || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
    const report = await incentiveReport({ companyId: companyOf(req), fy });
    const seesAll = await isSalesManager(req);
    const me = req.user?.employee_id ?? null;
    res.json({ ...report, sees_all: seesAll, rows: seesAll ? report.rows : report.rows.filter(r => me != null && String(r.employee_id) === String(me)) });
  } catch (e) { res.status(e.status || e.statusCode || 500).json({ error: e.message }); }
});

// Forecasts — auto-computed from opportunities (weighted) + sales_orders (achieved)
//
// 9 Dec 26: periods are FINANCIAL-year periods, as the page labels them and as
// Sales Targets reads them (April–March; Q1 = Apr–Jun … Q4 = Jan–Mar; a month of
// the FY). These used to filter on the CALENDAR year and on the order's record
// date, with GST included, so "Q1 FY 2026-27" showed Jan–Mar 2026 and never
// matched the Targets page. Achieved = orders that count as a sale
// (SALES_ORDER_COUNTED), before GST, by order date; target and achievement % =
// the Targets page's own figures for the same period.
function fyPeriod(q) {
  const now = new Date();
  const curFy = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const type = ['monthly', 'quarterly', 'annual'].includes(q.period_type) ? q.period_type : 'monthly';
  const year = parseInt(q.period_year, 10) || curFy;
  const curQuarter = now.getMonth() >= 3 ? Math.floor((now.getMonth() - 3) / 3) + 1 : 4;
  let value = parseInt(q.period_value, 10) || (type === 'quarterly' ? curQuarter : now.getMonth() + 1);
  let y; let m; let months;
  if (type === 'annual') { y = year; m = 4; months = 12; value = year; }
  else if (type === 'quarterly') {
    value = Math.min(Math.max(value, 1), 4);
    m = [4, 7, 10, 1][value - 1]; y = value === 4 ? year + 1 : year; months = 3;
  } else {
    value = Math.min(Math.max(value, 1), 12);
    m = value; y = value >= 4 ? year : year + 1; months = 1;
  }
  return { type, year, value, from: `${y}-${String(m).padStart(2, '0')}-01`, months };
}
const inPeriod = (col, fromP, monthsP) => `${col} >= ${fromP}::date AND ${col} < ${fromP}::date + make_interval(months => ${monthsP}::int)`;

router.get('/forecasts/summary', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const p = fyPeriod(req.query);
    const [fR, aR, stats] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(expected_value * probability_percentage / 100.0), 0) AS val
        FROM opportunities WHERE company_id=$1 AND deleted_at IS NULL AND ${sqlOpportunityOpen('stage')}
         AND ${inPeriod('expected_closing_date', '$2', '$3')}`, [cid, p.from, p.months]),
      pool.query(`SELECT COALESCE(SUM(COALESCE(subtotal, total_amount, 0)), 0) AS val
        FROM sales_orders WHERE company_id=$1 AND deleted_at IS NULL AND ${sqlSalesOrderCounted()}
         AND ${inPeriod('order_date', '$2', '$3')}`, [cid, p.from, p.months]),
      salesTargetsRepository.getStats({ period_type: p.type, period_year: p.year, period_value: p.value }, cid),
    ]);
    const forecasted = parseFloat(fR.rows[0]?.val) || 0;
    const achieved   = parseFloat(aR.rows[0]?.val) || 0;
    const target     = parseFloat(stats.total_target) || 0;
    const targetAchieved = parseFloat(stats.total_achieved) || 0;
    res.json({
      period: p, forecasted, achieved, target, target_achieved: targetAchieved,
      achievement_pct: target > 0 ? parseFloat((targetAchieved / target * 100).toFixed(1)) : null,
      forecast_vs_target_pct: target > 0 ? parseFloat((forecasted / target * 100).toFixed(1)) : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// The 12 months of the FY, April first. month = calendar month (1–12).
router.get('/forecasts/by-month', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { year } = fyPeriod({ ...req.query, period_type: 'annual' });
    const { rows } = await pool.query(`
      WITH months AS (
        SELECT gs AS idx, (make_date($2::int, 4, 1) + make_interval(months => gs - 1))::date AS start
          FROM generate_series(1, 12) gs
      ), opp AS (
        SELECT date_trunc('month', expected_closing_date)::date AS start,
               SUM(expected_value * probability_percentage / 100.0) AS forecasted
          FROM opportunities
         WHERE company_id = $1 AND deleted_at IS NULL AND ${sqlOpportunityOpen('stage')}
         GROUP BY 1
      ), ord AS (
        SELECT date_trunc('month', order_date)::date AS start,
               SUM(COALESCE(subtotal, total_amount, 0)) AS achieved
          FROM sales_orders
         WHERE company_id = $1 AND deleted_at IS NULL AND ${sqlSalesOrderCounted()}
         GROUP BY 1
      ), tgt AS (
        SELECT period_value::int AS month, SUM(target_amount) AS target
          FROM sales_targets
         WHERE company_id = $1 AND period_type = 'monthly' AND period_year = $2
         GROUP BY 1
      )
      SELECT EXTRACT(MONTH FROM m.start)::int AS month,
             EXTRACT(YEAR FROM m.start)::int  AS year,
             COALESCE(opp.forecasted, 0) AS forecasted,
             COALESCE(ord.achieved,   0) AS achieved,
             COALESCE(tgt.target,     0) AS target
        FROM months m
        LEFT JOIN opp ON opp.start = m.start
        LEFT JOIN ord ON ord.start = m.start
        LEFT JOIN tgt ON tgt.month = EXTRACT(MONTH FROM m.start)::int
       ORDER BY m.idx
    `, [cid, year]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/forecasts/by-rep', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const p = fyPeriod(req.query);
    const { rows } = await pool.query(`
      WITH opp AS (
        SELECT assigned_to AS employee_id,
               SUM(expected_value * probability_percentage / 100.0) AS forecasted
          FROM opportunities
         WHERE company_id = $1 AND deleted_at IS NULL AND ${sqlOpportunityOpen('stage')}
           AND ${inPeriod('expected_closing_date', '$2', '$3')}
         GROUP BY 1
      ), ord AS (
        -- sales_orders.created_by is a users.id; employees.id is reached through
        -- users.employee_id (the salesperson enters their own orders — owner, 11-16).
        SELECT u.employee_id, SUM(COALESCE(so.subtotal, so.total_amount, 0)) AS achieved
          FROM sales_orders so
          JOIN users u ON u.id = so.created_by
         WHERE so.company_id = $1 AND so.deleted_at IS NULL
           AND ${sqlSalesOrderCounted('so.order_status')}
           AND ${inPeriod('so.order_date', '$2', '$3')}
           AND u.employee_id IS NOT NULL
         GROUP BY 1
      ), tgt AS (
        SELECT owner_id AS employee_id, SUM(target_amount) AS target
          FROM sales_targets
         WHERE company_id = $1 AND period_type = $4 AND period_year = $5 AND period_value = $6
           AND owner_id IS NOT NULL
         GROUP BY 1
      )
      SELECT e.id,
        COALESCE(e.name, e.first_name || ' ' || e.last_name) AS name,
        e.designation,
        COALESCE(opp.forecasted, 0) AS forecasted,
        COALESCE(ord.achieved,   0) AS achieved,
        COALESCE(tgt.target,     0) AS target
      FROM employees e
      LEFT JOIN opp ON opp.employee_id = e.id
      LEFT JOIN ord ON ord.employee_id = e.id
      LEFT JOIN tgt ON tgt.employee_id = e.id
      WHERE e.company_id = $1 AND ${sqlEmployeeActive('e.status')}
        AND (COALESCE(opp.forecasted, 0) > 0
             OR COALESCE(ord.achieved, 0) > 0
             OR COALESCE(tgt.target,   0) > 0)
      ORDER BY forecasted DESC, achieved DESC
    `, [cid, p.from, p.months, p.type, p.year, p.value]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/forecasts/pipeline-breakdown', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const p = fyPeriod(req.query);
    const { rows } = await pool.query(`
      -- LOWER() in the GROUP BY as well as the filter: grouping on the raw
      -- column split a stage stored in two casings into two forecast rows.
      SELECT LOWER(stage) AS stage,
        COUNT(*)::int                                                      AS deal_count,
        COALESCE(SUM(expected_value), 0)                                   AS gross_value,
        COALESCE(SUM(expected_value * probability_percentage / 100.0), 0) AS weighted_value,
        ROUND(AVG(probability_percentage), 1)                              AS avg_probability
      FROM opportunities
      WHERE company_id=$1 AND deleted_at IS NULL AND ${sqlOpportunityOpen('stage')}
        AND ${inPeriod('expected_closing_date', '$2', '$3')}
      -- GROUP BY the expression, not "stage" (alias binds the raw column).
      GROUP BY LOWER(stage) ORDER BY weighted_value DESC
    `, [cid, p.from, p.months]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Documents ─────────────────────────────────────────────────────────────

router.get('/documents', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const { rows } = await pool.query(
      `SELECT * FROM sales_documents WHERE company_id=$1 ORDER BY created_at DESC LIMIT $2`,
      [companyId, limit]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/documents', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { name, type = 'Other', customer_name, file_url, file_size } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const { rows } = await pool.query(
      `INSERT INTO sales_documents (company_id, name, type, customer_name, file_url, file_size)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [companyId, name, type, customer_name || null, file_url || null, file_size || null]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Attach the file itself (9 Dec 26 — the library took a typed web link only).
// Stored through StorageService and served by /api/files with sales:view in
// the same company (secureFiles.routes.js salesDocumentOwner).
const SALES_DOC_MIME = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'text/csv',
  'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
router.post('/documents/:id/file', requirePermission('sales', 'edit'), docUpload.single('file'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { rows: [doc] } = await pool.query(`SELECT * FROM sales_documents WHERE id=$1 AND company_id=$2`, [req.params.id, companyId]);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload' });
    if (!SALES_DOC_MIME.has(req.file.mimetype)) {
      return res.status(415).json({ error: 'Only PDF, image, Word, Excel, PowerPoint or CSV files can be attached' });
    }
    const url = await uploadFile(req.file.buffer, req.file.originalname, req.file.mimetype);
    const fileUrl = url.startsWith('/uploads/') ? `/api/files/${url.slice('/uploads/'.length)}` : url;
    const { rows: [updated] } = await pool.query(
      `UPDATE sales_documents SET file_url=$3, file_size=$4 WHERE id=$1 AND company_id=$2 RETURNING *`,
      [doc.id, companyId, fileUrl, req.file.size]);
    // The file it replaces, when it was one of ours.
    const old = String(doc.file_url || '');
    if (old.startsWith('/api/files/')) deleteFile(`/uploads/${old.slice('/api/files/'.length)}`).catch(() => {});
    else if (old.startsWith('/uploads/')) deleteFile(old).catch(() => {});
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: doc.id, recordType: 'sales_document', action: 'update', newData: { file: req.file.originalname }, req });
    res.json(updated);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Partners ─────────────────────────────────────────────────────────
// MOVED OUT. The partner master (IPU) now lives in routes/partners.routes.js,
// mounted at /api/sales/partners AHEAD of this router, and its table is owned by
// migration 20260717000004 instead of the fire-and-forget CREATE TABLE that used
// to sit here. Do not re-add /partners handlers to this file — Express matches in
// registration order and anything defined here would be shadowed anyway.

// ── Sales Territories ──────────────────────────────────────────────────────

// The four matching dimensions are jsonb arrays. A form sends '' for an empty
// multi-select and a bare string for a single pick; both must become [].
const asJsonArray = (v) => {
  if (Array.isArray(v)) return JSON.stringify(v.map(String).filter((s) => s.trim() !== ''));
  if (v == null || String(v).trim() === '') return '[]';
  return JSON.stringify([String(v)]);
};

router.get('/territories', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const { rows } = await pool.query(
      `SELECT t.*,
              COALESCE(e.name, NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '')) AS assigned_to_name,
              (SELECT COUNT(*) FROM leads l
                WHERE l.territory_id = t.id AND l.deleted_at IS NULL)::int          AS lead_count,
              (SELECT COUNT(*) FROM opportunities o
                WHERE o.territory_id = t.id AND o.deleted_at IS NULL)::int          AS opportunity_count,
              (SELECT COALESCE(SUM(o.expected_value), 0) FROM opportunities o
                WHERE o.territory_id = t.id AND o.deleted_at IS NULL
                  AND LOWER(o.stage) NOT IN ('won','lost'))                        AS open_pipeline,
              (SELECT COALESCE(SUM(o.expected_value), 0) FROM opportunities o
                WHERE o.territory_id = t.id AND o.deleted_at IS NULL
                  AND LOWER(o.stage) = 'won')                                      AS won_value
       FROM sales_territories t
       LEFT JOIN employees e ON e.id = t.assigned_to
       WHERE ($1::int IS NULL OR t.company_id=$1) ORDER BY t.priority ASC, t.name LIMIT $2`,
      [cid, limit]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/territories', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, region, assigned_to, target_revenue, states,
            zones, cities, industries, priority } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const { rows } = await pool.query(
      `INSERT INTO sales_territories
         (company_id, name, region, assigned_to, target_revenue, states,
          zones, cities, industries, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [cid, name, region || null, assigned_to || null, target_revenue || 0,
       asJsonArray(states), asJsonArray(zones), asJsonArray(cities), asJsonArray(industries),
       Number.isFinite(Number(priority)) ? Number(priority) : 100]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/territories/:id', requirePermission('sales', 'edit'), captureBefore('sales_territories'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, region, assigned_to, target_revenue, status, states,
            zones, cities, industries, priority } = req.body;
    const { rows } = await pool.query(
      `UPDATE sales_territories
          SET name=$1, region=$2, assigned_to=$3, target_revenue=$4, status=$5, states=$6,
              zones=$7, cities=$8, industries=$9, priority=$10
        WHERE id=$11 AND ($12::int IS NULL OR company_id=$12) RETURNING *`,
      [name, region || null, assigned_to || null, target_revenue || 0, status || 'active',
       asJsonArray(states), asJsonArray(zones), asJsonArray(cities), asJsonArray(industries),
       Number.isFinite(Number(priority)) ? Number(priority) : 100,
       req.params.id, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Territory not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/territories/:id', requirePermission('sales', 'delete'), captureBefore('sales_territories'), async (req, res) => {
  try {
    const cid = companyOf(req);
    // leads.territory_id / opportunities.territory_id are ON DELETE SET NULL, so
    // the records survive but lose their territory stamp — and territory revenue
    // history goes with it. Report what was detached rather than deleting silently.
    const { rows: [impact] } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM leads WHERE territory_id = $1)::int         AS leads,
              (SELECT COUNT(*) FROM opportunities WHERE territory_id = $1)::int AS opportunities`,
      [req.params.id]
    );
    const { rowCount } = await pool.query(
      `DELETE FROM sales_territories WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)`,
      [req.params.id, cid]
    );
    if (!rowCount) return res.status(404).json({ error: 'Territory not found' });
    res.json({ success: true, detached: impact });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Playbooks ───────────────────────────────────────────────────────────

router.get('/playbooks', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid    = companyOf(req);
    const cat    = req.query.category || '';
    const search = req.query.search   || '';
    // ?stage= — the playbook for a deal's stage, shown on the opportunity (9 Dec 26).
    const stage  = String(req.query.stage || '').toLowerCase();
    const { rows } = await pool.query(
      `SELECT sp.*,
              COUNT(ps.id)::int AS step_count,
              e.name            AS created_by_name
       FROM   sales_playbooks sp
       LEFT JOIN playbook_steps ps ON ps.playbook_id = sp.id
       LEFT JOIN employees e       ON e.id = sp.created_by
       WHERE  sp.company_id = $1
         AND  ($2 = '' OR sp.category = $2)
         AND  ($3 = '' OR sp.name ILIKE '%' || $3 || '%')
         AND  ($4 = '' OR (LOWER(sp.applicable_stage) = $4 AND sp.is_active))
       GROUP BY sp.id, e.name
       ORDER BY sp.category, sp.name`,
      [cid, cat, search, stage]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/playbooks/:id', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const pb  = await pool.query(
      `SELECT sp.*, e.name AS created_by_name
       FROM   sales_playbooks sp
       LEFT JOIN employees e ON e.id = sp.created_by
       WHERE  sp.id = $1 AND sp.company_id = $2`,
      [req.params.id, cid]
    );
    if (!pb.rows.length) return res.status(404).json({ error: 'Playbook not found' });
    const steps = await pool.query(
      `SELECT * FROM playbook_steps WHERE playbook_id = $1 ORDER BY step_order`,
      [req.params.id]
    );
    res.json({ success: true, data: { ...pb.rows[0], steps: steps.rows } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/playbooks', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, description, category, applicable_stage } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const { rows } = await pool.query(
      `INSERT INTO sales_playbooks (company_id, name, description, category, applicable_stage, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      // created_by FKs employees(id). req.user.id does not exist — the JWT
      // carries `userId` — so this silently wrote NULL on every create.
      [cid, name, description || null, category || null, applicable_stage || null, await employeeOf(req, pool)]
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/playbooks/:id', requirePermission('sales', 'edit'), captureBefore('sales_playbooks'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, description, category, applicable_stage, is_active } = req.body;
    const { rows } = await pool.query(
      `UPDATE sales_playbooks
       SET    name             = COALESCE($3, name),
              description      = COALESCE($4, description),
              category         = COALESCE($5, category),
              applicable_stage = COALESCE($6, applicable_stage),
              is_active        = COALESCE($7, is_active),
              updated_at       = NOW()
       WHERE  id = $1 AND company_id = $2
       RETURNING *`,
      [req.params.id, cid, name, description, category, applicable_stage, is_active]
    );
    if (!rows.length) return res.status(404).json({ error: 'Playbook not found' });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/playbooks/:id', requirePermission('sales', 'delete'), captureBefore('sales_playbooks'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `DELETE FROM sales_playbooks WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/playbooks/:id/steps', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const pb = await pool.query(
      `SELECT id FROM sales_playbooks WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    if (!pb.rows.length) return res.status(404).json({ error: 'Playbook not found' });
    const { title, description, step_type, content, is_mandatory } = req.body;
    if (!title) return res.status(400).json({ error: 'title is required' });
    const ord = await pool.query(
      `SELECT COALESCE(MAX(step_order), 0) + 1 AS next FROM playbook_steps WHERE playbook_id = $1`,
      [req.params.id]
    );
    const { rows } = await pool.query(
      `INSERT INTO playbook_steps (playbook_id, step_order, title, description, step_type, content, is_mandatory)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [req.params.id, ord.rows[0].next, title, description || null,
       step_type || 'action', content || null, is_mandatory !== false]
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// reorder must come before /:stepId
router.put('/playbooks/:id/steps/reorder', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const pb = await pool.query(
      `SELECT id FROM sales_playbooks WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    if (!pb.rows.length) return res.status(404).json({ error: 'Playbook not found' });
    const { ordered_ids } = req.body;
    if (!Array.isArray(ordered_ids)) return res.status(400).json({ error: 'ordered_ids must be an array' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < ordered_ids.length; i++) {
        await client.query(
          `UPDATE playbook_steps SET step_order = $1 WHERE id = $2 AND playbook_id = $3`,
          [i + 1, ordered_ids[i], req.params.id]
        );
      }
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/playbooks/:id/steps/:stepId', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const pb = await pool.query(
      `SELECT id FROM sales_playbooks WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    if (!pb.rows.length) return res.status(404).json({ error: 'Playbook not found' });
    const { title, description, step_type, content, is_mandatory } = req.body;
    const { rows } = await pool.query(
      `UPDATE playbook_steps
       SET    title        = COALESCE($3, title),
              description  = COALESCE($4, description),
              step_type    = COALESCE($5, step_type),
              content      = COALESCE($6, content),
              is_mandatory = COALESCE($7, is_mandatory)
       WHERE  id = $1 AND playbook_id = $2
       RETURNING *`,
      [req.params.stepId, req.params.id, title, description, step_type, content, is_mandatory]
    );
    if (!rows.length) return res.status(404).json({ error: 'Step not found' });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/playbooks/:id/steps/:stepId', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const pb = await pool.query(
      `SELECT id FROM sales_playbooks WHERE id = $1 AND company_id = $2`,
      [req.params.id, cid]
    );
    if (!pb.rows.length) return res.status(404).json({ error: 'Playbook not found' });
    await pool.query(
      `DELETE FROM playbook_steps WHERE id = $1 AND playbook_id = $2`,
      [req.params.stepId, req.params.id]
    );
    // Renumber remaining steps
    await pool.query(
      `WITH ranked AS (
         SELECT id, ROW_NUMBER() OVER (ORDER BY step_order) AS rn
         FROM   playbook_steps WHERE playbook_id = $1
       )
       UPDATE playbook_steps ps SET step_order = r.rn FROM ranked r WHERE ps.id = r.id`,
      [req.params.id]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Calendar Events ─────────────────────────────────────────────────────
// The calendar is a VIEW of the one activity log (7 Dec 26): every row is a
// crm_activities row drawn by date, so a call logged in CRM → Activities shows
// here and an event added here shows on the enquiry / deal / account. The API
// keeps the calendar's own field names (title, type, start_at, notes, owner_id)
// as aliases, so the page needed no rewrite. sales_events was merged in by
// migration 20261207000002.
const CAL_COLS = `ca.id, ca.company_id, ca.subject AS title, ca.activity_type AS type,
  ca.activity_date AS start_at, ca.end_at, ca.all_day, ca.created_by AS owner_id,
  ca.account_id, ca.opportunity_id, ca.lead_id, ca.description AS notes, ca.status,
  ca.created_at, e.name AS performed_by_name,
  acc.name AS account_name, opp.opportunity_name, opp.opportunity_number`;
const CAL_FROM = `crm_activities ca LEFT JOIN employees e ON e.id = ca.performed_by
  LEFT JOIN accounts acc ON acc.id = ca.account_id
  LEFT JOIN opportunities opp ON opp.id = ca.opportunity_id`;
// The customer / deal an event is about — checked against the company, the
// customer taken from the deal when only the deal is picked (9 Dec 26; these
// ids were written unchecked and the form never offered them).
async function calendarLinks(companyId, body) {
  try {
    return await resolveActivityLinks(pool, companyId, {
      account_id: body.account_id ?? null, opportunity_id: body.opportunity_id ?? null,
    });
  } catch (e) { throw Object.assign(e, { status: e.statusCode || e.status || 400 }); }
}

router.get('/calendar/events', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { month, year } = req.query;
    let rows;
    if (month && year) {
      const r = await pool.query(
        `SELECT ${CAL_COLS} FROM ${CAL_FROM}
         WHERE ca.company_id = $1 AND ca.deleted_at IS NULL
           AND DATE_TRUNC('month', ca.activity_date) = DATE_TRUNC('month', MAKE_DATE($2::int,$3::int,1))
         ORDER BY ca.activity_date`,
        [companyId, parseInt(year), parseInt(month)]
      );
      rows = r.rows;
    } else {
      const r = await pool.query(
        `SELECT ${CAL_COLS} FROM ${CAL_FROM}
         WHERE ca.company_id = $1 AND ca.deleted_at IS NULL
         ORDER BY ca.activity_date DESC LIMIT 200`,
        [companyId]
      );
      rows = r.rows;
    }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/calendar/events', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const userId    = req.user?.userId ?? req.user?.id;
    const { title, type, start_at, end_at, all_day, notes } = req.body;
    if (!title || !start_at) return res.status(400).json({ error: 'title and start_at are required' });
    let links;
    try { links = await calendarLinks(companyId, req.body); } catch (e) { return res.status(e.status).json({ error: e.message }); }
    const { account_id, opportunity_id } = links;
    const { rows } = await pool.query(
      `INSERT INTO crm_activities
         (company_id, subject, activity_type, activity_date, end_at, all_day,
          account_id, opportunity_id, description, performed_by, created_by, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
               CASE WHEN $4::timestamptz > NOW() THEN 'planned' ELSE 'completed' END)
       RETURNING id`,
      [companyId, title, type || 'meeting', start_at, end_at || null, !!all_day,
       account_id || null, opportunity_id || null, notes || null,
       req.user?.employee_id ?? null, userId ?? null]
    );
    const out = await pool.query(`SELECT ${CAL_COLS} FROM ${CAL_FROM} WHERE ca.id = $1`, [rows[0].id]);
    res.status(201).json(out.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/calendar/events/:id', requirePermission('sales', 'edit'), captureBefore('crm_activities'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { title, type, start_at, end_at, all_day, notes } = req.body;
    let links;
    try { links = await calendarLinks(companyId, req.body); } catch (e) { return res.status(e.status).json({ error: e.message }); }
    const { account_id, opportunity_id } = links;
    const { rows } = await pool.query(
      `UPDATE crm_activities SET
         subject=COALESCE($1,subject), activity_type=COALESCE($2,activity_type),
         activity_date=COALESCE($3,activity_date), end_at=$4, all_day=COALESCE($5,all_day),
         account_id=$6, opportunity_id=$7, description=$8, updated_at=NOW()
       WHERE id=$9 AND company_id=$10 AND deleted_at IS NULL RETURNING id`,
      [title||null, type||null, start_at||null, end_at||null, all_day??null,
       account_id||null, opportunity_id||null, notes||null,
       req.params.id, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Event not found' });
    const out = await pool.query(`SELECT ${CAL_COLS} FROM ${CAL_FROM} WHERE ca.id = $1`, [rows[0].id]);
    res.json(out.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/calendar/events/:id', requirePermission('sales', 'delete'), captureBefore('crm_activities'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    // Soft delete, like CRM → Activities: the row is the same record there.
    const { rowCount } = await pool.query(
      `UPDATE crm_activities SET deleted_at = NOW(), updated_at = NOW()
        WHERE id=$1 AND company_id=$2 AND deleted_at IS NULL`, [req.params.id, companyId]);
    if (!rowCount) return res.status(404).json({ error: 'Event not found' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Documents PUT ──────────────────────────────────────────────────────────────
// The library could add and delete but never correct a document (3 Dec 26).
router.put('/documents/:id', requirePermission('sales', 'edit'), captureBefore('sales_documents'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    const allowed = ['name', 'type', 'customer_name', 'file_url', 'file_size'];
    if (req.body.name !== undefined && !String(req.body.name).trim()) return res.status(400).json({ error: 'name is required' });
    const sets = []; const vals = [];
    allowed.forEach(f => { if (req.body[f] !== undefined) { sets.push(`${f} = $${sets.length + 1}`); vals.push(req.body[f] === '' ? null : req.body[f]); } });
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id, companyId);
    const { rows } = await pool.query(
      `UPDATE sales_documents SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND company_id = $${vals.length} RETURNING *`, vals);
    if (!rows.length) return res.status(404).json({ error: 'Document not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Documents DELETE ───────────────────────────────────────────────────────────
router.delete('/documents/:id', requirePermission('sales', 'delete'), captureBefore('sales_documents'), async (req, res) => {
  try {
    const companyId = companyOf(req);
    await pool.query(`DELETE FROM sales_documents WHERE id=$1 AND company_id=$2`, [req.params.id, companyId]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Subscriptions ─────────────────────────────────────────────────────────────

router.get('/subscriptions/stats', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE subscriptions SET status='expired'
       WHERE status='active' AND end_date IS NOT NULL AND end_date < CURRENT_DATE AND company_id=$1`,
      [cid]
    );
    const r = await pool.query(
      `SELECT
         COUNT(*)::int                                                           AS total,
         COUNT(*) FILTER (WHERE status='active')::int                           AS active,
         COUNT(*) FILTER (WHERE status='paused')::int                           AS paused,
         COUNT(*) FILTER (WHERE status='cancelled')::int                        AS cancelled,
         COUNT(*) FILTER (WHERE status='expired')::int                          AS expired,
         COUNT(*) FILTER (WHERE status='cancelled'
           AND DATE_TRUNC('month',created_at)=DATE_TRUNC('month',NOW()))::int   AS churn_count,
         COALESCE(SUM(CASE
           WHEN status='active' AND billing_cycle='monthly'   THEN amount
           WHEN status='active' AND billing_cycle='quarterly' THEN amount/3
           WHEN status='active' AND billing_cycle='annual'    THEN amount/12
           ELSE 0 END),0) AS mrr
       FROM subscriptions WHERE company_id=$1`,
      [cid]
    );
    const row = r.rows[0];
    const mrr = parseFloat(row.mrr) || 0;
    res.json({
      total:       parseInt(row.total)       || 0,
      active:      parseInt(row.active)      || 0,
      paused:      parseInt(row.paused)      || 0,
      cancelled:   parseInt(row.cancelled)   || 0,
      expired:     parseInt(row.expired)     || 0,
      mrr:         parseFloat(mrr.toFixed(2)),
      arr:         parseFloat((mrr * 12).toFixed(2)),
      churn_count: parseInt(row.churn_count) || 0,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/subscriptions', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE subscriptions SET status='expired'
       WHERE status='active' AND end_date IS NOT NULL AND end_date < CURRENT_DATE AND company_id=$1`,
      [cid]
    );
    const { status } = req.query;
    const limit = Math.min(parseInt(req.query.limit) || 200, 500);
    const params = [cid];
    let where = 'WHERE company_id=$1';
    if (status && status !== 'all') { params.push(status); where += ` AND status=$${params.length}`; }
    const { rows } = await pool.query(
      `SELECT * FROM subscriptions ${where} ORDER BY created_at DESC LIMIT ${limit}`,
      params
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/subscriptions', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { customer_id, customer_name, plan_name, amount, currency, billing_cycle, start_date, next_billing_date, end_date, auto_renew } = req.body;
    if (!plan_name || !amount || !start_date) return res.status(400).json({ error: 'plan_name, amount, start_date required' });
    if (!customer_id && !customer_name) return res.status(400).json({ error: 'customer_id or customer_name required' });

    // `customer_id` links to `parties.id` (uuid) — the same customer master
    // AMC/service contracts/invoices resolve against. Previously this route
    // only ever stored a free-text customer_name with no FK, which is why
    // subscriptions were invisible in Customer 360 and /renew's invoice step
    // silently never fired (it's gated on customer_id being present). Resolve
    // the name from the party record when an id is given, rather than trusting
    // whatever the client sends, so the two can't drift.
    let resolvedName = customer_name || null;
    if (customer_id) {
      const { rows: partyRows } = await pool.query(`SELECT name FROM parties WHERE id = $1`, [customer_id]);
      if (!partyRows.length) return res.status(400).json({ error: 'customer_id not found' });
      resolvedName = partyRows[0].name;
    }

    let computedNextBilling = next_billing_date || null;
    if (!computedNextBilling && start_date) {
      const d = new Date(start_date);
      const cycle = billing_cycle || 'monthly';
      if (cycle === 'monthly')   d.setMonth(d.getMonth() + 1);
      else if (cycle === 'quarterly') d.setMonth(d.getMonth() + 3);
      else if (cycle === 'annual')    d.setFullYear(d.getFullYear() + 1);
      computedNextBilling = d.toISOString().split('T')[0];
    }
    const { rows } = await pool.query(
      `INSERT INTO subscriptions (company_id, customer_id, customer_name, plan_name, amount, currency, billing_cycle, start_date, next_billing_date, end_date, auto_renew)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [cid, customer_id||null, resolvedName, plan_name, amount, currency||'INR', billing_cycle||'monthly',
       start_date, computedNextBilling, end_date||null, auto_renew !== false]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/subscriptions/:id/pause', requirePermission('sales', 'edit'), captureBefore('subscriptions'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `UPDATE subscriptions SET status='paused' WHERE id=$1 AND company_id=$2 RETURNING *`,
      [req.params.id, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/subscriptions/:id/cancel', requirePermission('sales', 'edit'), captureBefore('subscriptions'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows } = await pool.query(
      `UPDATE subscriptions SET status='cancelled' WHERE id=$1 AND company_id=$2 RETURNING *`,
      [req.params.id, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Renewal Engine (Priority 5) — this used to just flip status back to
// 'active' with no date advance, no payment, and no approval gate at all.
// Now: Reminder (subscriptionRenewal.cron.js) -> Approval (finance/admin
// sign-off required above RENEWAL_APPROVAL_THRESHOLD) -> Payment (a real
// invoice via invoiceService, same GL-posting path Sales Order/Project
// invoicing use) -> Renewal (next_billing_date genuinely advances by one
// billing cycle, not just a status flip).
router.patch('/subscriptions/:id/renew', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: subRows } = await pool.query(
      `SELECT * FROM subscriptions WHERE id=$1 AND company_id=$2`, [req.params.id, cid]
    );
    if (!subRows.length) return res.status(404).json({ error: 'Not found' });
    const sub = subRows[0];
    if (sub.status === 'cancelled') return res.status(409).json({ error: 'A cancelled subscription cannot be renewed.' });

    if (requiresRenewalApproval(sub.amount) && !isAuthorizedRenewalApprover(req)) {
      return res.status(403).json({
        error: `Renewals above ₹${RENEWAL_APPROVAL_THRESHOLD.toLocaleString('en-IN')} require finance/admin approval`,
      });
    }
    // Invoice (with GST) then advance one cycle — subscriptionRenewal.service.js,
    // the same rule the daily auto-renew uses. An invoice failure stops it.
    let result;
    try {
      result = await renewSubscription(sub, cid, req.user?.employee_id ?? null);
    } catch (invErr) {
      return res.status(invErr.status || 500).json({ error: invErr.message, code: invErr.code });
    }
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: req.params.id,
      recordType: 'subscription', action: 'renew', oldData: sub, newData: result.subscription, req });
    res.json({ ...result.subscription, invoice_id: result.invoice_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A paused subscription carries on without a new bill (9 Dec 26 — Renew was the
// only way back, and it raised an invoice).
router.patch('/subscriptions/:id/resume', requirePermission('sales', 'edit'), captureBefore('subscriptions'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE subscriptions SET status='active' WHERE id=$1 AND company_id=$2 AND status='paused' RETURNING *`,
      [req.params.id, companyOf(req)]);
    if (!rows.length) return res.status(409).json({ error: 'Only a paused subscription can be resumed.' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Edit (9 Dec 26 — a subscription could not be corrected after saving).
// Changing the next billing date is allowed; the history stays in Finance.
router.put('/subscriptions/:id', requirePermission('sales', 'edit'), captureBefore('subscriptions'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { rows: [cur] } = await pool.query(`SELECT * FROM subscriptions WHERE id=$1 AND company_id=$2`, [req.params.id, cid]);
    if (!cur) return res.status(404).json({ error: 'Not found' });
    if (cur.status === 'cancelled') return res.status(409).json({ error: 'A cancelled subscription cannot be edited.' });
    const b = req.body || {};
    const amount = b.amount !== undefined ? Number(b.amount) : Number(cur.amount);
    if (!(amount >= 0)) return res.status(400).json({ error: 'Amount cannot be negative.' });
    const cycle = b.billing_cycle ?? cur.billing_cycle;
    if (!['monthly', 'quarterly', 'annual'].includes(cycle)) return res.status(400).json({ error: 'Billing cycle must be monthly, quarterly or annual.' });
    let customerId = cur.customer_id; let customerName = cur.customer_name;
    if (b.customer_id !== undefined && b.customer_id !== cur.customer_id) {
      const { rows: [p] } = await pool.query(
        `SELECT id, name FROM parties WHERE id=$1 AND (company_id=$2 OR company_id IS NULL) AND deleted_at IS NULL`, [b.customer_id, cid]);
      if (!p) return res.status(400).json({ error: 'Customer not found' });
      customerId = p.id; customerName = p.name;
    }
    const planName = b.plan_name !== undefined ? String(b.plan_name).trim() : cur.plan_name;
    if (!planName) return res.status(400).json({ error: 'Plan name is required.' });
    const endDate = b.end_date !== undefined ? (b.end_date || null) : cur.end_date;
    const startDate = b.start_date || cur.start_date;
    if (endDate && new Date(endDate) < new Date(startDate)) return res.status(400).json({ error: 'End date is before the start date.' });
    const { rows: [updated] } = await pool.query(
      `UPDATE subscriptions SET plan_name=$3, amount=$4, billing_cycle=$5, customer_id=$6, customer_name=$7,
              start_date=$8, next_billing_date=$9, end_date=$10, auto_renew=$11
        WHERE id=$1 AND company_id=$2 RETURNING *`,
      [cur.id, cid, planName, amount, cycle, customerId, customerName, startDate,
       b.next_billing_date !== undefined ? (b.next_billing_date || null) : cur.next_billing_date,
       endDate, b.auto_renew !== undefined ? !!b.auto_renew : cur.auto_renew]);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'sales', recordId: cur.id, recordType: 'subscription', action: 'update', oldData: cur, newData: updated, req });
    res.json(updated);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Competitors ───────────────────────────────────────────────────────────────

router.get('/competitors', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const { rows } = await pool.query(
      `SELECT * FROM competitors WHERE company_id=$1 AND is_active=true ORDER BY name LIMIT $2`,
      [cid, limit]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/competitors', requirePermission('sales', 'add'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, website, strengths, weaknesses, win_rate, notes } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const { rows } = await pool.query(
      `INSERT INTO competitors (company_id, name, website, strengths, weaknesses, win_rate, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [cid, name, website||null, strengths||null, weaknesses||null, win_rate||null, notes||null]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/competitors/:id', requirePermission('sales', 'edit'), captureBefore('competitors'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const { name, website, strengths, weaknesses, win_rate, notes } = req.body;
    const { rows } = await pool.query(
      `UPDATE competitors SET name=$1,website=$2,strengths=$3,weaknesses=$4,win_rate=$5,notes=$6
       WHERE id=$7 AND company_id=$8 RETURNING *`,
      [name, website||null, strengths||null, weaknesses||null, win_rate||null, notes||null,
       req.params.id, cid]
    );
    if (!rows.length) return res.status(404).json({ error: 'Competitor not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/competitors/:id', requirePermission('sales', 'delete'), captureBefore('competitors'), async (req, res) => {
  try {
    const cid = companyOf(req);
    await pool.query(
      `UPDATE competitors SET is_active=false WHERE id=$1 AND company_id=$2`,
      [req.params.id, cid]
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Settings ────────────────────────────────────────────────────────────

router.get('/settings', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = req.scope?.company_id ?? companyOf(req);
    const { rows } = await pool.query(`SELECT * FROM sales_settings WHERE company_id=$1 LIMIT 1`, [cid]);
    if (rows.length) return res.json(rows[0]);
    res.json({
      default_currency: 'INR',
      quotation_validity_days: 30,
      order_prefix: 'SO',
      quotation_prefix: 'QUO',
      default_tax_rate: 18,
      default_place_of_supply: 'Karnataka',
      auto_invoice_on_delivery: false,
      require_approval_above: null,
      fiscal_year_start: 4,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/settings', allowRoles('admin', 'super_admin'), async (req, res) => {
  try {
    // Was an inline check on req.user.role — the legacy flat column. Roles are
    // many-to-many (user_roles); allowRoles() above reads the whole set.
    const cid = companyOf(req);
    const { default_currency, quotation_validity_days, order_prefix, quotation_prefix,
            default_tax_rate, default_place_of_supply, auto_invoice_on_delivery,
            require_approval_above, fiscal_year_start } = req.body;
    const { rows } = await pool.query(
      `INSERT INTO sales_settings
         (company_id, default_currency, quotation_validity_days, order_prefix, quotation_prefix,
          default_tax_rate, default_place_of_supply, auto_invoice_on_delivery,
          require_approval_above, fiscal_year_start)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (company_id) DO UPDATE SET
         default_currency=EXCLUDED.default_currency,
         quotation_validity_days=EXCLUDED.quotation_validity_days,
         order_prefix=EXCLUDED.order_prefix,
         quotation_prefix=EXCLUDED.quotation_prefix,
         default_tax_rate=EXCLUDED.default_tax_rate,
         default_place_of_supply=EXCLUDED.default_place_of_supply,
         auto_invoice_on_delivery=EXCLUDED.auto_invoice_on_delivery,
         require_approval_above=EXCLUDED.require_approval_above,
         fiscal_year_start=EXCLUDED.fiscal_year_start
       RETURNING *`,
      // ?? not ||: a 0% tax rate saved as 18. Prefixes cleaned the same way the
      // number generator reads them (docNumber.cleanPrefix).
      [cid, default_currency||'INR', quotation_validity_days||30, cleanPrefix(order_prefix, 'SO'),
       cleanPrefix(quotation_prefix, 'QT'), default_tax_rate ?? 18, default_place_of_supply ?? null,
       !!auto_invoice_on_delivery,
       require_approval_above === '' || require_approval_above == null || !(Number(require_approval_above) > 0) ? null : Number(require_approval_above),
       fiscal_year_start||4]
    );
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Quotation PDF (server-rendered HTML → browser print → PDF) ───────────────
router.get('/quotations/:id/pdf', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const cid = companyOf(req);
    const quotation = await quotationsRepository.findById(req.params.id, cid);
    if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
    const items = await quotationsRepository.getItems(req.params.id);

    // Fetch company info for header
    let company = {};
    try {
      const cr = await pool.query(`SELECT * FROM companies WHERE id = $1`, [cid]);
      company = cr.rows[0] || {};
    } catch (_) {}

    const fmt = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(n || 0);
    const itemRows = (items || []).map((item, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${item.item_description || ''}</td>
        <td style="text-align:right">${item.hsn_code || ''}</td>
        <td style="text-align:right">${item.quantity || 0}</td>
        <td style="text-align:right">${fmt(item.rate)}</td>
        <td style="text-align:right">${item.tax_percentage || 0}%</td>
        <td style="text-align:right">${fmt(item.cgst_amount || item.tax_amount / 2 || 0)}</td>
        <td style="text-align:right">${fmt(item.sgst_amount || item.tax_amount / 2 || 0)}</td>
        <td style="text-align:right"><strong>${fmt(item.total)}</strong></td>
      </tr>`).join('');

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Quotation ${quotation.quotation_number}</title>
<style>
  @page { size: A4; margin: 20mm; }
  body { font-family: Arial, sans-serif; font-size: 12px; color: #222; margin: 0; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 20px; border-bottom: 2px solid #0d6efd; padding-bottom: 14px; }
  .company-name { font-size: 20px; font-weight: bold; color: #0d6efd; }
  .company-sub  { font-size: 11px; color: #555; margin-top: 2px; }
  .doc-title    { text-align: right; }
  .doc-title h2 { font-size: 22px; color: #0d6efd; margin: 0; }
  .doc-title .qno { font-size: 14px; font-weight: bold; }
  .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin: 16px 0; }
  .meta-box { border: 1px solid #dee2e6; border-radius: 4px; padding: 10px 14px; }
  .meta-box h4 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; color: #6c757d; }
  .meta-box p  { margin: 2px 0; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 11px; }
  th { background: #0d6efd; color: #fff; padding: 7px 8px; text-align: left; }
  th:not(:first-child):not(:nth-child(2)) { text-align: right; }
  td { padding: 6px 8px; border-bottom: 1px solid #e9ecef; }
  tr:nth-child(even) td { background: #f8f9fa; }
  .totals { display: flex; justify-content: flex-end; margin-top: 12px; }
  .totals table { width: 300px; }
  .totals td { border: none; padding: 4px 8px; }
  .totals .grand { font-size: 14px; font-weight: bold; color: #0d6efd; border-top: 2px solid #0d6efd; }
  .footer { margin-top: 30px; border-top: 1px solid #dee2e6; padding-top: 10px; font-size: 10px; color: #888; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 10px; font-weight: bold;
           background: #e9ecef; color: #495057; }
  @media print { body { -webkit-print-color-adjust: exact; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <div class="company-name">${company.name || 'Company Name'}</div>
    <div class="company-sub">${company.address || ''} ${company.city || ''} ${company.state || ''}</div>
    <div class="company-sub">GSTIN: ${company.gstin || 'N/A'} | PAN: ${company.pan || 'N/A'}</div>
  </div>
  <div class="doc-title">
    <h2>QUOTATION</h2>
    <div class="qno">${quotation.quotation_number}</div>
    <div><span class="badge">${(quotation.status || 'draft').toUpperCase()}</span>
      ${quotation.version > 1 ? `<span class="badge" style="background:#fff3cd;color:#856404">Rev ${quotation.version}</span>` : ''}
    </div>
  </div>
</div>

<div class="meta-grid">
  <div class="meta-box">
    <h4>Bill To</h4>
    <p><strong>${quotation.customer_name || 'N/A'}</strong></p>
  </div>
  <div class="meta-box">
    <h4>Quotation Details</h4>
    <p>Date: <strong>${quotation.quotation_date ? new Date(quotation.quotation_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : 'N/A'}</strong></p>
    <p>Valid Until: <strong>${quotation.validity_date ? new Date(quotation.validity_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : 'N/A'}</strong></p>
  </div>
</div>

<table>
  <thead>
    <tr>
      <th>#</th><th>Description</th><th>HSN/SAC</th><th>Qty</th>
      <th>Rate</th><th>Tax%</th><th>CGST</th><th>SGST</th><th>Total</th>
    </tr>
  </thead>
  <tbody>${itemRows}</tbody>
</table>

<div class="totals">
  <table>
    <tr><td>Subtotal</td><td style="text-align:right">${fmt(quotation.subtotal)}</td></tr>
    <tr><td>Tax</td><td style="text-align:right">${fmt(quotation.tax_amount)}</td></tr>
    <tr class="grand"><td><strong>Total</strong></td><td style="text-align:right"><strong>${fmt(quotation.total_amount)}</strong></td></tr>
  </table>
</div>

${quotation.notes ? `<div style="margin-top:20px;padding:10px;background:#f8f9fa;border-radius:4px;">
  <strong>Notes / Terms:</strong><br>${quotation.notes.replace(/\n/g,'<br>')}
</div>` : ''}

<div class="footer">
  This is a computer-generated quotation. Generated on ${new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' })}.
  <script>window.onload = function(){ window.print(); }</script>
</div>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ─────────────────────────────────────────────────────────────────────────────
// ORDER PROMISING / BACKORDERS
// ─────────────────────────────────────────────────────────────────────────────

/* POST /sales/orders/:id/promise — re-run availability for an order.
   ?check_only=true evaluates without writing allocations or backorders. */
router.post('/orders/:id/promise', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    const result = await orderPromising.promiseOrder({
      orderId: req.params.id,
      companyId: companyOf(req),
      allocate: String(req.query.check_only) !== 'true',
      actor: { id: req.user?.userId ?? req.user?.id, name: req.user?.name || req.user?.username },
    });
    if (!result) return res.status(404).json({ error: 'Order not found' });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* GET /sales/backorders */
router.get('/backorders', requirePermission('sales', 'view'), async (req, res) => {
  try {
    const vals = [companyOf(req)];
    let where = '($1::int IS NULL OR b.company_id = $1)';
    if (req.query.status) { vals.push(req.query.status); where += ` AND b.status = $${vals.length}`; }
    else where += " AND b.status IN ('open','partial')";
    const { rows } = await pool.query(`
      SELECT b.*, ii.item_code, so.customer_name
        FROM backorders b
        LEFT JOIN inventory_items ii ON ii.id = b.item_id
        LEFT JOIN sales_orders so ON so.id = b.sales_order_id
       WHERE ${where}
       ORDER BY CASE LOWER(COALESCE(b.priority,'normal'))
                  WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                b.promised_date NULLS LAST`, vals);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* POST /sales/backorders/release — allocate newly-arrived stock to what is
   waiting, highest priority and oldest promise first. */
router.post('/backorders/release', requirePermission('sales', 'edit'), async (req, res) => {
  try {
    res.json(await orderPromising.releaseBackorders({
      companyId: companyOf(req),
      itemId: req.body?.item_id ? parseInt(req.body.item_id, 10) : null,
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;

