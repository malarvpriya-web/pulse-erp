// backend/src/modules/quality/planning.routes.js
//
// Quality planning (12 Dec 26 fix-all): what is inspected, how much of it, and
// against which checklist.
//   checklists       the steps an inspector works through (per stage)
//   sampling-plans   lot quantity → sample size + accept / reject numbers
//   inspection-plans item and/or supplier + stage → checklist + sampling plan
// (QC requirements for dispatch stay on /qc-requirements in quality.routes.js.)
import { Router } from 'express';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { requirePermission, allowRoles } from '../../middlewares/auth.middleware.js';
import { normStage, resolveSample } from './services/qualityCore.js';

const router = Router();
const cid = (req) => req.scope?.company_id ?? null;
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;
const canView   = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager','production_engineer','design_engineer');
const canManage = allowRoles('admin','super_admin','manager','qc_manager','production_manager');

const CHECKLIST_TYPES = ['SUPPLIER', 'IQC', 'IPQC', 'FQC', 'FAT', 'SAT'];
const fail = (res, status, error) => res.status(status).json({ success: false, error });

function cleanSteps(items) {
  if (!Array.isArray(items)) return null;
  const out = [];
  for (const [i, it] of items.entries()) {
    const criteria = String(it?.criteria ?? it?.description ?? '').trim();
    if (!criteria) continue;
    const type = it?.measurement_type === 'numeric' ? 'numeric' : 'pass_fail';
    const step = { step: i + 1, criteria, measurement_type: type };
    if (type === 'numeric') {
      step.min = it.min === '' || it.min == null ? null : Number(it.min);
      step.max = it.max === '' || it.max == null ? null : Number(it.max);
      step.unit = it.unit ? String(it.unit) : null;
      if ((step.min != null && Number.isNaN(step.min)) || (step.max != null && Number.isNaN(step.max))) return { error: `Step ${i + 1}: limits must be numbers.` };
      if (step.min != null && step.max != null && step.min > step.max) return { error: `Step ${i + 1}: minimum is above maximum.` };
    }
    out.push(step);
  }
  return out;
}

/* ── CHECKLISTS ───────────────────────────────────────────────────────────── */
router.get('/checklists', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { include_inactive } = req.query;
    const type = req.query.type ? (normStage(req.query.type) || String(req.query.type).toUpperCase()) : null;
    const params = [cid(req)];
    let q = `SELECT c.*, (SELECT COUNT(*)::int FROM inspection_reports r WHERE r.checklist_id = c.id AND r.deleted_at IS NULL) AS used_count
               FROM inspection_checklists c WHERE (c.company_id IS NULL OR $1::int IS NULL OR c.company_id = $1)`;
    if (!include_inactive) q += ' AND c.active';
    if (type) { params.push(type); q += ` AND c.type = $${params.length}`; }
    q += ' ORDER BY c.type, c.name';
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/checklists', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const { name, description } = req.body || {};
    const type = normStage(req.body?.type) || String(req.body?.type || '').toUpperCase();
    if (!name?.trim()) return fail(res, 422, 'Name is required.');
    if (!CHECKLIST_TYPES.includes(type)) return fail(res, 422, `Stage must be one of ${CHECKLIST_TYPES.join(', ')}.`);
    const steps = cleanSteps(req.body?.items || []);
    if (steps?.error) return fail(res, 422, steps.error);
    if (!steps.length) return fail(res, 422, 'Add at least one step.');
    const { rows: [row] } = await pool.query(
      `INSERT INTO inspection_checklists (name, type, items, description, company_id) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [name.trim(), type, JSON.stringify(steps), description || null, cid(req)]);
    logAudit({ userId: uid(req), module: 'quality', recordId: row.id, recordType: 'inspection_checklist', action: 'create', newData: { name: row.name, type }, req });
    res.status(201).json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/checklists/:id', requirePermission('quality', 'edit'), canManage, async (req, res) => {
  try {
    const { rows: [cur] } = await pool.query(
      `SELECT * FROM inspection_checklists WHERE id = $1 AND (company_id IS NULL OR $2::int IS NULL OR company_id = $2)`, [req.params.id, cid(req)]);
    if (!cur) return fail(res, 404, 'Not found');
    // Shared checklists serve every company: a change here would change theirs too.
    if (cur.company_id == null && cid(req) != null) return fail(res, 409, 'Standard checklists are shared by every company and cannot be edited. Copy it into a company checklist instead.');
    const b = req.body || {};
    const type = b.type !== undefined ? (normStage(b.type) || String(b.type).toUpperCase()) : cur.type;
    if (!CHECKLIST_TYPES.includes(type)) return fail(res, 422, `Stage must be one of ${CHECKLIST_TYPES.join(', ')}.`);
    let steps = cur.items;
    if (b.items !== undefined) {
      steps = cleanSteps(b.items);
      if (steps?.error) return fail(res, 422, steps.error);
      if (!steps.length) return fail(res, 422, 'Add at least one step.');
    }
    const { rows: [row] } = await pool.query(
      `UPDATE inspection_checklists SET name=$1, type=$2, items=$3, description=$4, active=$5, updated_at=NOW() WHERE id=$6 RETURNING *`,
      [b.name?.trim() || cur.name, type, JSON.stringify(steps), b.description !== undefined ? b.description : cur.description,
       b.active !== undefined ? !!b.active : cur.active, cur.id]);
    res.json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Retire (never delete): past inspections still point at the checklist.
router.delete('/checklists/:id', requirePermission('quality', 'delete'), canManage, async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE inspection_checklists SET active=false, updated_at=NOW()
        WHERE id=$1 AND ($2::int IS NULL OR company_id = $2) RETURNING id`, [req.params.id, cid(req)]);
    if (!row) return fail(res, 404, 'Not found (standard checklists cannot be retired)');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── SAMPLING PLANS ───────────────────────────────────────────────────────── */
const METHODS = ['aql', 'percent', 'fixed', 'full'];
function cleanPlan(b) {
  const method = b.method;
  if (!String(b.name || '').trim()) return { error: 'Name is required.' };
  if (!METHODS.includes(method)) return { error: `Method must be ${METHODS.join(', ')}.` };
  const p = {
    name: String(b.name).trim(), method, notes: b.notes || null,
    aql: b.aql === '' || b.aql == null ? null : Number(b.aql),
    inspection_level: b.inspection_level || null,
    sample_percent: b.sample_percent === '' || b.sample_percent == null ? null : Number(b.sample_percent),
    fixed_sample: b.fixed_sample === '' || b.fixed_sample == null ? null : parseInt(b.fixed_sample, 10),
    accept_number: b.accept_number === '' || b.accept_number == null ? 0 : parseInt(b.accept_number, 10),
    rules: [],
  };
  if (method === 'percent' && !(p.sample_percent > 0 && p.sample_percent <= 100)) return { error: 'Sample % must be between 0 and 100.' };
  if (method === 'fixed' && !(p.fixed_sample > 0)) return { error: 'Fixed sample size must be more than 0.' };
  if (p.accept_number < 0 || Number.isNaN(p.accept_number)) return { error: 'Accept number cannot be negative.' };
  if (method === 'aql') {
    const rules = Array.isArray(b.rules) ? b.rules : [];
    for (const [i, r] of rules.entries()) {
      const row = { lot_from: Number(r.lot_from), lot_to: r.lot_to === '' || r.lot_to == null ? null : Number(r.lot_to),
                    sample: Number(r.sample), accept: Number(r.accept), reject: r.reject === '' || r.reject == null ? Number(r.accept) + 1 : Number(r.reject) };
      if ([row.lot_from, row.sample, row.accept].some(n => !Number.isFinite(n) || n < 0)) return { error: `Row ${i + 1}: lot from, sample and accept must be numbers.` };
      if (row.lot_to != null && row.lot_to < row.lot_from) return { error: `Row ${i + 1}: lot "to" is below lot "from".` };
      if (row.reject <= row.accept) return { error: `Row ${i + 1}: reject number must be above the accept number.` };
      p.rules.push(row);
    }
    if (!p.rules.length) return { error: 'An AQL plan needs at least one lot-size row.' };
    p.rules.sort((a, b2) => a.lot_from - b2.lot_from);
  }
  return p;
}

router.get('/sampling-plans', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT sp.*, (sp.company_id IS NULL) AS is_standard,
              (SELECT COUNT(*)::int FROM quality_inspection_plans ip WHERE ip.sampling_plan_id = sp.id AND ip.active) AS plan_count
         FROM quality_sampling_plans sp
        WHERE (sp.company_id IS NULL OR $1::int IS NULL OR sp.company_id = $1) ${req.query.include_inactive ? '' : 'AND sp.active'}
        ORDER BY sp.company_id NULLS FIRST, sp.name`, [cid(req)]);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Preview: what sample a lot of N gets under this plan.
router.get('/sampling-plans/:id/preview', requirePermission('quality', 'view'), canView, async (req, res) => {
  const { rows: [p] } = await pool.query(`SELECT * FROM quality_sampling_plans WHERE id = $1 AND (company_id IS NULL OR $2::int IS NULL OR company_id = $2)`, [req.params.id, cid(req)]);
  if (!p) return fail(res, 404, 'Not found');
  res.json({ success: true, data: resolveSample(p, req.query.lot_qty) });
});

router.post('/sampling-plans', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const p = cleanPlan(req.body || {});
    if (p.error) return fail(res, 422, p.error);
    const { rows: [row] } = await pool.query(
      `INSERT INTO quality_sampling_plans (company_id, name, method, aql, inspection_level, sample_percent, fixed_sample, accept_number, rules, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [cid(req), p.name, p.method, p.aql, p.inspection_level, p.sample_percent, p.fixed_sample, p.accept_number, JSON.stringify(p.rules), p.notes, uid(req)]);
    res.status(201).json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/sampling-plans/:id', requirePermission('quality', 'edit'), canManage, async (req, res) => {
  try {
    const { rows: [cur] } = await pool.query(`SELECT * FROM quality_sampling_plans WHERE id = $1`, [req.params.id]);
    if (!cur || (cur.company_id != null && cid(req) != null && cur.company_id !== cid(req))) return fail(res, 404, 'Not found');
    if (cur.company_id == null) return fail(res, 409, 'Standard plans are shared reference data and cannot be edited. Copy it into a new plan instead.');
    const p = cleanPlan({ ...cur, ...req.body });
    if (p.error) return fail(res, 422, p.error);
    const { rows: [row] } = await pool.query(
      `UPDATE quality_sampling_plans SET name=$1, method=$2, aql=$3, inspection_level=$4, sample_percent=$5, fixed_sample=$6,
              accept_number=$7, rules=$8, notes=$9, active=$10, updated_at=NOW() WHERE id=$11 RETURNING *`,
      [p.name, p.method, p.aql, p.inspection_level, p.sample_percent, p.fixed_sample, p.accept_number, JSON.stringify(p.rules), p.notes,
       req.body?.active !== undefined ? !!req.body.active : cur.active, cur.id]);
    res.json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/sampling-plans/:id', requirePermission('quality', 'delete'), canManage, async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE quality_sampling_plans SET active=false, updated_at=NOW()
        WHERE id=$1 AND company_id IS NOT NULL AND ($2::int IS NULL OR company_id = $2) RETURNING id`, [req.params.id, cid(req)]);
    if (!row) return fail(res, 404, 'Not found (standard plans cannot be retired).');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── INSPECTION PLANS ─────────────────────────────────────────────────────── */
const PLAN_SELECT = `
  SELECT ip.*, ii.item_name, ii.item_code, v.vendor_name, c.name AS checklist_name, sp.name AS sampling_plan_name
    FROM quality_inspection_plans ip
    LEFT JOIN inventory_items ii ON ii.id = ip.item_id
    LEFT JOIN vendors v ON v.id = ip.vendor_id
    LEFT JOIN inspection_checklists c ON c.id = ip.checklist_id
    LEFT JOIN quality_sampling_plans sp ON sp.id = ip.sampling_plan_id`;

router.get('/inspection-plans', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `${PLAN_SELECT} WHERE ($1::int IS NULL OR ip.company_id = $1) ${req.query.include_inactive ? '' : 'AND ip.active'}
        ORDER BY ip.stage, ii.item_name NULLS FIRST, v.vendor_name NULLS FIRST`, [cid(req)]);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function cleanInspectionPlan(b, companyId) {
  const stage = normStage(b.stage);
  if (!stage) return { error: 'Stage must be Supplier, Incoming, In-process or Final.' };
  if (!b.checklist_id && !b.sampling_plan_id) return { error: 'Pick a checklist, a sampling plan, or both.' };
  if (b.item_id) {
    const { rows } = await pool.query(`SELECT 1 FROM inventory_items WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [b.item_id, companyId]);
    if (!rows.length) return { error: 'Item not found.' };
  }
  if (b.vendor_id) {
    const { rows } = await pool.query(`SELECT 1 FROM vendors WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [b.vendor_id, companyId]);
    if (!rows.length) return { error: 'Supplier not found.' };
  }
  return { stage, item_id: b.item_id || null, vendor_id: b.vendor_id || null, checklist_id: b.checklist_id || null,
           sampling_plan_id: b.sampling_plan_id || null, mandatory: b.mandatory !== false, notes: b.notes || null };
}

router.post('/inspection-plans', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const companyId = cid(req);
    if (companyId == null) return fail(res, 422, 'An inspection plan belongs to a company.');
    const p = await cleanInspectionPlan(req.body || {}, companyId);
    if (p.error) return fail(res, 422, p.error);
    const { rows: [row] } = await pool.query(
      `INSERT INTO quality_inspection_plans (company_id, stage, item_id, vendor_id, checklist_id, sampling_plan_id, mandatory, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [companyId, p.stage, p.item_id, p.vendor_id, p.checklist_id, p.sampling_plan_id, p.mandatory, p.notes, uid(req)]);
    const { rows: [full] } = await pool.query(`${PLAN_SELECT} WHERE ip.id = $1`, [row.id]);
    res.status(201).json({ success: true, data: full });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/inspection-plans/:id', requirePermission('quality', 'edit'), canManage, async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows: [cur] } = await pool.query(`SELECT * FROM quality_inspection_plans WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [req.params.id, companyId]);
    if (!cur) return fail(res, 404, 'Not found');
    const p = await cleanInspectionPlan({ ...cur, ...req.body }, companyId);
    if (p.error) return fail(res, 422, p.error);
    await pool.query(
      `UPDATE quality_inspection_plans SET stage=$1, item_id=$2, vendor_id=$3, checklist_id=$4, sampling_plan_id=$5, mandatory=$6, notes=$7,
              active=$8, updated_at=NOW() WHERE id=$9`,
      [p.stage, p.item_id, p.vendor_id, p.checklist_id, p.sampling_plan_id, p.mandatory, p.notes,
       req.body?.active !== undefined ? !!req.body.active : cur.active, cur.id]);
    const { rows: [full] } = await pool.query(`${PLAN_SELECT} WHERE ip.id = $1`, [cur.id]);
    res.json({ success: true, data: full });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/inspection-plans/:id', requirePermission('quality', 'delete'), canManage, async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE quality_inspection_plans SET active=false, updated_at=NOW() WHERE id=$1 AND ($2::int IS NULL OR company_id = $2) RETURNING id`,
      [req.params.id, cid(req)]);
    if (!row) return fail(res, 404, 'Not found');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

export default router;
