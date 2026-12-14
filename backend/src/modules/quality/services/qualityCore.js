/**
 * qualityCore.js — rules every Quality route shares (12 Dec 26 fix-all).
 *
 *  - the four inspection stages and the legacy names they replace
 *  - sampling-plan maths (lot quantity → sample size, accept / reject numbers)
 *  - quality_settings with defaults
 *  - auto-NCR on a failure, production hold on an in-process / final failure
 *  - calibration status that follows the calendar
 *  - refreshing a supplier's scorecard after an inspection
 */
import pool from '../../../config/db.js';
import vendorHealth from '../../procurement/services/vendorHealth.service.js';

export const STAGES = ['SUPPLIER', 'IQC', 'IPQC', 'FQC'];
export const STAGE_LABEL = {
  SUPPLIER: 'Supplier inspection', IQC: 'Incoming inspection',
  IPQC: 'In-process inspection', FQC: 'Final inspection',
};

/** Any spelling the app has used for a stage → one of STAGES (or null). */
export function normStage(s) {
  const v = String(s ?? '').trim().toLowerCase();
  if (!v) return null;
  if (['supplier', 'source', 'pre-dispatch', 'pdi_supplier'].includes(v)) return 'SUPPLIER';
  if (['iqc', 'incoming', 'inward'].includes(v)) return 'IQC';
  if (['ipqc', 'in-process', 'in_process', 'inprocess'].includes(v)) return 'IPQC';
  if (['fqc', 'final', 'pdi'].includes(v)) return 'FQC';
  return null;
}

export const DEFAULT_SETTINGS = {
  require_iqc_before_stock: true, iqc_auto_ncr_on_fail: true, iqc_sampling_plan: 'AQL2.5',
  default_sampling_plan_id: null, ncr_auto_number_prefix: 'NCR', ncr_approval_required: true,
  ncr_escalate_critical_mins: 60, ncr_containment_required: true, capa_default_due_days: 14,
  capa_verification_required: true, capa_auto_notify_assignee: true, capa_overdue_notify_days: 2,
  calibration_alert_days: 30, calibration_overdue_blocks_inspection: false,
  fat_customer_witness_req: false, fat_punch_point_closure_req: true, fat_dispatch_gate: true,
  sat_customer_signoff_req: true,
};

export async function getSettings(companyId, db = pool) {
  const { rows } = await db.query('SELECT * FROM quality_settings WHERE company_id = $1', [companyId])
    .catch(() => ({ rows: [] }));
  return { ...DEFAULT_SETTINGS, ...(rows[0] || {}) };
}

/**
 * Sample size and accept / reject numbers for a lot under a sampling plan.
 * A lot smaller than the planned sample is inspected in full.
 */
export function resolveSample(plan, lotQty) {
  const lot = Number(lotQty);
  if (!plan || !Number.isFinite(lot) || lot <= 0) return null;
  const cap = n => Math.max(1, Math.min(lot, Math.ceil(n)));
  switch (plan.method) {
    case 'full':
      return { sample: lot, accept: Number(plan.accept_number ?? 0), reject: Number(plan.accept_number ?? 0) + 1 };
    case 'percent':
      return { sample: cap(lot * Number(plan.sample_percent || 0) / 100), accept: Number(plan.accept_number ?? 0), reject: Number(plan.accept_number ?? 0) + 1 };
    case 'fixed':
      return { sample: cap(Number(plan.fixed_sample || 0)), accept: Number(plan.accept_number ?? 0), reject: Number(plan.accept_number ?? 0) + 1 };
    case 'aql': {
      const rules = Array.isArray(plan.rules) ? plan.rules : [];
      const r = rules.find(x => lot >= Number(x.lot_from) && (x.lot_to == null || lot <= Number(x.lot_to)))
        || (lot < Number(rules[0]?.lot_from ?? 0) ? rules[0] : null);
      if (!r) return null;
      return { sample: cap(Number(r.sample)), accept: Number(r.accept), reject: Number(r.reject ?? Number(r.accept) + 1) };
    }
    default: return null;
  }
}

/** The supplier a receipt came from (a GRN has no vendor_id; the PO does). */
export async function vendorOfGrn(grnId, db = pool) {
  if (!grnId) return null;
  const { rows } = await db.query(
    `SELECT po.supplier_id, po.id AS po_id FROM goods_receipt_notes g
       JOIN purchase_orders po ON po.id = g.po_id WHERE g.id = $1`, [grnId]).catch(() => ({ rows: [] }));
  return rows[0] ? { vendor_id: rows[0].supplier_id ?? null, po_id: rows[0].po_id ?? null } : null;
}

export async function vendorOfPo(poId, db = pool) {
  if (!poId) return null;
  const { rows } = await db.query('SELECT supplier_id FROM purchase_orders WHERE id = $1', [poId]).catch(() => ({ rows: [] }));
  return rows[0]?.supplier_id ?? null;
}

/** A failed check stops the batch: the parent production order goes on hold. */
export async function holdProductionOrderOnQcFail(referenceType, referenceId) {
  if (!referenceId) return;
  let poId = null;
  if (referenceType === 'production_order') poId = referenceId;
  else if (referenceType === 'production_operation') {
    const op = await pool.query('SELECT production_order_id FROM production_operations WHERE id=$1', [referenceId]).catch(() => ({ rows: [] }));
    poId = op.rows[0]?.production_order_id || null;
  }
  if (!poId) return;
  await pool.query(
    `UPDATE production_orders SET status='on_hold', updated_at=NOW() WHERE id=$1 AND status NOT IN ('completed','cancelled','on_hold')`,
    [poId]).catch(() => {});
}

export function ncrNumber(prefix) {
  return `${prefix || 'NCR'}-${new Date().getFullYear()}-${String(Date.now()).slice(-5)}`;
}

/** Insert an NCR; returns the row (or null if the insert failed). */
export async function raiseNcr(fields, db = pool) {
  const f = { severity: 'major', source: 'quality', type: 'general', ...fields };
  const settings = await getSettings(f.company_id, db);
  const { rows } = await db.query(
    `INSERT INTO ncr_reports (title, description, ncr_number, detected_by, reference_type, reference_id,
                              grn_id, po_id, vendor_id, project_id, severity, source, type, company_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [f.title, f.description || null, ncrNumber(settings.ncr_auto_number_prefix), f.detected_by || null,
     f.reference_type || null, f.reference_id || null, f.grn_id || null, f.po_id || null, f.vendor_id || null,
     f.project_id || null, f.severity, f.source, f.type, f.company_id]).catch(() => ({ rows: [] }));
  return rows[0] || null;
}

/**
 * Calibration status follows the calendar: past the next-due date is overdue,
 * inside the alert window is due, otherwise calibrated. A failed last
 * calibration (expired) stays expired until a passing record is added.
 */
export async function refreshCalibrationStatus(companyId) {
  await pool.query(
    `UPDATE calibration_equipment e SET calibration_status = s.next_status, updated_at = NOW()
       FROM (
         SELECT e2.id,
                CASE WHEN e2.calibration_status = 'expired' THEN 'expired'
                     WHEN e2.next_calibration_date IS NULL THEN 'due'
                     WHEN e2.next_calibration_date::date < CURRENT_DATE THEN 'overdue'
                     WHEN e2.next_calibration_date::date <= CURRENT_DATE + (COALESCE(qs.calibration_alert_days, 30) * INTERVAL '1 day') THEN 'due'
                     ELSE 'calibrated' END AS next_status
           FROM calibration_equipment e2
           LEFT JOIN quality_settings qs ON qs.company_id = e2.company_id
          WHERE e2.deleted_at IS NULL AND ($1::int IS NULL OR e2.company_id = $1)
       ) s
      WHERE e.id = s.id AND e.calibration_status IS DISTINCT FROM s.next_status`,
    [companyId]).catch(err => console.warn('[quality] calibration refresh failed:', err.message));
}

/** Recompute the supplier scorecard in the background (never blocks a save). */
export function refreshVendorScore(vendorId, companyId) {
  if (!vendorId) return;
  vendorHealth.computeAndSave(vendorId, companyId)
    .catch(err => console.warn(`[quality] scorecard refresh for vendor ${vendorId} failed:`, err.message));
}

export const num = v => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));

/**
 * Why an NCR cannot be closed yet, or null. ONE rule set for Quality → NCR
 * Management and Procurement's NCR close, so the two can never disagree:
 *   - every CAPA done (completed or verified), or VERIFIED when
 *     capa_verification_required is on;
 *   - approved for review first when ncr_approval_required is on.
 */
export async function ncrCloseBlocker(ncr, companyId, db = pool) {
  const s = await getSettings(companyId, db);
  if (s.ncr_approval_required && !ncr.approved_at) {
    return { code: 'APPROVAL_REQUIRED', error: 'Approve this NCR for review before closing it (Quality Settings → NCR approval required).' };
  }
  const done = s.capa_verification_required ? `('verified')` : `('completed','verified')`;
  const { rows: [c] } = await db.query(
    `SELECT COUNT(*)::int AS open FROM capa_actions WHERE ncr_id = $1 AND status NOT IN ${done}`, [ncr.id]);
  if (c.open > 0) {
    return { code: 'CAPA_OPEN', error: s.capa_verification_required
      ? `${c.open} CAPA(s) not yet verified — verify their effectiveness first (Quality → CAPA Management).`
      : `${c.open} CAPA(s) still open — close all CAPAs first (Quality → CAPA Management).` };
  }
  return null;
}
