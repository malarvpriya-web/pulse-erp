// backend/src/modules/quality/inspections.routes.js
//
// ONE inspection record for the four inspection stages (12 Dec 26 fix-all):
//   SUPPLIER  at the supplier's works before dispatch      → supplier evaluation
//   IQC       incoming, against a goods receipt            → supplier evaluation
//   IPQC      in-process, against a production order
//   FQC       final, against a production order
//
// Each inspection records the lot quantity, the sample actually inspected, the
// defectives found and the quantity accepted, so the module can report
// inspection ratio (sample ÷ lot), rejection % (defectives ÷ inspected), PPM and
// lot acceptance per stage and per supplier.
//
// Mounted inside quality.routes.js (same /api/v1/quality prefix and guards).
import { Router } from 'express';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { requirePermission, allowRoles } from '../../middlewares/auth.middleware.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { rollupQualityStatus } from './services/qualityRollup.service.js';
import {
  STAGES, STAGE_LABEL, normStage, getSettings, resolveSample, vendorOfGrn, vendorOfPo,
  holdProductionOrderOnQcFail, raiseNcr, refreshVendorScore, num,
} from './services/qualityCore.js';

const router = Router();
const cid = (req) => req.scope?.company_id ?? null;
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;

const canView   = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager','production_engineer','design_engineer');
const canCreate = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager');
const canManage = allowRoles('admin','super_admin','manager','qc_manager','production_manager');

const RESULTS = ['pass', 'fail', 'conditional'];
const STATUSES = ['pending', 'in-progress', 'completed', 'cancelled'];

/* ── shared SELECT with every link resolved to a name ─────────────────────── */
const SELECT = `
  SELECT r.*, c.name AS checklist_name, c.items AS checklist_items,
         v.vendor_name, ii.item_name, ii.item_code, ii.unit_of_measure,
         g.grn_number, po.po_number, pr.production_order_no, pr.product_name AS production_product,
         sp.name AS sampling_plan_name, eq.name AS instrument_name, eq.equipment_id AS instrument_code,
         eq.calibration_status AS instrument_calibration_status,
         emp.name AS inspector_display, n.ncr_number,
         CASE WHEN COALESCE(r.sample_qty, r.lot_qty, 0) > 0 AND r.rejected_qty IS NOT NULL
              THEN ROUND(r.rejected_qty * 100.0 / COALESCE(r.sample_qty, r.lot_qty), 2) END AS rejection_pct,
         CASE WHEN COALESCE(r.lot_qty, 0) > 0 AND r.sample_qty IS NOT NULL
              THEN ROUND(r.sample_qty * 100.0 / r.lot_qty, 2) END AS inspection_ratio_pct
    FROM inspection_reports r
    LEFT JOIN inspection_checklists c   ON c.id = r.checklist_id
    LEFT JOIN vendors v                 ON v.id = r.vendor_id
    LEFT JOIN inventory_items ii        ON ii.id = r.item_id
    LEFT JOIN goods_receipt_notes g     ON g.id = r.grn_id
    LEFT JOIN purchase_orders po        ON po.id = r.po_id
    LEFT JOIN production_orders pr      ON pr.id = r.production_order_id
    LEFT JOIN quality_sampling_plans sp ON sp.id = r.sampling_plan_id
    LEFT JOIN calibration_equipment eq  ON eq.id = r.instrument_id
    LEFT JOIN employees emp             ON emp.id = r.inspector_id
    LEFT JOIN ncr_reports n             ON n.id = r.ncr_id`;

async function loadOne(id, companyId, db = pool) {
  const { rows } = await db.query(
    `${SELECT} WHERE r.id = $1 AND r.deleted_at IS NULL AND ($2::int IS NULL OR r.company_id = $2)`, [id, companyId]);
  return rows[0] || null;
}

function withItems(r) {
  const checklistItems = Array.isArray(r.checklist_items) ? r.checklist_items : [];
  const stored = r.results || {};
  const items = checklistItems.map((item, idx) => {
    const key = String(item.step ?? idx);
    const s = stored[key] || {};
    return {
      id: key, description: item.criteria || item.description || `Step ${idx + 1}`,
      specification: item.measurement_type === 'numeric'
        ? `${item.min ?? '−∞'} … ${item.max ?? '∞'} ${item.unit || ''}`.trim()
        : (item.specification || ''),
      measurement_type: item.measurement_type || 'pass_fail', min: item.min ?? null, max: item.max ?? null, unit: item.unit || null,
      result: s.result ?? '', actual_value: s.actual_value ?? '', notes: s.notes ?? '',
    };
  });
  const { checklist_items, ...rest } = r;
  return { ...rest, items };
}

/* ── quality plan for a stage / item / supplier ───────────────────────────── */
async function findPlan(companyId, stage, itemId, vendorId) {
  const { rows } = await pool.query(
    `SELECT ip.*, sp.name AS sampling_plan_name
       FROM quality_inspection_plans ip
       LEFT JOIN quality_sampling_plans sp ON sp.id = ip.sampling_plan_id
      WHERE ip.active AND ip.company_id = $1 AND ip.stage = $2
        AND (ip.item_id IS NULL OR ip.item_id = $3) AND (ip.vendor_id IS NULL OR ip.vendor_id = $4)
      ORDER BY (ip.item_id IS NOT NULL)::int + (ip.vendor_id IS NOT NULL)::int DESC, ip.id DESC LIMIT 1`,
    [companyId, stage, itemId || null, vendorId || null]).catch(() => ({ rows: [] }));
  return rows[0] || null;
}

async function loadSamplingPlan(id, companyId) {
  if (!id) return null;
  const { rows } = await pool.query(
    `SELECT * FROM quality_sampling_plans WHERE id = $1 AND (company_id IS NULL OR company_id = $2)`, [id, companyId]);
  return rows[0] || null;
}

/** Checklist + sampling plan + sample size for what the inspector picked. */
async function suggest(companyId, { stage, item_id, vendor_id, lot_qty }) {
  const plan = await findPlan(companyId, stage, item_id, vendor_id);
  const settings = await getSettings(companyId);
  const samplingPlanId = plan?.sampling_plan_id || settings.default_sampling_plan_id || null;
  const samplingPlan = await loadSamplingPlan(samplingPlanId, companyId);
  const sample = resolveSample(samplingPlan, lot_qty);
  return {
    inspection_plan_id: plan?.id ?? null, mandatory: plan?.mandatory ?? false,
    checklist_id: plan?.checklist_id ?? null,
    sampling_plan_id: samplingPlan?.id ?? null, sampling_plan_name: samplingPlan?.name ?? null,
    sample_qty: sample?.sample ?? null, accept_number: sample?.accept ?? null, reject_number: sample?.reject ?? null,
  };
}

/* ── lookups for every picker on the Quality pages (one request) ──────────── */
router.get('/lookups', requirePermission('quality', 'view'), canView, async (req, res) => {
  const c = cid(req);
  const safe = (sql, p = [c]) => pool.query(sql, p).then(r => r.rows).catch(() => []);
  const [vendors, items, grns, pos, prodOrders, salesOrders, projects, employees, checklists, samplingPlans, instruments, ncrs] = await Promise.all([
    safe(`SELECT id, vendor_name, vendor_code, city FROM vendors WHERE ($1::int IS NULL OR company_id = $1) AND deleted_at IS NULL ORDER BY vendor_name`),
    safe(`SELECT id, item_code, item_name, unit_of_measure FROM inventory_items WHERE ($1::int IS NULL OR company_id = $1) AND COALESCE(is_active, true) ORDER BY item_name LIMIT 3000`),
    safe(`SELECT g.id, g.grn_number, g.received_date, g.quality_status, g.po_id, po.po_number, po.supplier_id AS vendor_id, v.vendor_name,
                 (SELECT json_agg(json_build_object('item_id', gi.item_id, 'item_name', ii.item_name, 'qty', gi.quantity_received, 'batch_number', gi.batch_number))
                    FROM grn_items gi LEFT JOIN inventory_items ii ON ii.id = gi.item_id WHERE gi.grn_id = g.id) AS lines
            FROM goods_receipt_notes g
            LEFT JOIN purchase_orders po ON po.id = g.po_id
            LEFT JOIN vendors v ON v.id = po.supplier_id
           WHERE ($1::int IS NULL OR g.company_id = $1) AND g.deleted_at IS NULL
           ORDER BY g.id DESC LIMIT 500`),
    safe(`SELECT po.id, po.po_number, po.supplier_id AS vendor_id, v.vendor_name, po.status
            FROM purchase_orders po LEFT JOIN vendors v ON v.id = po.supplier_id
           WHERE ($1::int IS NULL OR po.company_id = $1) ORDER BY po.id DESC LIMIT 500`),
    safe(`SELECT id, production_order_no, product_name, product_id AS item_id, quantity_planned AS quantity, status, project_id, sales_order_id
            FROM production_orders WHERE ($1::int IS NULL OR company_id = $1) AND COALESCE(status,'') <> 'cancelled'
           ORDER BY id DESC LIMIT 500`),
    safe(`SELECT id, order_number FROM sales_orders WHERE ($1::int IS NULL OR company_id = $1) ORDER BY id DESC LIMIT 500`),
    safe(`SELECT id, COALESCE(project_code, project_number, '') AS project_code, project_name, customer_name
            FROM projects WHERE ($1::int IS NULL OR company_id = $1) AND deleted_at IS NULL ORDER BY id DESC LIMIT 500`),
    safe(`SELECT id, name, department FROM employees WHERE ($1::int IS NULL OR company_id = $1) AND status = 'Active' ORDER BY name`),
    safe(`SELECT id, name, type, items, active FROM inspection_checklists WHERE (company_id IS NULL OR $1::int IS NULL OR company_id = $1) AND active ORDER BY name`),
    safe(`SELECT * FROM quality_sampling_plans WHERE (company_id IS NULL OR $1::int IS NULL OR company_id = $1) AND active ORDER BY company_id NULLS FIRST, name`),
    safe(`SELECT id, equipment_id, name, calibration_status, next_calibration_date FROM calibration_equipment
           WHERE ($1::int IS NULL OR company_id = $1) AND deleted_at IS NULL AND status = 'active' ORDER BY name`),
    safe(`SELECT id, ncr_number, title, status, severity, vendor_id FROM ncr_reports
           WHERE ($1::int IS NULL OR company_id = $1) ORDER BY id DESC LIMIT 500`),
  ]);
  res.json({ success: true, vendors, items, grns, purchase_orders: pos, production_orders: prodOrders,
    sales_orders: salesOrders, projects, employees, checklists, sampling_plans: samplingPlans, instruments, ncrs });
});

/* ── suggestion: checklist + sample size from the quality plan ────────────── */
router.get('/inspect/suggest', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const stage = normStage(req.query.stage);
    if (!stage) return res.status(400).json({ success: false, error: 'stage is required (SUPPLIER, IQC, IPQC or FQC)' });
    res.json({ success: true, data: await suggest(cid(req), { ...req.query, stage }) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── metrics: ratio, rejection %, PPM, lot acceptance — by stage & supplier ─ */
router.get('/inspect/metrics', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const c = cid(req);
    const { from, to, vendor_id } = req.query;
    const params = [c, from || null, to || null, vendor_id || null];
    const where = `r.deleted_at IS NULL AND r.status = 'completed' AND ($1::int IS NULL OR r.company_id = $1)
      AND ($2::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) >= $2::date)
      AND ($3::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) < $3::date + INTERVAL '1 day')
      AND ($4::int IS NULL OR r.vendor_id = $4)`;
    const agg = `
      COUNT(*)::int                                                         AS lots,
      COUNT(*) FILTER (WHERE r.overall_result = 'pass')::int                AS lots_accepted,
      COUNT(*) FILTER (WHERE r.overall_result = 'conditional')::int         AS lots_conditional,
      COUNT(*) FILTER (WHERE r.overall_result = 'fail')::int                AS lots_rejected,
      COALESCE(SUM(r.lot_qty), 0)::float                                    AS lot_qty,
      COALESCE(SUM(COALESCE(r.sample_qty, r.lot_qty)), 0)::float            AS inspected_qty,
      COALESCE(SUM(r.rejected_qty), 0)::float                               AS rejected_qty,
      COALESCE(SUM(r.accepted_qty), 0)::float                               AS accepted_qty`;
    const [byStage, bySupplier, defects, trend, open] = await Promise.all([
      pool.query(`SELECT r.stage, ${agg} FROM inspection_reports r WHERE ${where} GROUP BY r.stage`, params),
      pool.query(`SELECT r.vendor_id, v.vendor_name, r.stage, ${agg}
                    FROM inspection_reports r JOIN vendors v ON v.id = r.vendor_id
                   WHERE ${where} AND r.stage IN ('SUPPLIER','IQC') GROUP BY r.vendor_id, v.vendor_name, r.stage`, params),
      pool.query(`SELECT COALESCE(NULLIF(TRIM(r.defect_type), ''), 'Not classified') AS defect_type,
                         COUNT(*)::int AS lots, COALESCE(SUM(r.rejected_qty), 0)::float AS qty
                    FROM inspection_reports r WHERE ${where} AND COALESCE(r.rejected_qty, 0) > 0
                   GROUP BY 1 ORDER BY qty DESC LIMIT 10`, params),
      pool.query(`SELECT to_char(date_trunc('month', COALESCE(r.completed_at, r.inspected_at)), 'YYYY-MM') AS month, r.stage, ${agg}
                    FROM inspection_reports r WHERE ${where} GROUP BY 1, 2 ORDER BY 1`, params),
      pool.query(`SELECT r.stage, COUNT(*)::int AS open FROM inspection_reports r
                   WHERE r.deleted_at IS NULL AND r.status IN ('pending','in-progress') AND ($1::int IS NULL OR r.company_id = $1)
                   GROUP BY r.stage`, [c]),
    ]);
    const openBy = Object.fromEntries(open.rows.map(r => [r.stage, r.open]));
    const ratios = (r) => ({
      ...r,
      inspection_ratio_pct: r.lot_qty > 0 ? +(r.inspected_qty * 100 / r.lot_qty).toFixed(2) : null,
      rejection_pct:        r.inspected_qty > 0 ? +(r.rejected_qty * 100 / r.inspected_qty).toFixed(2) : null,
      ppm:                  r.inspected_qty > 0 ? Math.round(r.rejected_qty * 1e6 / r.inspected_qty) : null,
      lot_acceptance_pct:   r.lots > 0 ? +((r.lots_accepted + r.lots_conditional) * 100 / r.lots).toFixed(1) : null,
      lot_failure_pct:      r.lots > 0 ? +(r.lots_rejected * 100 / r.lots).toFixed(1) : null,
    });
    const empty = { lots: 0, lots_accepted: 0, lots_conditional: 0, lots_rejected: 0, lot_qty: 0, inspected_qty: 0, rejected_qty: 0, accepted_qty: 0 };
    const stages = STAGES.map(s => ratios({ stage: s, label: STAGE_LABEL[s], open: openBy[s] || 0,
      ...empty, ...(byStage.rows.find(r => r.stage === s) || {}) }));

    // Supplier view: supplier-stage and incoming figures side by side, plus combined.
    const sup = new Map();
    for (const r of bySupplier.rows) {
      if (!sup.has(r.vendor_id)) sup.set(r.vendor_id, { vendor_id: r.vendor_id, vendor_name: r.vendor_name, SUPPLIER: ratios({ ...empty }), IQC: ratios({ ...empty }) });
      sup.get(r.vendor_id)[r.stage] = ratios(r);
    }
    const suppliers = [...sup.values()].map(s => {
      const comb = {};
      for (const k of Object.keys(empty)) comb[k] = (s.SUPPLIER[k] || 0) + (s.IQC[k] || 0);
      return { ...s, combined: ratios(comb) };
    }).sort((a, b) => (b.combined.rejection_pct ?? -1) - (a.combined.rejection_pct ?? -1));

    res.json({ success: true, data: { stages, suppliers, defects: defects.rows, trend: trend.rows.map(ratios) } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── list ─────────────────────────────────────────────────────────────────── */
router.get('/inspect', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { status, result, type, vendor_id, item_id, grn_id, production_order_id, reference_type, from, to, limit = 500, offset = 0 } = req.query;
    const stage = normStage(req.query.stage || type);
    const params = [cid(req)];
    let q = `${SELECT} WHERE r.deleted_at IS NULL AND ($1::int IS NULL OR r.company_id = $1)`;
    const add = (v, expr) => { params.push(v); q += ` AND ${expr.replace('?', `$${params.length}`)}`; };
    if (stage)               add(stage, 'r.stage = ?');
    if (status)              add(status, 'r.status = ?');
    if (result)              add(result, 'r.overall_result = ?');
    if (vendor_id)           add(vendor_id, 'r.vendor_id = ?');
    if (item_id)             add(item_id, 'r.item_id = ?');
    if (grn_id)              add(grn_id, 'r.grn_id = ?');
    if (production_order_id) add(production_order_id, 'r.production_order_id = ?');
    if (reference_type)      add(reference_type, 'r.reference_type = ?');
    if (from)                add(from, 'r.inspected_at >= ?::date');
    if (to)                  add(to, "r.inspected_at < ?::date + INTERVAL '1 day'");
    params.push(Math.min(parseInt(limit) || 500, 2000)); q += ` ORDER BY r.inspected_at DESC, r.id DESC LIMIT $${params.length}`;
    params.push(parseInt(offset) || 0); q += ` OFFSET $${params.length}`;
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows.map(({ checklist_items, ...r }) => r), total: rows.length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/inspect/:id', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const r = await loadOne(req.params.id, cid(req));
    if (!r) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, data: withItems(r) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── validation shared by create and update ───────────────────────────────── */
function checkQuantities(f) {
  const lot = num(f.lot_qty), sample = num(f.sample_qty), rej = num(f.rejected_qty), acc = num(f.accepted_qty);
  for (const [k, v] of Object.entries({ 'Lot quantity': lot, 'Sample quantity': sample, Defectives: rej, 'Accepted quantity': acc })) {
    if (v != null && v < 0) return `${k} cannot be negative.`;
  }
  if (lot != null && sample != null && sample > lot) return 'Sample quantity cannot be more than the lot quantity.';
  if (rej != null && sample != null && rej > sample) return 'Defectives cannot be more than the sample inspected.';
  if (rej != null && sample == null && lot != null && rej > lot) return 'Defectives cannot be more than the lot quantity.';
  if (acc != null && lot != null && acc > lot) return 'Accepted quantity cannot be more than the lot quantity.';
  return null;
}

async function instrumentBlocked(companyId, instrumentId) {
  if (!instrumentId) return null;
  const settings = await getSettings(companyId);
  if (!settings.calibration_overdue_blocks_inspection) return null;
  const { rows: [eq] } = await pool.query(
    `SELECT name, calibration_status, next_calibration_date FROM calibration_equipment WHERE id = $1`, [instrumentId]);
  if (!eq) return null;
  const overdue = ['overdue', 'expired'].includes(eq.calibration_status)
    || (eq.next_calibration_date && new Date(eq.next_calibration_date) < new Date(new Date().toDateString()));
  return overdue ? `${eq.name} is out of calibration (${eq.calibration_status}). Calibrate it or pick another instrument — Quality Settings blocks inspections with overdue instruments.` : null;
}

/** What a failed inspection sets off: hold, NCR, link. */
async function onFail(row, companyId, userName) {
  if (row.production_order_id) await holdProductionOrderOnQcFail('production_order', row.production_order_id);
  else if (row.reference_type) await holdProductionOrderOnQcFail(row.reference_type, row.reference_id);
  const settings = await getSettings(companyId);
  if (!settings.iqc_auto_ncr_on_fail || row.ncr_id) return null;
  const supplierSide = ['SUPPLIER', 'IQC'].includes(row.stage);
  const qty = row.rejected_qty != null
    ? ` ${Number(row.rejected_qty)} defective of ${Number(row.sample_qty ?? row.lot_qty ?? 0)} inspected (lot ${Number(row.lot_qty ?? 0)}).` : '';
  const ncr = await raiseNcr({
    company_id: companyId,
    title: `Auto NCR — ${STAGE_LABEL[row.stage] || 'Inspection'} failed (${row.inspection_no || `#${row.id}`})`,
    description: `${STAGE_LABEL[row.stage] || 'Inspection'} ${row.inspection_no || ''} rejected the lot.${qty}${row.defect_type ? ` Defect: ${row.defect_type}.` : ''} ${row.remarks || ''}`.trim(),
    detected_by: row.inspector_name || userName,
    reference_type: row.production_order_id ? 'production_order' : (row.reference_type || (row.grn_id ? 'grn' : 'inspection')),
    reference_id: row.production_order_id || row.reference_id || row.grn_id || row.id,
    grn_id: row.grn_id, po_id: row.po_id, vendor_id: supplierSide ? row.vendor_id : null,
    source: supplierSide ? 'procurement' : 'production', type: supplierSide ? 'supplier' : 'process',
  });
  if (ncr) await pool.query('UPDATE inspection_reports SET ncr_id = $1 WHERE id = $2', [ncr.id, row.id]).catch(() => {});
  return ncr;
}

/** Legacy create-with-results: fail if any checklist step failed. */
function evaluateChecklist(items, results) {
  for (const item of items) {
    const result = results[item.step];
    if (item.measurement_type === 'pass_fail' && (result === false || result === 'fail')) return 'fail';
    if (item.measurement_type === 'numeric') {
      const val = parseFloat(result);
      if (!Number.isNaN(val) && item.min != null && val < item.min) return 'fail';
      if (!Number.isNaN(val) && item.max != null && val > item.max) return 'fail';
    }
  }
  for (const v of Object.values(results || {})) if (v === false || v === 'fail') return 'fail';
  return null;
}

/* ── create ───────────────────────────────────────────────────────────────── */
router.post('/inspect', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const b = req.body || {};
    const stage = normStage(b.stage) || 'IQC';
    const bad = checkQuantities(b);
    if (bad) return res.status(422).json({ success: false, error: bad });

    let checklist = null;
    if (b.checklist_id) {
      const c = await pool.query('SELECT * FROM inspection_checklists WHERE id = $1', [b.checklist_id]);
      checklist = c.rows[0];
      if (!checklist) return res.status(404).json({ success: false, error: 'Checklist not found' });
    }

    const refType = b.reference_type || (b.production_order_id ? 'production_order' : (b.grn_id ? 'grn' : null));
    const refId = b.reference_id || b.production_order_id || b.grn_id || null;
    const productionOrderId = b.production_order_id || (refType === 'production_order' ? refId : null);
    const fromGrn = await vendorOfGrn(b.grn_id);
    const poId = b.po_id || fromGrn?.po_id || null;
    const vendorId = b.vendor_id || fromGrn?.vendor_id || (await vendorOfPo(poId)) || null;
    if (stage === 'SUPPLIER' && !vendorId) return res.status(422).json({ success: false, error: 'A supplier inspection needs the supplier (or its purchase order).' });

    const blocked = await instrumentBlocked(companyId, b.instrument_id);
    if (blocked) return res.status(422).json({ success: false, code: 'INSTRUMENT_OUT_OF_CALIBRATION', error: blocked });

    // Sample size from the quality plan when the inspector did not type one.
    const sug = await suggest(companyId, { stage, item_id: b.item_id, vendor_id: vendorId, lot_qty: b.lot_qty });
    const samplingPlanId = b.sampling_plan_id || sug.sampling_plan_id || null;
    let sampleQty = num(b.sample_qty), acceptN = sug.accept_number, rejectN = sug.reject_number;
    if (b.sampling_plan_id && b.sampling_plan_id !== sug.sampling_plan_id) {
      const s = resolveSample(await loadSamplingPlan(b.sampling_plan_id, companyId), b.lot_qty);
      acceptN = s?.accept ?? null; rejectN = s?.reject ?? null;
      if (sampleQty == null) sampleQty = s?.sample ?? null;
    } else if (sampleQty == null) sampleQty = sug.sample_qty;

    const results = b.results && typeof b.results === 'object' ? b.results : {};
    const legacyFail = checklist ? evaluateChecklist(checklist.items || [], results) : null;
    const inspectorName = b.inspector_name
      || (b.inspector_id ? (await pool.query('SELECT name FROM employees WHERE id = $1', [b.inspector_id]).catch(() => ({ rows: [] }))).rows[0]?.name : null)
      || null;

    const { rows: [row] } = await pool.query(
      `INSERT INTO inspection_reports
         (checklist_id, reference_type, reference_id, grn_id, inspector_id, inspector_name, status, overall_result,
          results, remarks, company_id, stage, vendor_id, po_id, item_id, production_order_id, batch_number,
          lot_qty, sample_qty, rejected_qty, accepted_qty, defect_type, sampling_plan_id, accept_number, reject_number,
          instrument_id, inspection_location, planned_date, created_by, completed_at, inspected_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30, NOW())
       RETURNING *`,
      [checklist?.id || null, refType, refId, b.grn_id || null, b.inspector_id || null, inspectorName,
       legacyFail ? 'completed' : 'pending', legacyFail, JSON.stringify(results),
       b.remarks || b.notes || null, companyId, stage, vendorId, poId, b.item_id || null, productionOrderId || null,
       b.batch_number || b.reference_number || null, num(b.lot_qty), sampleQty, num(b.rejected_qty), num(b.accepted_qty),
       b.defect_type || null, samplingPlanId, acceptN, rejectN, b.instrument_id || null, b.inspection_location || null,
       b.planned_date || null, uid(req), legacyFail ? new Date() : null]);
    const inspectionNo = `${stage}-${new Date().getFullYear()}-${String(row.id).padStart(5, '0')}`;
    await pool.query('UPDATE inspection_reports SET inspection_no = $1 WHERE id = $2', [inspectionNo, row.id]);
    row.inspection_no = inspectionNo;
    logAudit({ userId: uid(req), module: 'quality', recordId: row.id, recordType: 'inspection_report', action: 'create', newData: { stage, inspection_no: inspectionNo }, req });

    let autoNcr = null;
    if (legacyFail === 'fail') autoNcr = await onFail(row, companyId, req.user?.name);
    if (row.grn_id) await rollupQualityStatus({ grn_id: row.grn_id });
    res.status(201).json({ success: true, data: { ...row, suggestion: sug }, auto_ncr: autoNcr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── update / record results / decide ─────────────────────────────────────── */
const EDITABLE = ['checklist_id', 'grn_id', 'po_id', 'vendor_id', 'item_id', 'production_order_id', 'batch_number',
  'lot_qty', 'sample_qty', 'rejected_qty', 'accepted_qty', 'defect_type', 'sampling_plan_id', 'instrument_id',
  'inspection_location', 'planned_date', 'inspector_id', 'inspector_name', 'remarks'];

router.put('/inspect/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('inspection_reports'), async (req, res) => {
  try {
    const companyId = cid(req);
    const before = await loadOne(req.params.id, companyId);
    if (!before) return res.status(404).json({ success: false, error: 'Not found' });
    const b = req.body || {};
    const overall = b.overall_result ?? b.decision;
    if (overall != null && !RESULTS.includes(overall)) return res.status(422).json({ success: false, error: `Result must be ${RESULTS.join(', ')}.` });
    if (b.status != null && !STATUSES.includes(b.status)) return res.status(422).json({ success: false, error: `Status must be ${STATUSES.join(', ')}.` });
    if (before.status === 'completed' && overall && overall !== before.overall_result && !b.reopen) {
      return res.status(409).json({ success: false, error: 'This inspection is already decided. Reopen it to change the result.' });
    }

    const merged = { ...before };
    for (const k of EDITABLE) if (b[k] !== undefined) merged[k] = b[k] === '' ? null : b[k];
    if (b.notes !== undefined && b.remarks === undefined) merged.remarks = b.notes;
    const bad = checkQuantities(merged);
    if (bad) return res.status(422).json({ success: false, error: bad });
    if (b.instrument_id && b.instrument_id !== before.instrument_id) {
      const blocked = await instrumentBlocked(companyId, b.instrument_id);
      if (blocked) return res.status(422).json({ success: false, code: 'INSTRUMENT_OUT_OF_CALIBRATION', error: blocked });
    }
    // Links follow each other: a GRN brings its PO and supplier; a PO its supplier.
    if (b.grn_id !== undefined && b.grn_id) {
      const g = await vendorOfGrn(b.grn_id);
      if (g) { merged.po_id = merged.po_id || g.po_id; merged.vendor_id = b.vendor_id || g.vendor_id || merged.vendor_id; }
    }
    if (b.po_id && !b.vendor_id) merged.vendor_id = (await vendorOfPo(b.po_id)) || merged.vendor_id;
    // Re-derive the sample plan when the lot or plan changed and no sample was typed.
    if ((b.lot_qty !== undefined || b.sampling_plan_id !== undefined) && merged.sampling_plan_id) {
      const s = resolveSample(await loadSamplingPlan(merged.sampling_plan_id, companyId), merged.lot_qty);
      if (s) { merged.accept_number = s.accept; merged.reject_number = s.reject; if (b.sample_qty === undefined) merged.sample_qty = s.sample; }
    }
    if (b.inspector_id && !b.inspector_name) {
      merged.inspector_name = (await pool.query('SELECT name FROM employees WHERE id = $1', [b.inspector_id]).catch(() => ({ rows: [] }))).rows[0]?.name || merged.inspector_name;
    }

    const results = before.results || {};
    if (Array.isArray(b.item_results)) {
      for (const r of b.item_results) results[r.item_id] = { result: r.result, actual_value: r.actual_value, notes: r.notes };
    }

    let status = b.status || before.status;
    let result = before.overall_result;
    if (b.reopen) { status = 'in-progress'; result = null; }
    if (overall) {
      result = overall; status = 'completed';
      // Accepted quantity defaults: accepted lot = lot − defectives; rejected lot = 0.
      if (b.accepted_qty === undefined && merged.lot_qty != null) {
        merged.accepted_qty = overall === 'fail' ? 0 : Math.max(0, Number(merged.lot_qty) - Number(merged.rejected_qty || 0));
      }
    } else if (status === 'pending' && Array.isArray(b.item_results) && b.item_results.length) status = 'in-progress';

    const { rows: [updated] } = await pool.query(
      `UPDATE inspection_reports SET
         checklist_id=$1, grn_id=$2, po_id=$3, vendor_id=$4, item_id=$5, production_order_id=$6, batch_number=$7,
         lot_qty=$8, sample_qty=$9, rejected_qty=$10, accepted_qty=$11, defect_type=$12, sampling_plan_id=$13,
         instrument_id=$14, inspection_location=$15, planned_date=$16, inspector_id=$17, inspector_name=$18, remarks=$19,
         accept_number=$20, reject_number=$21, results=$22, status=$23::varchar, overall_result=$24,
         completed_at = CASE WHEN $23::varchar = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
         reference_type = COALESCE(reference_type, CASE WHEN $6::int IS NOT NULL THEN 'production_order' END),
         reference_id   = COALESCE(reference_id, $6::int),
         updated_at = NOW()
       WHERE id = $25 RETURNING *`,
      [merged.checklist_id, merged.grn_id, merged.po_id, merged.vendor_id, merged.item_id, merged.production_order_id,
       merged.batch_number, num(merged.lot_qty), num(merged.sample_qty), num(merged.rejected_qty), num(merged.accepted_qty),
       merged.defect_type, merged.sampling_plan_id, merged.instrument_id, merged.inspection_location, merged.planned_date,
       merged.inspector_id, merged.inspector_name, merged.remarks, merged.accept_number, merged.reject_number,
       JSON.stringify(results), status, result, before.id]);

    let autoNcr = null;
    if (updated.overall_result === 'fail' && before.overall_result !== 'fail') autoNcr = await onFail(updated, companyId, req.user?.name);
    if (updated.grn_id || before.grn_id) await rollupQualityStatus({ grn_id: updated.grn_id || before.grn_id });
    if (updated.status === 'completed' && ['SUPPLIER', 'IQC'].includes(updated.stage)) refreshVendorScore(updated.vendor_id, companyId);
    logAudit({ userId: uid(req), module: 'quality', recordId: updated.id, recordType: 'inspection_report', action: overall ? 'decide' : 'update',
      oldData: { status: before.status, overall_result: before.overall_result }, newData: { status: updated.status, overall_result: updated.overall_result }, req });
    const fresh = await loadOne(updated.id, companyId);
    res.json({ success: true, data: withItems(fresh), auto_ncr: autoNcr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── delete (soft) — never a decided inspection: cancel it instead ───────── */
router.delete('/inspect/:id', requirePermission('quality', 'delete'), canManage, captureBefore('inspection_reports'), async (req, res) => {
  try {
    const before = await loadOne(req.params.id, cid(req));
    if (!before) return res.status(404).json({ success: false, error: 'Not found' });
    if (before.status === 'completed') {
      return res.status(409).json({ success: false, error: 'A decided inspection is quality evidence and cannot be deleted. Set it to cancelled instead.' });
    }
    await pool.query('UPDATE inspection_reports SET deleted_at = NOW() WHERE id = $1', [before.id]);
    if (before.grn_id) await rollupQualityStatus({ grn_id: before.grn_id });
    logAudit({ userId: uid(req), module: 'quality', recordId: before.id, recordType: 'inspection_report', action: 'delete', req });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

export default router;
