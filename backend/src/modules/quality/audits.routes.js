// backend/src/modules/quality/audits.routes.js
//
// Quality assurance — audits (12 Dec 26 fix-all). Internal (ISO 9001 §9.2),
// supplier, process, product and customer audits, each with findings. A major
// or minor nonconformity can be raised as an NCR (which then carries its CAPA
// and closure rules). A failed supplier audit counts against the supplier's
// scorecard (procurement vendorHealth, risk events).
import { Router } from 'express';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { requirePermission, allowRoles } from '../../middlewares/auth.middleware.js';
import { raiseNcr, refreshVendorScore } from './services/qualityCore.js';

const router = Router();
const cid = (req) => req.scope?.company_id ?? null;
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;
const canView   = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager','production_engineer','design_engineer');
const canCreate = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager');
const canManage = allowRoles('admin','super_admin','manager','qc_manager','production_manager');
const fail = (res, status, error) => res.status(status).json({ success: false, error });

const TYPES = ['internal', 'supplier', 'process', 'product', 'customer'];
const STATUSES = ['planned', 'in_progress', 'completed', 'closed', 'cancelled'];
const RESULTS = ['pass', 'conditional', 'fail'];
const FINDING_TYPES = ['major_nc', 'minor_nc', 'observation', 'improvement'];

const SELECT = `
  SELECT a.*, v.vendor_name, e.name AS lead_auditor_name,
         (SELECT COUNT(*)::int FROM quality_audit_findings f WHERE f.audit_id = a.id) AS findings_total,
         (SELECT COUNT(*)::int FROM quality_audit_findings f WHERE f.audit_id = a.id AND f.status = 'open') AS findings_open,
         (SELECT COUNT(*)::int FROM quality_audit_findings f WHERE f.audit_id = a.id AND f.finding_type = 'major_nc') AS major_nc,
         (SELECT COUNT(*)::int FROM quality_audit_findings f WHERE f.audit_id = a.id AND f.finding_type = 'minor_nc') AS minor_nc
    FROM quality_audits a
    LEFT JOIN vendors v ON v.id = a.vendor_id
    LEFT JOIN employees e ON e.id = a.lead_auditor_id`;

async function loadAudit(id, companyId) {
  const { rows: [a] } = await pool.query(`${SELECT} WHERE a.id = $1 AND a.deleted_at IS NULL AND ($2::int IS NULL OR a.company_id = $2)`, [id, companyId]);
  return a || null;
}

router.get('/audits', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { audit_type, status, vendor_id, from, to } = req.query;
    const params = [cid(req)];
    let q = `${SELECT} WHERE a.deleted_at IS NULL AND ($1::int IS NULL OR a.company_id = $1)`;
    const add = (v, expr) => { params.push(v); q += ` AND ${expr.replace('?', `$${params.length}`)}`; };
    if (audit_type) add(audit_type, 'a.audit_type = ?');
    if (status)     add(status, 'a.status = ?');
    if (vendor_id)  add(vendor_id, 'a.vendor_id = ?');
    if (from)       add(from, 'COALESCE(a.actual_date, a.planned_date) >= ?::date');
    if (to)         add(to, 'COALESCE(a.actual_date, a.planned_date) <= ?::date');
    q += ' ORDER BY COALESCE(a.actual_date, a.planned_date) DESC NULLS LAST, a.id DESC';
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/audits/:id', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const a = await loadAudit(req.params.id, cid(req));
    if (!a) return fail(res, 404, 'Not found');
    const { rows: findings } = await pool.query(
      `SELECT f.*, e.name AS owner_name, n.ncr_number, n.status AS ncr_status
         FROM quality_audit_findings f
         LEFT JOIN employees e ON e.id = f.owner_id
         LEFT JOIN ncr_reports n ON n.id = f.ncr_id
        WHERE f.audit_id = $1 ORDER BY f.id`, [a.id]);
    res.json({ success: true, data: { ...a, findings } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

function cleanAudit(b, cur = {}) {
  const v = { ...cur, ...b };
  if (!TYPES.includes(v.audit_type)) return { error: `Audit type must be ${TYPES.join(', ')}.` };
  if (!String(v.title || '').trim()) return { error: 'Title is required.' };
  if (v.audit_type === 'supplier' && !v.vendor_id) return { error: 'A supplier audit needs the supplier.' };
  if (v.status && !STATUSES.includes(v.status)) return { error: `Status must be ${STATUSES.join(', ')}.` };
  if (v.result && !RESULTS.includes(v.result)) return { error: `Result must be ${RESULTS.join(', ')}.` };
  if (v.score !== '' && v.score != null && (Number(v.score) < 0 || Number(v.score) > 100 || Number.isNaN(Number(v.score)))) return { error: 'Score must be 0–100.' };
  if (['completed', 'closed'].includes(v.status) && !v.result) return { error: 'Record the audit result before completing it.' };
  return {
    audit_type: v.audit_type, title: String(v.title).trim(), vendor_id: v.vendor_id || null, department: v.department || null,
    standard_ref: v.standard_ref || null, scope: v.scope || null, lead_auditor_id: v.lead_auditor_id || null,
    auditors: v.auditors || null, planned_date: v.planned_date || null, actual_date: v.actual_date || null,
    status: v.status || 'planned', result: v.result || null, score: v.score === '' || v.score == null ? null : Number(v.score),
    summary: v.summary || null,
  };
}

router.post('/audits', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    if (companyId == null) return fail(res, 422, 'An audit belongs to a company.');
    const a = cleanAudit(req.body || {});
    if (a.error) return fail(res, 422, a.error);
    const { rows: [row] } = await pool.query(
      `INSERT INTO quality_audits (company_id, audit_type, title, vendor_id, department, standard_ref, scope, lead_auditor_id, auditors,
                                   planned_date, actual_date, status, result, score, summary, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [companyId, a.audit_type, a.title, a.vendor_id, a.department, a.standard_ref, a.scope, a.lead_auditor_id, a.auditors,
       a.planned_date, a.actual_date, a.status, a.result, a.score, a.summary, uid(req)]);
    await pool.query(`UPDATE quality_audits SET audit_no = 'QA-' || to_char(NOW(), 'YYYY') || '-' || LPAD(id::text, 4, '0') WHERE id = $1`, [row.id]);
    logAudit({ userId: uid(req), module: 'quality', recordId: row.id, recordType: 'quality_audit', action: 'create', newData: { title: a.title, audit_type: a.audit_type }, req });
    if (a.audit_type === 'supplier' && a.result) refreshVendorScore(a.vendor_id, companyId);
    res.status(201).json({ success: true, data: await loadAudit(row.id, companyId) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/audits/:id', requirePermission('quality', 'edit'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const cur = await loadAudit(req.params.id, companyId);
    if (!cur) return fail(res, 404, 'Not found');
    const a = cleanAudit(req.body || {}, cur);
    if (a.error) return fail(res, 422, a.error);
    if (a.status === 'closed' && cur.findings_open > 0) return fail(res, 409, `${cur.findings_open} finding(s) still open — close them before closing the audit.`);
    await pool.query(
      `UPDATE quality_audits SET audit_type=$1, title=$2, vendor_id=$3, department=$4, standard_ref=$5, scope=$6, lead_auditor_id=$7,
              auditors=$8, planned_date=$9, actual_date=$10, status=$11, result=$12, score=$13, summary=$14, updated_at=NOW()
        WHERE id=$15`,
      [a.audit_type, a.title, a.vendor_id, a.department, a.standard_ref, a.scope, a.lead_auditor_id, a.auditors,
       a.planned_date, a.actual_date, a.status, a.result, a.score, a.summary, cur.id]);
    if (a.audit_type === 'supplier') refreshVendorScore(a.vendor_id, companyId);
    res.json({ success: true, data: await loadAudit(cur.id, companyId) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/audits/:id', requirePermission('quality', 'delete'), canManage, async (req, res) => {
  try {
    const cur = await loadAudit(req.params.id, cid(req));
    if (!cur) return fail(res, 404, 'Not found');
    if (['completed', 'closed'].includes(cur.status)) return fail(res, 409, 'A completed audit is quality evidence and cannot be deleted. Cancel it instead.');
    await pool.query('UPDATE quality_audits SET deleted_at = NOW() WHERE id = $1', [cur.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── findings ─────────────────────────────────────────────────────────────── */
function cleanFinding(b, cur = {}) {
  const v = { ...cur, ...b };
  if (!FINDING_TYPES.includes(v.finding_type)) return { error: `Type must be ${FINDING_TYPES.join(', ')}.` };
  if (!String(v.description || '').trim()) return { error: 'Describe the finding.' };
  if (v.status && !['open', 'closed'].includes(v.status)) return { error: 'Status must be open or closed.' };
  return { finding_type: v.finding_type, clause: v.clause || null, description: String(v.description).trim(),
           owner_id: v.owner_id || null, due_date: v.due_date || null, status: v.status || 'open' };
}

router.post('/audits/:id/findings', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const cur = await loadAudit(req.params.id, cid(req));
    if (!cur) return fail(res, 404, 'Not found');
    const f = cleanFinding(req.body || {});
    if (f.error) return fail(res, 422, f.error);
    const { rows: [row] } = await pool.query(
      `INSERT INTO quality_audit_findings (audit_id, company_id, finding_type, clause, description, owner_id, due_date, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [cur.id, cur.company_id, f.finding_type, f.clause, f.description, f.owner_id, f.due_date, f.status, uid(req)]);
    res.status(201).json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function loadFinding(id, companyId) {
  const { rows: [f] } = await pool.query(
    `SELECT f.*, a.vendor_id, a.audit_type, a.audit_no, a.title AS audit_title FROM quality_audit_findings f
       JOIN quality_audits a ON a.id = f.audit_id
      WHERE f.id = $1 AND ($2::int IS NULL OR f.company_id = $2)`, [id, companyId]);
  return f || null;
}

router.put('/audit-findings/:id', requirePermission('quality', 'edit'), canCreate, async (req, res) => {
  try {
    const cur = await loadFinding(req.params.id, cid(req));
    if (!cur) return fail(res, 404, 'Not found');
    const f = cleanFinding(req.body || {}, cur);
    if (f.error) return fail(res, 422, f.error);
    if (f.status === 'closed' && cur.ncr_id) {
      const { rows: [n] } = await pool.query('SELECT status FROM ncr_reports WHERE id = $1', [cur.ncr_id]);
      if (n && n.status !== 'closed') return fail(res, 409, 'Its NCR is still open — close the NCR first.');
    }
    const { rows: [row] } = await pool.query(
      `UPDATE quality_audit_findings SET finding_type=$1, clause=$2, description=$3, owner_id=$4, due_date=$5, status=$6,
              closed_at = CASE WHEN $6 = 'closed' THEN COALESCE(closed_at, NOW()) ELSE NULL END, updated_at=NOW()
        WHERE id=$7 RETURNING *`,
      [f.finding_type, f.clause, f.description, f.owner_id, f.due_date, f.status, cur.id]);
    res.json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/audit-findings/:id', requirePermission('quality', 'delete'), canManage, async (req, res) => {
  try {
    const cur = await loadFinding(req.params.id, cid(req));
    if (!cur) return fail(res, 404, 'Not found');
    if (cur.ncr_id) return fail(res, 409, 'This finding has an NCR — it cannot be deleted.');
    await pool.query('DELETE FROM quality_audit_findings WHERE id = $1', [cur.id]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/audit-findings/:id/raise-ncr', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const cur = await loadFinding(req.params.id, companyId);
    if (!cur) return fail(res, 404, 'Not found');
    if (cur.ncr_id) return fail(res, 409, 'An NCR is already raised for this finding.');
    if (!['major_nc', 'minor_nc'].includes(cur.finding_type)) return fail(res, 422, 'Only a nonconformity (major or minor) is raised as an NCR.');
    const ncr = await raiseNcr({
      company_id: companyId,
      title: `Audit finding — ${cur.audit_no || cur.audit_title}${cur.clause ? ` (${cur.clause})` : ''}`,
      description: cur.description, detected_by: req.user?.name || null,
      reference_type: 'quality_audit', reference_id: cur.audit_id,
      vendor_id: cur.audit_type === 'supplier' ? cur.vendor_id : null,
      severity: cur.finding_type === 'major_nc' ? 'major' : 'minor',
      source: cur.audit_type === 'supplier' ? 'procurement' : 'quality', type: 'audit',
    });
    if (!ncr) return fail(res, 500, 'Could not raise the NCR.');
    await pool.query('UPDATE quality_audit_findings SET ncr_id = $1, updated_at = NOW() WHERE id = $2', [ncr.id, cur.id]);
    logAudit({ userId: uid(req), module: 'quality', recordId: cur.id, recordType: 'audit_finding', action: 'raise_ncr', newData: { ncr_number: ncr.ncr_number }, req });
    res.status(201).json({ success: true, data: ncr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

export default router;
