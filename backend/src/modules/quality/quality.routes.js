// backend/src/modules/quality/quality.routes.js
import { Router } from 'express';
import pool from '../../config/db.js';
import { logAudit } from '../../services/AuditService.js';
import { requirePermission, verifyToken, allowRoles } from '../../middlewares/auth.middleware.js';
import { resolveRange } from '../../shared/dashboardFilters.js';
import grnService from '../procurement/services/grn.service.js';
import { rollupQualityStatus } from './services/qualityRollup.service.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { toCsvObjects } from '../../shared/csv.js';
import { finalInspectionReadiness } from '../warehouse/pickListWorkflow.service.js';
import inspectionsRouter from './inspections.routes.js';
import planningRouter from './planning.routes.js';
import auditsRouter from './audits.routes.js';
import {
  getSettings, vendorOfGrn, holdProductionOrderOnQcFail, refreshCalibrationStatus, ncrCloseBlocker,
  normStage, STAGES, STAGE_LABEL,
} from './services/qualityCore.js';


const router = Router();
router.use(verifyToken);

const cid = (req) => req.scope?.company_id ?? null;
const uid = (req) => req.user?.userId ?? req.user?.id ?? null;

// Role guards — codes must match `roles.code` (see phase42_security_roles migration).
// qc_engineer can view/create, qc_manager can approve/close/delete; production_manager
// holds broad quality authority (VAEDAP) but no delete/settings; production_engineer and
// design_engineer are view-only on quality.
const canView   = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager','production_engineer','design_engineer');
const canCreate = allowRoles('admin','super_admin','manager','qc_manager','qc_engineer','production_manager');
const canManage = allowRoles('admin','super_admin','manager','qc_manager','production_manager');
const canAdmin  = allowRoles('admin','super_admin');

// Delegates to the shared writer, which additionally neutralises values a
// spreadsheet would EVALUATE as formulas (a leading = + - @). See shared/csv.js.
// This one always quoted every cell, so no `minimal` here — bytes unchanged.
const toCSV = (rows) => (rows.length ? toCsvObjects(rows) : '');

/* ── Seed default checklists including HVDC/STATCOM FAT templates ─────────── */
const seedData = async () => {
  try {
    const { rows } = await pool.query('SELECT COUNT(*) as n FROM inspection_checklists');
    if (parseInt(rows[0].n) > 0) return;
    await pool.query(`
      INSERT INTO inspection_checklists (name, type, items) VALUES
      ('Inward Raw Material Check','IQC','[
        {"step":1,"criteria":"Check packing condition","measurement_type":"pass_fail"},
        {"step":2,"criteria":"Verify quantity matches PO","measurement_type":"pass_fail"},
        {"step":3,"criteria":"Check certificate of conformity","measurement_type":"pass_fail"},
        {"step":4,"criteria":"Dimensional check (sample)","measurement_type":"numeric","min":9.8,"max":10.2,"unit":"mm"},
        {"step":5,"criteria":"Surface finish / visual defects","measurement_type":"pass_fail"}
      ]'),
      ('In-Process Weld Inspection','IPQC','[
        {"step":1,"criteria":"Pre-heat temperature","measurement_type":"numeric","min":150,"max":200,"unit":"C"},
        {"step":2,"criteria":"Weld bead continuity","measurement_type":"pass_fail"},
        {"step":3,"criteria":"Penetration check","measurement_type":"pass_fail"},
        {"step":4,"criteria":"Distortion check","measurement_type":"numeric","min":0,"max":2,"unit":"mm"}
      ]'),
      ('Final Assembly QC','FQC','[
        {"step":1,"criteria":"Functional test - power on","measurement_type":"pass_fail"},
        {"step":2,"criteria":"Dimensional verification","measurement_type":"pass_fail"},
        {"step":3,"criteria":"Label and marking check","measurement_type":"pass_fail"},
        {"step":4,"criteria":"Packaging integrity","measurement_type":"pass_fail"},
        {"step":5,"criteria":"Load test","measurement_type":"numeric","min":95,"max":105,"unit":"%"}
      ]'),
      ('HVDC Factory Acceptance Test','FAT','[
        {"step":1,"criteria":"Visual inspection - cabinet wiring","measurement_type":"pass_fail"},
        {"step":2,"criteria":"Insulation resistance test (>1 GOhm)","measurement_type":"numeric","min":1000,"max":null,"unit":"MOhm"},
        {"step":3,"criteria":"Hi-Pot test (2.5kV AC, 1 min)","measurement_type":"pass_fail"},
        {"step":4,"criteria":"No-load voltage","measurement_type":"numeric","min":99,"max":101,"unit":"% rated"},
        {"step":5,"criteria":"Full-load efficiency","measurement_type":"numeric","min":96,"max":null,"unit":"%"},
        {"step":6,"criteria":"THD measurement","measurement_type":"numeric","min":0,"max":5,"unit":"%"},
        {"step":7,"criteria":"Protection relay test","measurement_type":"pass_fail"},
        {"step":8,"criteria":"SCADA/Modbus communication","measurement_type":"pass_fail"},
        {"step":9,"criteria":"Temperature rise at full load","measurement_type":"numeric","min":0,"max":40,"unit":"C"},
        {"step":10,"criteria":"Emergency stop function","measurement_type":"pass_fail"}
      ]'),
      ('STATCOM Factory Acceptance Test','FAT','[
        {"step":1,"criteria":"Control board power-up","measurement_type":"pass_fail"},
        {"step":2,"criteria":"Reactive power output - rated","measurement_type":"numeric","min":98,"max":102,"unit":"% rated"},
        {"step":3,"criteria":"Response time (0-100% step)","measurement_type":"numeric","min":0,"max":20,"unit":"ms"},
        {"step":4,"criteria":"Harmonic compensation verify","measurement_type":"pass_fail"},
        {"step":5,"criteria":"IGBT gate drive check","measurement_type":"pass_fail"},
        {"step":6,"criteria":"Protection: OC/OV/UV","measurement_type":"pass_fail"},
        {"step":7,"criteria":"Fan/cooling system","measurement_type":"pass_fail"},
        {"step":8,"criteria":"Communication interface","measurement_type":"pass_fail"}
      ]')
    `);
  } catch (err) { console.warn('[quality] seed failed:', err.message); }
};

/**
 * ⚠ IMPORTING THIS ROUTER USED TO WRITE TO THE DATABASE TWO SECONDS LATER.
 *
 * `setTimeout(seedData, 2000)` sat at module scope, so merely importing the
 * module — from the server, from a script, from a test — scheduled an INSERT
 * against whatever database was configured, with nothing awaiting it and nobody
 * having asked for it.
 *
 * Under vitest that is worse than untidy. A worker that finishes its file in
 * under two seconds tears down its pool, the timer then fires into the closed
 * pool, and the rejection lands during teardown: the FORK EXITS. Vitest reports
 * "Worker exited unexpectedly" with no stack and no test name, and the entire
 * file that shared that worker vanishes from the run — 27 tests neither passed
 * nor failed, while the summary still said "54 passed". Reproduced at roughly
 * 1 run in 6, and it names an innocent file every time.
 *
 * Two guards, both needed:
 *   - skipped entirely under test, where seeding a shared database from an
 *     import is never what a test wants;
 *   - `unref()` so the timer can never by itself hold a process open.
 */
if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
  setTimeout(seedData, 2000).unref();
}

/* ── Inspections (4 stages), planning and audits live in their own files ────
   (12 Dec 26). They share this router's prefix and verifyToken. */
router.use(inspectionsRouter);
router.use(planningRouter);
router.use(auditsRouter);


/* ── NCR — UNIFIED (source: quality|procurement|production|service) ──────── */
const NCR_SELECT = `
  SELECT n.*, e_app.name AS approver_name_resolved, v.vendor_name, g.grn_number, po.po_number, pj.project_name,
         (SELECT COUNT(*)::int FROM capa_actions WHERE ncr_id = n.id) AS capa_count,
         (SELECT COUNT(*)::int FROM capa_actions WHERE ncr_id = n.id AND status IN ('completed','verified')) AS capa_closed,
         (SELECT COUNT(*)::int FROM capa_actions WHERE ncr_id = n.id AND status = 'verified') AS capa_verified
    FROM ncr_reports n
    LEFT JOIN employees e_app ON e_app.id = n.approver_id
    LEFT JOIN vendors v ON v.id = n.vendor_id
    LEFT JOIN goods_receipt_notes g ON g.id = n.grn_id
    LEFT JOIN purchase_orders po ON po.id = n.po_id
    LEFT JOIN projects pj ON pj.id = n.project_id`;
const withDaysOpen = r => ({ ...r, days_open: r.status !== 'closed' ? Math.floor((Date.now() - new Date(r.detected_at || r.created_at)) / 86400000) : null });
const NCR_SEVERITIES = ['critical', 'major', 'minor'];
const NCR_SOURCES = ['quality', 'procurement', 'production', 'service'];
const NCR_DISPOSITIONS = ['use-as-is', 'rework', 'return-to-vendor', 'scrap', 're-inspect'];

async function loadNcr(id, companyId) {
  const { rows } = await pool.query(`${NCR_SELECT} WHERE n.id = $1 AND ($2::int IS NULL OR n.company_id = $2)`, [id, companyId]);
  return rows[0] || null;
}

router.get('/ncr', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { status, severity, source, vendor_id, type, from, to, q: text, limit = 500, offset = 0, export: doExport } = req.query;
    const params = [cid(req)];
    let q = `${NCR_SELECT} WHERE ($1::int IS NULL OR n.company_id = $1)`;
    const add = (v, expr) => { params.push(v); q += ` AND ${expr.replaceAll('?', `$${params.length}`)}`; };
    if (status)    add(status, 'n.status = ?');
    if (severity)  add(severity, 'n.severity = ?');
    if (source)    add(source, 'n.source = ?');
    if (type)      add(type, 'n.type = ?');
    if (vendor_id) add(vendor_id, 'n.vendor_id = ?');
    if (from)      add(from, 'n.created_at >= ?::date');
    if (to)        add(to, "n.created_at < ?::date + INTERVAL '1 day'");
    if (text)      add(`%${text}%`, '(n.ncr_number ILIKE ? OR n.title ILIKE ? OR n.description ILIKE ?)');
    q += ' ORDER BY n.created_at DESC';
    if (!doExport) {
      params.push(Math.min(parseInt(limit) || 500, 2000)); q += ` LIMIT $${params.length}`;
      params.push(parseInt(offset) || 0); q += ` OFFSET $${params.length}`;
    }
    const { rows } = await pool.query(q, params);
    const data = rows.map(withDaysOpen);
    if (doExport === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="ncr_report.csv"');
      return res.send(toCSV(data.map(r => ({
        ncr_number: r.ncr_number, title: r.title, severity: r.severity, status: r.status, source: r.source, type: r.type,
        supplier: r.vendor_name, grn: r.grn_number, po: r.po_number, project: r.project_name, defect_type: r.defect_type,
        quantity_rejected: r.quantity_rejected, detected_by: r.detected_by, raised_on: r.created_at, days_open: r.days_open,
        containment_action: r.containment_action, root_cause: r.root_cause, disposition: r.disposition,
        capas: r.capa_count, capas_done: r.capa_closed, approved_by: r.approved_by_name, resolved_at: r.resolved_at,
      }))));
    }
    res.json({ success: true, data, total: data.length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/ncr/:id', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const n = await loadNcr(req.params.id, cid(req));
    if (!n) return res.status(404).json({ success: false, error: 'Not found' });
    const { rows: capas } = await pool.query(
      `SELECT a.*, e.name AS employee_name, ev.name AS verifier_name FROM capa_actions a
         LEFT JOIN employees e ON e.id = a.employee_id LEFT JOIN employees ev ON ev.id = a.verifier_id
        WHERE a.ncr_id = $1 ORDER BY a.created_at`, [n.id]);
    const { rows: inspections } = await pool.query(
      `SELECT id, inspection_no, stage, overall_result, lot_qty, sample_qty, rejected_qty FROM inspection_reports
        WHERE ncr_id = $1 AND deleted_at IS NULL`, [n.id]).catch(() => ({ rows: [] }));
    res.json({ success: true, data: { ...withDaysOpen(n), capas, inspections } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/ncr', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const {
      title, description, detected_by, reference_type, reference_id,
      severity = 'major', source = 'quality', grn_id, vendor_id, po_id,
      project_id, type = 'general', containment_action, defect_type, quantity_rejected,
    } = req.body;
    if (!title) return res.status(400).json({ success: false, error: 'title is required' });
    if (!NCR_SEVERITIES.includes(severity)) return res.status(422).json({ success: false, error: `Severity must be ${NCR_SEVERITIES.join(', ')}.` });
    if (!NCR_SOURCES.includes(source)) return res.status(422).json({ success: false, error: `Source must be ${NCR_SOURCES.join(', ')}.` });
    const companyId = cid(req);
    const settings = await getSettings(companyId);
    const prefix = settings.ncr_auto_number_prefix || 'NCR';
    const ncr_number = `${prefix}-${new Date().getFullYear()}-${String(Date.now()).slice(-5)}`;
    // A caller that named the receipt but not the supplier still gets attributed:
    // the order behind the GRN knows who shipped it. An explicit vendor_id wins.
    const src = vendor_id ? null : await vendorOfGrn(grn_id);
    const resolvedVendorId = vendor_id || src?.vendor_id || null;
    const { rows } = await pool.query(
      `INSERT INTO ncr_reports (title, description, ncr_number, detected_by, reference_type, reference_id, severity, source, grn_id, po_id, vendor_id, project_id, type, containment_action, defect_type, quantity_rejected, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [title, description, ncr_number, detected_by, reference_type, reference_id, severity, source, grn_id || null,
       po_id || src?.po_id || null, resolvedVendorId, project_id || null, type, containment_action || null,
       defect_type || null, quantity_rejected === '' || quantity_rejected == null ? null : Number(quantity_rejected), companyId]
    );
    logAudit({ userId: uid(req), module: 'quality', recordId: rows[0].id, recordType: 'ncr_report', action: 'create', newData: { ncr_number, title, severity, source }, req });
    // vendors.defect_rate is published by vendorHealth.computeAndSave() only (one
    // definition); the nightly recalc picks this NCR up.
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

const NCR_EDITABLE = ['title', 'description', 'severity', 'type', 'source', 'root_cause', 'disposition', 'containment_action',
  'vendor_id', 'grn_id', 'po_id', 'project_id', 'defect_type', 'quantity_rejected', 'detected_by'];
router.put('/ncr/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('ncr_reports'), async (req, res) => {
  try {
    const old = await loadNcr(req.params.id, cid(req));
    if (!old) return res.status(404).json({ success: false, error: 'Not found' });
    if (old.status === 'closed') return res.status(409).json({ success: false, error: 'A closed NCR cannot be edited.' });
    const b = req.body || {};
    if (b.status === 'closed') return res.status(409).json({ success: false, error: 'Use Close NCR — closing checks the disposition and CAPAs.' });
    if (b.status && !['open', 'under-review', 'resolved'].includes(b.status)) return res.status(422).json({ success: false, error: 'Status must be open, under-review or resolved.' });
    if (b.severity && !NCR_SEVERITIES.includes(b.severity)) return res.status(422).json({ success: false, error: `Severity must be ${NCR_SEVERITIES.join(', ')}.` });
    if (b.source && !NCR_SOURCES.includes(b.source)) return res.status(422).json({ success: false, error: `Source must be ${NCR_SOURCES.join(', ')}.` });
    if (b.disposition && !NCR_DISPOSITIONS.includes(b.disposition)) return res.status(422).json({ success: false, error: `Disposition must be ${NCR_DISPOSITIONS.join(', ')}.` });
    const sets = ['updated_at = NOW()']; const params = [];
    for (const k of NCR_EDITABLE) {
      if (b[k] === undefined) continue;
      params.push(b[k] === '' ? null : b[k]); sets.push(`${k} = $${params.length}`);
    }
    if (b.grn_id && b.vendor_id === undefined) {
      const src = await vendorOfGrn(b.grn_id);
      if (src?.vendor_id) { params.push(src.vendor_id); sets.push(`vendor_id = $${params.length}`); }
      if (src?.po_id && b.po_id === undefined) { params.push(src.po_id); sets.push(`po_id = $${params.length}`); }
    }
    if (b.status) { params.push(b.status); sets.push(`status = $${params.length}`); }
    params.push(old.id);
    await pool.query(`UPDATE ncr_reports SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    logAudit({ userId: uid(req), module: 'quality', recordId: old.id, recordType: 'ncr_report', action: 'update', oldData: { status: old.status }, newData: b, req });
    res.json({ success: true, data: withDaysOpen(await loadNcr(old.id, cid(req))) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// PATCH /ncr/:id/resolve — moves NCR to 'resolved' status
router.patch('/ncr/:id/resolve', requirePermission('quality', 'edit'), canCreate, captureBefore('ncr_reports'), async (req, res) => {
  try {
    const { resolution } = req.body;
    const { rows } = await pool.query(
      `UPDATE ncr_reports SET status='resolved', resolution=COALESCE($1,resolution),
       resolved_at=NOW(), updated_at=NOW() WHERE id=$2 AND ($3::int IS NULL OR company_id=$3) AND status <> 'closed' RETURNING *`,
      [resolution || null, req.params.id, cid(req)]
    );
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    logAudit({ userId: uid(req), module: 'quality', recordId: req.params.id, recordType: 'ncr_report', action: 'resolve', newData: { status: 'resolved', resolution }, req });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/ncr/:id/approve', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const companyId = cid(req);
    const ncr = await loadNcr(req.params.id, companyId);
    if (!ncr) return res.status(404).json({ success: false, error: 'Not found' });
    if (ncr.status === 'closed') return res.status(409).json({ success: false, error: 'This NCR is already closed.' });
    const { remarks, root_cause, containment_action } = req.body || {};
    const settings = await getSettings(companyId);
    const containment = containment_action ?? ncr.containment_action;
    if (settings.ncr_containment_required && ['major', 'critical'].includes(ncr.severity) && !String(containment || '').trim()) {
      return res.status(422).json({ success: false, code: 'CONTAINMENT_REQUIRED', error: 'Record the containment action before approving a major or critical NCR (Quality Settings).' });
    }
    const empRow = await pool.query('SELECT name FROM employees WHERE id = (SELECT employee_id FROM users WHERE id = $1)', [uid(req)]).catch(() => ({ rows: [] }));
    const approverName = empRow.rows[0]?.name || req.user?.name || req.user?.email || 'Unknown';
    const { rows } = await pool.query(
      `UPDATE ncr_reports SET status='under-review', approver_id=(SELECT employee_id FROM users WHERE id = $1), approved_at=NOW(), approved_by_name=$2,
       root_cause=COALESCE($3,root_cause), containment_action=COALESCE($4, containment_action), updated_at=NOW() WHERE id=$5 RETURNING *`,
      [uid(req), approverName, root_cause || remarks || null, containment_action || null, ncr.id]
    );
    logAudit({ userId: uid(req), module: 'quality', recordId: req.params.id, recordType: 'ncr_report', action: 'approve', newData: { approved_by: approverName }, req });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/ncr/:id/close', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const companyId = cid(req);
    const { disposition, root_cause } = req.body;
    if (!disposition) return res.status(400).json({ success: false, error: 'disposition required' });
    if (!NCR_DISPOSITIONS.includes(disposition)) return res.status(422).json({ success: false, error: `Disposition must be ${NCR_DISPOSITIONS.join(', ')}.` });
    const ncr = await loadNcr(req.params.id, companyId);
    if (!ncr) return res.status(404).json({ success: false, error: 'Not found' });
    if (ncr.status === 'closed') return res.status(409).json({ success: false, error: 'This NCR is already closed.' });
    const blocker = await ncrCloseBlocker(ncr, companyId);
    if (blocker) return res.status(400).json({ success: false, ...blocker });
    const { rows } = await pool.query(
      `UPDATE ncr_reports SET status='closed', disposition=$1, root_cause=COALESCE($2,root_cause), resolved_at=COALESCE(resolved_at, NOW()), updated_at=NOW() WHERE id=$3 RETURNING *`,
      [disposition, root_cause, ncr.id]
    );

    // 'use-as-is' means Quality is accepting the nonconforming material into
    // stock despite the failed test. grn.service.js's holdForIqc withheld this
    // GRN's accepted quantity from inventory_items.current_stock at receipt,
    // and rollupQualityStatus() only releases it when every test passes — a GRN
    // stuck at 'failed' had no other path to release. releaseGrnStock() is
    // idempotent (checks the stock_ledger's own grn reference).
    if (disposition === 'use-as-is' && rows[0].grn_id) {
      await grnService.releaseGrnStock(rows[0].grn_id);
    }

    logAudit({ userId: uid(req), module: 'quality', recordId: req.params.id, recordType: 'ncr_report', action: 'close', newData: { disposition }, req });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── CAPA — employee FK, verifier, company scope ─────────────────────────── */
const CAPA_SELECT = `
  SELECT a.*, n.title AS ncr_title, n.ncr_number, n.severity, n.status AS ncr_status,
         e.name AS employee_name, ev.name AS verifier_name, v.vendor_name
    FROM capa_actions a
    LEFT JOIN ncr_reports n ON n.id = a.ncr_id
    LEFT JOIN employees e ON e.id = a.employee_id
    LEFT JOIN employees ev ON ev.id = a.verifier_id
    LEFT JOIN vendors v ON v.id = COALESCE(a.vendor_id, n.vendor_id)`;
const CAPA_TYPES = ['corrective', 'preventive', 'improvement'];
const withOverdue = r => ({ ...r, overdue: !['completed', 'verified'].includes(r.status) && !!r.due_date && new Date(r.due_date) < new Date(new Date().toDateString()) });

async function loadCapa(id, companyId) {
  const { rows } = await pool.query(`${CAPA_SELECT} WHERE a.id = $1 AND ($2::int IS NULL OR a.company_id = $2)`, [id, companyId]);
  return rows[0] || null;
}

router.get('/capa', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { status, ncr_id, overdue, action_type, employee_id, q: text, export: doExport } = req.query;
    const params = [cid(req)];
    let q = `${CAPA_SELECT} WHERE ($1::int IS NULL OR a.company_id = $1)`;
    const add = (v, expr) => { params.push(v); q += ` AND ${expr.replaceAll('?', `$${params.length}`)}`; };
    if (status)      add(status, 'a.status = ?');
    if (ncr_id)      add(ncr_id, 'a.ncr_id = ?');
    if (action_type) add(action_type, 'a.action_type = ?');
    if (employee_id) add(employee_id, 'a.employee_id = ?');
    if (text)        add(`%${text}%`, '(a.description ILIKE ? OR n.ncr_number ILIKE ? OR a.capa_number ILIKE ?)');
    if (overdue === 'true') q += ` AND a.status NOT IN ('completed','verified') AND a.due_date < CURRENT_DATE`;
    q += ' ORDER BY a.due_date ASC NULLS LAST, a.id DESC';
    const { rows } = await pool.query(q, params);
    const data = rows.map(withOverdue);
    if (doExport === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="capa_report.csv"');
      return res.send(toCSV(data.map(r => ({
        capa_number: r.capa_number, ncr: r.ncr_number, type: r.action_type, description: r.description, root_cause: r.root_cause,
        action_plan: r.action_plan, assigned_to: r.employee_name || r.assigned_to, verifier: r.verifier_name, due_date: r.due_date,
        status: r.status, overdue: r.overdue ? 'yes' : 'no', completed_on: r.completion_date, verified_by: r.verified_by_name,
        effectiveness_rating: r.effectiveness_rating, supplier: r.vendor_name,
      }))));
    }
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/capa', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const { ncr_id, action_type = 'corrective', description, assigned_to, employee_id, verifier_id, due_date, root_cause, action_plan, verification_method } = req.body;
    if (!ncr_id || !description) return res.status(400).json({ success: false, error: 'ncr_id and description required' });
    if (!CAPA_TYPES.includes(action_type)) return res.status(422).json({ success: false, error: `Type must be ${CAPA_TYPES.join(', ')}.` });
    const companyId = cid(req);
    const ncr = await loadNcr(ncr_id, companyId);
    if (!ncr) return res.status(404).json({ success: false, error: 'NCR not found' });
    if (ncr.status === 'closed') return res.status(409).json({ success: false, error: 'That NCR is closed — raise a new NCR instead.' });
    const settings = await getSettings(companyId);
    const due = due_date || new Date(Date.now() + (Number(settings.capa_default_due_days) || 14) * 86400000).toISOString().slice(0, 10);
    const { rows } = await pool.query(
      `INSERT INTO capa_actions (ncr_id, action_type, description, assigned_to, employee_id, verifier_id, due_date, company_id, vendor_id, root_cause, action_plan, verification_method, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open') RETURNING *`,
      [ncr.id, action_type, description, assigned_to || null, employee_id || null, verifier_id || null, due, companyId,
       ncr.vendor_id || null, root_cause || null, action_plan || null, verification_method || null]
    );
    await pool.query(`UPDATE capa_actions SET capa_number = 'CAPA-' || to_char(NOW(), 'YYYY') || '-' || LPAD(id::text, 4, '0') WHERE id = $1 AND capa_number IS NULL`, [rows[0].id]);
    if (employee_id && settings.capa_auto_notify_assignee) {
      // The notification's user is the assignee's login, reached through users.employee_id.
      pool.query(
        `INSERT INTO notifications (user_id, notification_type, title, message, module_name, reference_id, link)
         SELECT u.id, 'task', 'CAPA Assigned', $2, 'quality', $3, '/CAPAManagement' FROM users u WHERE u.employee_id = $1 AND u.is_active`,
        [employee_id, `CAPA assigned for ${ncr.ncr_number}: ${String(description).slice(0, 100)} (due ${due})`, rows[0].id]
      ).catch(() => {});
    }
    logAudit({ userId: uid(req), module: 'quality', recordId: rows[0].id, recordType: 'capa_action', action: 'create', newData: { ncr_id: ncr.id, action_type }, req });
    res.status(201).json({ success: true, data: await loadCapa(rows[0].id, companyId) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

const CAPA_EDITABLE = ['action_type', 'description', 'employee_id', 'verifier_id', 'due_date', 'root_cause', 'action_plan', 'verification_method', 'assigned_to', 'completion_date', 'effectiveness_rating'];
router.put('/capa/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('capa_actions'), async (req, res) => {
  try {
    const companyId = cid(req);
    const cur = await loadCapa(req.params.id, companyId);
    if (!cur) return res.status(404).json({ success: false, error: 'Not found' });
    if (cur.status === 'verified') return res.status(409).json({ success: false, error: 'A verified CAPA is closed and cannot be edited.' });
    const b = req.body || {};
    if (b.status && !['open', 'in-progress', 'completed'].includes(b.status)) {
      return res.status(422).json({ success: false, error: b.status === 'verified' ? 'Use Verify to record effectiveness.' : 'Status must be open, in-progress or completed.' });
    }
    if (b.action_type && !CAPA_TYPES.includes(b.action_type)) return res.status(422).json({ success: false, error: `Type must be ${CAPA_TYPES.join(', ')}.` });
    const sets = ['updated_at = NOW()']; const params = [];
    for (const k of CAPA_EDITABLE) {
      if (b[k] === undefined) continue;
      params.push(b[k] === '' ? null : b[k]); sets.push(`${k} = $${params.length}`);
    }
    if (b.status) {
      params.push(b.status); sets.push(`status = $${params.length}`);
      if (b.status === 'completed' && b.completion_date === undefined) sets.push('completion_date = COALESCE(completion_date, CURRENT_DATE)');
      if (b.status !== 'completed') sets.push('completion_date = NULL');
    }
    params.push(cur.id);
    await pool.query(`UPDATE capa_actions SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    res.json({ success: true, data: withOverdue(await loadCapa(cur.id, companyId)) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/capa/:id', requirePermission('quality', 'delete'), canManage, captureBefore('capa_actions'), async (req, res) => {
  try {
    const cur = await loadCapa(req.params.id, cid(req));
    if (!cur) return res.status(404).json({ success: false, error: 'Not found' });
    if (['completed', 'verified'].includes(cur.status)) return res.status(409).json({ success: false, error: 'A completed CAPA is evidence for its NCR and cannot be deleted.' });
    await pool.query('DELETE FROM capa_actions WHERE id = $1', [cur.id]);
    logAudit({ userId: uid(req), module: 'quality', recordId: cur.id, recordType: 'capa_action', action: 'delete', req });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/capa/:id/verify', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const cur = await loadCapa(req.params.id, cid(req));
    if (!cur) return res.status(404).json({ success: false, error: 'Not found' });
    if (cur.status !== 'completed') return res.status(409).json({ success: false, error: 'Only a completed CAPA can be verified.' });
    const rating = Number(req.body?.effectiveness_rating);
    if (!(rating >= 1 && rating <= 5)) return res.status(422).json({ success: false, error: 'Rate effectiveness 1–5.' });
    const empRow = await pool.query('SELECT e.id, e.name FROM users u JOIN employees e ON e.id = u.employee_id WHERE u.id = $1', [uid(req)]).catch(() => ({ rows: [] }));
    const verifierName = empRow.rows[0]?.name || req.user?.name || req.user?.email || 'Unknown';
    const { rows } = await pool.query(
      `UPDATE capa_actions SET status='verified', verifier_id=COALESCE(verifier_id, $1), verified_at=NOW(), verified_by_name=$2,
       effectiveness_rating=$3, updated_at=NOW() WHERE id=$4 RETURNING *`,
      [empRow.rows[0]?.id || null, verifierName, rating, cur.id]
    );
    logAudit({ userId: uid(req), module: 'quality', recordId: req.params.id, recordType: 'capa_action', action: 'verify', newData: { verified_by: verifierName, effectiveness_rating: rating }, req });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── CALIBRATION EQUIPMENT (ISO 9001 §7.1.5) ────────────────────────────── */
// Status follows the calendar (qualityCore.refreshCalibrationStatus): overdue
// past the due date, due inside the alert window, expired after a failed
// calibration until a passing record is added.
const EQ_SELECT = `
  SELECT e.*, o.name AS owner_name_resolved,
         (e.next_calibration_date::date - CURRENT_DATE) AS days_left,
         (SELECT r.result FROM calibration_records r WHERE r.equipment_id = e.id ORDER BY r.calibration_date DESC, r.id DESC LIMIT 1) AS last_result,
         (SELECT COUNT(*)::int FROM calibration_records r WHERE r.equipment_id = e.id) AS record_count
    FROM calibration_equipment e LEFT JOIN employees o ON o.id = e.owner_id`;
const EQ_STATUSES = ['active', 'out_of_service', 'scrapped'];

router.get('/calibration/equipment', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    await refreshCalibrationStatus(companyId);
    const { status, calibration_status, department, category, due_within_days, export: doExport } = req.query;
    const params = [companyId];
    let q = `${EQ_SELECT} WHERE ($1::int IS NULL OR e.company_id=$1) AND e.deleted_at IS NULL`;
    if (calibration_status) { params.push(calibration_status); q += ` AND e.calibration_status=$${params.length}`; }
    if (status)     { params.push(status);     q += ` AND e.status=$${params.length}`; }
    if (department) { params.push(department); q += ` AND e.department=$${params.length}`; }
    if (category)   { params.push(category);   q += ` AND e.category=$${params.length}`; }
    if (due_within_days) {
      params.push(parseInt(due_within_days));
      q += ` AND e.next_calibration_date <= (CURRENT_DATE + ($${params.length} * INTERVAL '1 day'))`;
    }
    q += ' ORDER BY e.next_calibration_date ASC NULLS LAST';
    const { rows } = await pool.query(q, params);
    if (doExport === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="calibration_equipment.csv"');
      return res.send(toCSV(rows.map(r => ({
        equipment_id: r.equipment_id, name: r.name, category: r.category, make: r.make, model: r.model, serial_number: r.serial_number,
        location: r.location, department: r.department, range: [r.range_min, r.range_max].filter(v => v != null).join(' – '), unit: r.unit,
        accuracy_class: r.accuracy_class, frequency_days: r.calibration_frequency_days, last_calibrated: r.last_calibration_date,
        next_due: r.next_calibration_date, calibration_status: r.calibration_status, equipment_status: r.status,
        certificate_number: r.certificate_number, owner: r.owner_name_resolved,
      }))));
    }
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

function cleanEquipment(b) {
  const n = v => (v === '' || v == null ? null : Number(v));
  const out = {
    equipment_id: b.equipment_id != null ? String(b.equipment_id).trim() : undefined,
    name: b.name != null ? String(b.name).trim() : undefined,
    description: b.description, make: b.make ?? b.manufacturer, model: b.model, serial_number: b.serial_number,
    location: b.location, department: b.department, category: b.category,
    range_min: b.range_min !== undefined ? n(b.range_min) : undefined, range_max: b.range_max !== undefined ? n(b.range_max) : undefined,
    unit: b.unit, accuracy_class: b.accuracy_class,
    calibration_frequency_days: b.calibration_frequency_days !== undefined ? n(b.calibration_frequency_days) : undefined,
    next_calibration_date: b.next_calibration_date === '' ? null : b.next_calibration_date,
    status: b.status, owner_id: b.owner_id === '' ? null : b.owner_id, notes: b.notes,
  };
  if (out.calibration_frequency_days != null && !(out.calibration_frequency_days > 0)) return { error: 'Frequency must be more than 0 days.' };
  if (out.range_min != null && out.range_max != null && out.range_min > out.range_max) return { error: 'Range minimum is above the maximum.' };
  if (out.status && !EQ_STATUSES.includes(out.status)) return { error: `Equipment status must be ${EQ_STATUSES.join(', ')}.` };
  return out;
}

router.post('/calibration/equipment', requirePermission('quality', 'add'), canManage, async (req, res) => {
  try {
    const e = cleanEquipment(req.body || {});
    if (e.error) return res.status(422).json({ success: false, error: e.error });
    if (!e.name || !e.equipment_id) return res.status(400).json({ success: false, error: 'name and equipment_id required' });
    const companyId = cid(req);
    const { rows } = await pool.query(
      `INSERT INTO calibration_equipment (company_id, equipment_id, name, description, make, model, serial_number, location, department, category, range_min, range_max, unit, accuracy_class, calibration_frequency_days, owner_id, notes, calibration_status, next_calibration_date, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'due',$18,$19) RETURNING *`,
      [companyId, e.equipment_id, e.name, e.description || null, e.make || null, e.model || null, e.serial_number || null, e.location || null,
       e.department || null, e.category || null, e.range_min ?? null, e.range_max ?? null, e.unit || null, e.accuracy_class || null,
       e.calibration_frequency_days || 365, e.owner_id || null, e.notes || null, e.next_calibration_date || null, e.status || 'active']
    );
    await refreshCalibrationStatus(companyId);
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ success: false, error: 'That equipment ID is already registered.' });
    res.status(500).json({ success: false, error: e.message });
  }
});

router.put('/calibration/equipment/:id', requirePermission('quality', 'edit'), canManage, captureBefore('calibration_equipment'), async (req, res) => {
  try {
    const companyId = cid(req);
    const e = cleanEquipment(req.body || {});
    if (e.error) return res.status(422).json({ success: false, error: e.error });
    const sets = ['updated_at = NOW()']; const params = [];
    for (const [k, v] of Object.entries(e)) {
      if (v === undefined) continue;
      if ((k === 'name' || k === 'equipment_id') && !v) return res.status(422).json({ success: false, error: `${k === 'name' ? 'Name' : 'Equipment ID'} cannot be empty.` });
      params.push(v === '' ? null : v); sets.push(`${k} = $${params.length}`);
    }
    params.push(req.params.id, companyId);
    const { rows } = await pool.query(
      `UPDATE calibration_equipment SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND ($${params.length}::int IS NULL OR company_id = $${params.length}) AND deleted_at IS NULL RETURNING *`, params);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    await refreshCalibrationStatus(companyId);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/calibration/equipment/:id', requirePermission('quality', 'delete'), canManage, captureBefore('calibration_equipment'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'UPDATE calibration_equipment SET deleted_at=NOW() WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) AND deleted_at IS NULL RETURNING id', [req.params.id, cid(req)]);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── CALIBRATION RECORDS ─────────────────────────────────────────────────── */
router.get('/calibration/records', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { equipment_id, result } = req.query;
    const params = [cid(req)];
    let q = `SELECT r.*, e.name as equipment_name, e.equipment_id as equipment_code, e.serial_number, e.location, e.department
      FROM calibration_records r JOIN calibration_equipment e ON e.id = r.equipment_id WHERE ($1::int IS NULL OR r.company_id=$1)`;
    if (equipment_id) { params.push(equipment_id); q += ` AND r.equipment_id=$${params.length}`; }
    if (result)       { params.push(result);       q += ` AND r.result=$${params.length}`; }
    q += ' ORDER BY r.calibration_date DESC, r.id DESC';
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/calibration/records', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const { equipment_id, calibration_date, next_due_date, performed_by, performed_by_id, calibrating_lab, certificate_number, certificate_url, standard_used, traceability, result = 'pass', as_found_condition, as_left_condition, remarks } = req.body;
    if (!equipment_id || !calibration_date) return res.status(400).json({ success: false, error: 'equipment_id and calibration_date required' });
    if (!['pass', 'fail', 'conditional'].includes(result)) return res.status(422).json({ success: false, error: 'Result must be pass, fail or conditional.' });
    if (new Date(calibration_date) > new Date()) return res.status(422).json({ success: false, error: 'Calibration date cannot be in the future.' });
    const companyId = cid(req);
    const { rows: [eq] } = await pool.query(`SELECT * FROM calibration_equipment WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) AND deleted_at IS NULL`, [equipment_id, companyId]);
    if (!eq) return res.status(404).json({ success: false, error: 'Equipment not found' });
    // Next due defaults to calibration date + the instrument's frequency.
    const nextDue = next_due_date || new Date(new Date(calibration_date).getTime() + (Number(eq.calibration_frequency_days) || 365) * 86400000).toISOString().slice(0, 10);
    if (nextDue <= String(calibration_date).slice(0, 10)) return res.status(422).json({ success: false, error: 'Next due date must be after the calibration date.' });
    const { rows } = await pool.query(
      `INSERT INTO calibration_records (company_id, equipment_id, calibration_date, next_due_date, performed_by, performed_by_id, calibrating_lab, certificate_number, certificate_url, standard_used, traceability, result, as_found_condition, as_left_condition, remarks)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [companyId, eq.id, calibration_date, nextDue, performed_by || null, performed_by_id || null, calibrating_lab || null, certificate_number || null,
       certificate_url || null, standard_used || null, traceability || null, result, as_found_condition || null, as_left_condition || null, remarks || null]
    );
    const newStatus = result === 'fail' ? 'expired' : 'calibrated';
    await pool.query(
      'UPDATE calibration_equipment SET last_calibration_date=$1, next_calibration_date=$2, calibration_status=$3, certificate_number=COALESCE($4, certificate_number), updated_at=NOW() WHERE id=$5',
      [calibration_date, nextDue, newStatus, certificate_number || null, eq.id]
    );
    await refreshCalibrationStatus(companyId);
    logAudit({ userId: uid(req), module: 'quality', recordId: rows[0].id, recordType: 'calibration_record', action: 'create', newData: { equipment_id: eq.id, result, calibration_date }, req });
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/calibration/due-alerts', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    await refreshCalibrationStatus(companyId);
    const settings = await getSettings(companyId);
    const days = parseInt(req.query.days) || Number(settings.calibration_alert_days) || 30;
    const { rows } = await pool.query(
      `SELECT e.*, o.name as owner_name, (e.next_calibration_date::date - CURRENT_DATE) AS days_left
         FROM calibration_equipment e LEFT JOIN employees o ON o.id=e.owner_id
       WHERE ($1::int IS NULL OR e.company_id=$1) AND e.deleted_at IS NULL AND e.status='active'
       AND (e.calibration_status = 'expired' OR (e.next_calibration_date IS NOT NULL
       AND e.next_calibration_date <= (CURRENT_DATE + ($2 * INTERVAL '1 day'))))
       ORDER BY e.next_calibration_date ASC NULLS FIRST`,
      [companyId, days]
    );
    res.json({ success: true, data: rows, count: rows.length, days });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── PUNCH POINTS (FAT/SAT) ──────────────────────────────────────────────── */
const PUNCH_STATUSES = ['open', 'in_progress', 'closed', 'waived'];
const PUNCH_SEVERITIES = ['minor', 'major', 'critical'];
router.get('/punch-points', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { test_run_id, status } = req.query;
    const params = [cid(req)];
    let q = `SELECT p.*, e.name as assigned_name FROM punch_points p LEFT JOIN employees e ON e.id=p.assigned_to_id WHERE ($1::int IS NULL OR p.company_id=$1)`;
    if (test_run_id) { params.push(test_run_id); q += ` AND p.test_run_id=$${params.length}`; }
    if (status)      { params.push(status);      q += ` AND p.status=$${params.length}`; }
    q += ' ORDER BY p.created_at DESC';
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/punch-points', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const { test_run_id, description, raised_by, assigned_to, assigned_to_id, severity = 'minor', due_date } = req.body;
    if (!test_run_id || !description) return res.status(400).json({ success: false, error: 'test_run_id and description required' });
    if (!PUNCH_SEVERITIES.includes(severity)) return res.status(422).json({ success: false, error: `Severity must be ${PUNCH_SEVERITIES.join(', ')}.` });
    const companyId = cid(req);
    const { rows: [run] } = await pool.query(`SELECT id, company_id FROM test_runs WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) AND deleted_at IS NULL`, [test_run_id, companyId]);
    if (!run) return res.status(404).json({ success: false, error: 'Test run not found' });
    const assignee = assigned_to || (assigned_to_id ? (await pool.query('SELECT name FROM employees WHERE id=$1', [assigned_to_id]).catch(() => ({ rows: [] }))).rows[0]?.name : null);
    const { rows } = await pool.query(
      `INSERT INTO punch_points (test_run_id, company_id, description, raised_by, assigned_to, assigned_to_id, severity, due_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [run.id, run.company_id, description, raised_by || req.user?.name || null, assignee || null, assigned_to_id || null, severity, due_date || null]
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/punch-points/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('punch_points'), async (req, res) => {
  try {
    const b = req.body || {};
    if (b.status && !PUNCH_STATUSES.includes(b.status)) return res.status(422).json({ success: false, error: `Status must be ${PUNCH_STATUSES.join(', ')}.` });
    if (b.severity && !PUNCH_SEVERITIES.includes(b.severity)) return res.status(422).json({ success: false, error: `Severity must be ${PUNCH_SEVERITIES.join(', ')}.` });
    const sets = ['updated_at = NOW()']; const params = [];
    for (const k of ['status', 'remarks', 'description', 'severity', 'due_date', 'assigned_to', 'assigned_to_id']) {
      if (b[k] === undefined) continue;
      params.push(b[k] === '' ? null : b[k]); sets.push(`${k} = $${params.length}`);
    }
    if (b.status === 'closed' || b.status === 'waived') { params.push(uid(req)); sets.push(`closed_at = COALESCE(closed_at, NOW()), closed_by = $${params.length}`); }
    else if (b.status) sets.push('closed_at = NULL');
    params.push(req.params.id, cid(req));
    const { rows } = await pool.query(
      `UPDATE punch_points SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND ($${params.length}::int IS NULL OR company_id = $${params.length}) RETURNING *`, params);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── TEST RUNS (FAT / SAT) ───────────────────────────────────────────────── */
// test_runs is the ONE FAT/SAT record (12 Dec 26): the dispatch gate, the
// project lifecycle gates and the fat_trackers / sat_trackers views read it.
const RUN_SELECT = `
  SELECT tr.*, e.name AS created_by_name, po.production_order_no, pj.project_name,
         (SELECT COUNT(*)::int FROM punch_points p WHERE p.test_run_id = tr.id) AS punch_total,
         (SELECT COUNT(*)::int FROM punch_points p WHERE p.test_run_id = tr.id AND p.status NOT IN ('closed','waived')) AS punch_open,
         (SELECT COUNT(*)::int FROM test_run_measurements m WHERE m.test_run_id = tr.id) AS measurement_count
    FROM test_runs tr
    LEFT JOIN users u ON u.id = tr.created_by
    LEFT JOIN employees e ON e.id = u.employee_id
    LEFT JOIN production_orders po ON po.id = tr.production_order_id
    LEFT JOIN projects pj ON pj.id = tr.project_id`;

router.get('/test-runs', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { test_type, production_order_id, project_id, status, result, from, to, q: text, limit = 500 } = req.query;
    const stage = req.query.stage || req.query.test_stage;
    const params = [cid(req)];
    let q = `${RUN_SELECT} WHERE tr.deleted_at IS NULL AND ($1::int IS NULL OR tr.company_id = $1)`;
    const add = (v, expr) => { params.push(v); q += ` AND ${expr.replaceAll('?', `$${params.length}`)}`; };
    if (stage)               add(String(stage).toUpperCase(), 'tr.test_stage = ?');
    if (test_type)           add(test_type, 'tr.test_type = ?');
    if (production_order_id) add(production_order_id, 'tr.production_order_id = ?');
    if (project_id)          add(project_id, 'tr.project_id = ?');
    if (status)              add(status, 'tr.status = ?');
    if (result)              add(result, 'tr.overall_result = ?');
    if (from)                add(from, 'tr.created_at >= ?::date');
    if (to)                  add(to, "tr.created_at < ?::date + INTERVAL '1 day'");
    if (text)                add(`%${text}%`, '(tr.title ILIKE ? OR tr.run_number ILIKE ? OR tr.product_name ILIKE ? OR tr.serial_number ILIKE ?)');
    params.push(Math.min(parseInt(limit) || 500, 2000));
    q += ` ORDER BY tr.created_at DESC LIMIT $${params.length}`;
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/test-runs/:id', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `${RUN_SELECT} WHERE tr.id = $1 AND tr.deleted_at IS NULL AND ($2::int IS NULL OR tr.company_id = $2)`, [req.params.id, cid(req)]);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    const [pp, m] = await Promise.all([
      pool.query(`SELECT p.*, e.name AS assigned_name FROM punch_points p LEFT JOIN employees e ON e.id = p.assigned_to_id WHERE p.test_run_id = $1 ORDER BY p.id`, [rows[0].id]),
      pool.query(`SELECT * FROM test_run_measurements WHERE test_run_id = $1 ORDER BY id`, [rows[0].id]),
    ]);
    res.json({ success: true, data: { ...rows[0], punch_points: pp.rows, measurements: m.rows } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/test-runs', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const userId = uid(req);
    const b = req.body || {};
    const stage = String(b.test_stage || (String(b.test_type || '').toUpperCase() === 'SAT' ? 'SAT' : 'FAT')).toUpperCase();
    if (!['FAT', 'SAT'].includes(stage)) return res.status(422).json({ success: false, error: 'Stage must be FAT or SAT.' });
    if (!b.title) return res.status(400).json({ success: false, error: 'title required' });
    let po = null;
    if (b.production_order_id) {
      po = (await pool.query(`SELECT id, product_id, product_name, serial_number, project_id FROM production_orders WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [b.production_order_id, companyId])).rows[0];
      if (!po) return res.status(404).json({ success: false, error: 'Production order not found' });
    }
    if (b.project_id) {
      const { rows } = await pool.query(`SELECT 1 FROM projects WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [b.project_id, companyId]);
      if (!rows.length) return res.status(404).json({ success: false, error: 'Project not found' });
    }
    const testType = !b.test_type || ['FAT', 'SAT'].includes(String(b.test_type).toUpperCase()) ? 'Acceptance' : b.test_type;
    const { rows } = await pool.query(
      `INSERT INTO test_runs (company_id, test_stage, test_type, title, status, overall_result, production_order_id, product_id, product_name, serial_number,
                              customer_witness, customer_witness_date, site_location, project_id, notes, template_id, created_by)
       VALUES ($1,$2,$3,$4,'pending','in_progress',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [companyId, stage, testType, b.title, po?.id || null, po?.product_id || null, b.product_name || po?.product_name || null,
       b.serial_number || po?.serial_number || null, b.customer_witness || null, b.customer_witness_date || null, b.site_location || null,
       b.project_id || po?.project_id || null, b.notes || null, b.template_id || null, userId]
    );
    await pool.query(`UPDATE test_runs SET run_number = $1 || '-' || to_char(NOW(), 'YYYY') || '-' || LPAD(id::text, 5, '0') WHERE id = $2 AND run_number IS NULL`, [stage, rows[0].id]);
    logAudit({ userId, module: 'quality', recordId: rows[0].id, recordType: 'test_run', action: 'create', newData: { stage, title: b.title }, req });
    const { rows: [full] } = await pool.query(`${RUN_SELECT} WHERE tr.id = $1`, [rows[0].id]);
    res.status(201).json({ success: true, data: full });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* PUT /test-runs/:id — record a test run's outcome.
   It used to write `result` and `measurements`, neither of which is a column
   of test_runs, so every save from the FAT screen failed — and the dispatch
   gate's FAT check (overall_result) could never be satisfied from the UI.
   The contract the screen sends is kept and mapped onto the real schema:
     result        passed | failed | in-progress (the screen), or the stored
                   vocabulary pass | fail | in_progress | hold → overall_result
                   (CHECK-constrained); pass/fail stamp completed_at once
     status        pending | in-progress | passed | failed | cancelled
     measurements  [{ parameter, specified, actual, unit, result }] → NEW rows
                   in test_run_measurements (a reading is appended, never
                   overwritten). actual must be a number; a numeric spec is the
                   target value, any other spec text is kept verbatim in notes.
                   result pass | fail.
     customer_accepted (boolean), customer_accepted_at (date), ncr_id (an NCR
                   of the same company)
   Any other field, or a value outside these vocabularies, is refused (422)
   rather than ignored. One transaction; the run row is locked. */
const RUN_RESULTS = { passed: 'pass', failed: 'fail', 'in-progress': 'in_progress',
                      pass: 'pass', fail: 'fail', in_progress: 'in_progress', hold: 'hold' };
const RUN_STATUSES = ['pending', 'in-progress', 'passed', 'failed', 'cancelled'];
const RUN_TEXT_FIELDS = ['title', 'notes', 'customer_witness', 'customer_witness_date', 'site_location', 'project_id', 'production_order_id', 'serial_number', 'test_type'];
const RUN_FIELDS = ['status', 'result', 'measurements', 'customer_accepted', 'customer_accepted_at', 'ncr_id', ...RUN_TEXT_FIELDS];
router.put('/test-runs/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('test_runs'), async (req, res) => {
  const body = req.body || {};
  const bad = (code, error, extra = {}) => res.status(422).json({ success: false, code, error, ...extra });
  const unknown = Object.keys(body).filter(k => !RUN_FIELDS.includes(k));
  if (unknown.length) return bad('UNKNOWN_FIELD', `Not a field of a test run update: ${unknown.join(', ')}.`, { fields: unknown });
  const { status, result, measurements, customer_accepted, customer_accepted_at, ncr_id } = body;
  if (result !== undefined && !Object.hasOwn(RUN_RESULTS, result)) {
    return bad('RESULT_INVALID', `result must be one of ${Object.keys(RUN_RESULTS).join(', ')}.`);
  }
  if (status !== undefined && !RUN_STATUSES.includes(status)) {
    return bad('STATUS_INVALID', `status must be one of ${RUN_STATUSES.join(', ')}.`);
  }
  if (customer_accepted !== undefined && typeof customer_accepted !== 'boolean') {
    return bad('CUSTOMER_ACCEPTED_INVALID', 'customer_accepted must be true or false.');
  }
  if (customer_accepted_at !== undefined && customer_accepted_at !== null && Number.isNaN(Date.parse(customer_accepted_at))) {
    return bad('CUSTOMER_ACCEPTED_AT_INVALID', 'customer_accepted_at must be a date.');
  }
  const readings = [];
  if (measurements !== undefined) {
    if (!Array.isArray(measurements)) return bad('MEASUREMENTS_INVALID', 'measurements must be a list.');
    for (const [i, m] of measurements.entries()) {
      const name = String(m?.parameter ?? '').trim();
      const actual = m?.actual === '' || m?.actual == null ? NaN : Number(m.actual);
      if (!name) return bad('MEASUREMENT_INVALID', `Measurement ${i + 1} needs a parameter.`);
      if (!Number.isFinite(actual)) return bad('MEASUREMENT_INVALID', `Measurement ${i + 1} (${name}) needs a numeric actual value.`);
      if (!['pass', 'fail'].includes(m?.result)) return bad('MEASUREMENT_INVALID', `Measurement ${i + 1} (${name}) result must be pass or fail.`);
      const spec = m?.specified == null ? '' : String(m.specified).trim();
      const specNum = spec !== '' && Number.isFinite(Number(spec)) ? Number(spec) : null;
      readings.push({ name, actual, unit: m?.unit ? String(m.unit) : null, result: m.result,
                      target: specNum, notes: spec !== '' && specNum == null ? `Specified: ${spec}` : null });
    }
  }

  const companyId = cid(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [run] } = await client.query(
      `SELECT id, company_id, completed_at, test_stage, customer_accepted FROM test_runs
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`, [req.params.id, companyId]);
    if (!run) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, error: 'Not found' }); }
    if (ncr_id !== undefined && ncr_id !== null) {
      const { rows: [ncr] } = await client.query(
        `SELECT id FROM ncr_reports WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [ncr_id, run.company_id]);
      if (!ncr) { await client.query('ROLLBACK'); return bad('NCR_NOT_FOUND', `NCR ${ncr_id} not found.`); }
    }

    if (body.project_id) {
      const { rows: ok } = await client.query(`SELECT 1 FROM projects WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [body.project_id, run.company_id]);
      if (!ok.length) { await client.query('ROLLBACK'); return bad('PROJECT_NOT_FOUND', 'Project not found.'); }
    }
    if (body.production_order_id) {
      const { rows: ok } = await client.query(`SELECT 1 FROM production_orders WHERE id = $1 AND company_id IS NOT DISTINCT FROM $2`, [body.production_order_id, run.company_id]);
      if (!ok.length) { await client.query('ROLLBACK'); return bad('PRODUCTION_ORDER_NOT_FOUND', 'Production order not found.'); }
    }
    // A SAT is the customer's acceptance on site: with the setting on, it can
    // only pass once the customer has accepted it (Quality Settings).
    if (run.test_stage === 'SAT' && result !== undefined && RUN_RESULTS[result] === 'pass') {
      const settings = await getSettings(run.company_id);
      const accepted = customer_accepted !== undefined ? customer_accepted : run.customer_accepted;
      if (settings.sat_customer_signoff_req && !accepted) {
        await client.query('ROLLBACK');
        return bad('SAT_SIGNOFF_REQUIRED', 'Record customer acceptance before passing a SAT (Quality Settings).');
      }
    }

    const fields = ['updated_at=NOW()'];
    const params = [run.id];
    const add = (val, expr) => { params.push(val); fields.push(`${expr}=$${params.length}`); };
    const overall = result !== undefined ? RUN_RESULTS[result] : undefined;
    if (status !== undefined)               add(status, 'status');
    if (overall !== undefined)              add(overall, 'overall_result');
    if (overall === 'pass' || overall === 'fail') fields.push('completed_at=COALESCE(completed_at, NOW())');
    if (overall === 'pass')                 add(false, 'dispatch_blocked');
    if (customer_accepted !== undefined)    add(customer_accepted, 'customer_accepted');
    if (customer_accepted_at !== undefined) add(customer_accepted_at, 'customer_accepted_at');
    if (ncr_id !== undefined)               add(ncr_id, 'ncr_id');
    for (const k of RUN_TEXT_FIELDS) if (body[k] !== undefined) add(body[k] === '' ? null : body[k], k);
    const { rows: [updated] } = await client.query(
      `UPDATE test_runs SET ${fields.join(',')} WHERE id = $1 RETURNING *`, params);
    for (const m of readings) {
      await client.query(`
        INSERT INTO test_run_measurements
          (test_run_id, parameter_name, unit, measured_value, target_value, result, measurement_ts, notes)
        VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7)`,
        [run.id, m.name, m.unit, m.actual, m.target, m.result, m.notes]);
    }
    await client.query('COMMIT');
    const { rows: saved } = await pool.query(
      `SELECT * FROM test_run_measurements WHERE test_run_id = $1 ORDER BY id`, [run.id]);
    res.json({ success: true, data: { ...updated, measurements: saved } });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ success: false, error: e.message });
  } finally { client.release(); }
});

/* ── QC REQUIREMENTS (which inspections dispatch needs) ──────────────────────
   Engineering's definition of which inspections an order or a product needs
   (qc_requirements, migration 20261028000002). Read by the dispatch gate: a
   configured requirement with no passed record blocks dispatch. Nothing is
   configured by default — GET /dispatch-readiness says so (qc_plan
   'not_configured') rather than implying the order was inspected. */
router.get('/qc-requirements', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { item_id, sales_order_id, include_retired } = req.query;
    const params = [cid(req)];
    let where = '($1::int IS NULL OR r.company_id = $1)';
    if (!include_retired) where += ' AND r.active';
    if (item_id) { params.push(item_id); where += ` AND r.item_id = $${params.length}`; }
    if (sales_order_id) { params.push(sales_order_id); where += ` AND r.sales_order_id = $${params.length}`; }
    const { rows } = await pool.query(`
      SELECT r.*, ii.item_name, so.order_number FROM qc_requirements r
        LEFT JOIN inventory_items ii ON ii.id = r.item_id
        LEFT JOIN sales_orders so ON so.id = r.sales_order_id
       WHERE ${where} ORDER BY r.id`, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/qc-requirements', requirePermission('quality', 'edit'), canCreate, async (req, res) => {
  const body = req.body || {};
  const bad = (status, code, error) => res.status(status).json({ success: false, code, error });
  const known = ['item_id', 'sales_order_id', 'inspection', 'test_name', 'notes'];
  const unknown = Object.keys(body).filter(k => !known.includes(k));
  if (unknown.length) return bad(422, 'UNKNOWN_FIELD', `Not a field of a QC requirement: ${unknown.join(', ')}.`);
  const { item_id = null, sales_order_id = null, inspection, test_name = null, notes = null } = body;
  if (!['FAT', 'quality_test'].includes(inspection)) return bad(422, 'INSPECTION_INVALID', "inspection must be 'FAT' or 'quality_test'.");
  if ((item_id == null) === (sales_order_id == null)) return bad(422, 'SCOPE_INVALID', 'Name exactly one of item_id or sales_order_id.');
  if (inspection === 'FAT' && test_name) return bad(422, 'TEST_NAME_INVALID', 'test_name applies to quality_test requirements only.');
  const companyId = cid(req);
  if (companyId == null) return bad(422, 'COMPANY_REQUIRED', 'A QC requirement belongs to a company.');
  try {
    if (item_id != null) {
      const { rows: [it] } = await pool.query(`SELECT id FROM inventory_items WHERE id = $1 AND company_id = $2`, [item_id, companyId]);
      if (!it) return bad(404, 'ITEM_NOT_FOUND', 'Item not found.');
    } else {
      const { rows: [so] } = await pool.query(`SELECT id FROM sales_orders WHERE id = $1 AND company_id = $2`, [sales_order_id, companyId]);
      if (!so) return bad(404, 'SALES_ORDER_NOT_FOUND', 'Sales order not found.');
    }
    const { rows: [row] } = await pool.query(`
      INSERT INTO qc_requirements (company_id, item_id, sales_order_id, inspection, test_name, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [companyId, item_id, sales_order_id, inspection, test_name ? String(test_name).trim() : null, notes, uid(req)]);
    logAudit({ userId: uid(req), module: 'quality', recordId: row.id, recordType: 'qc_requirement', action: 'create',
               newData: row, req, company_id: companyId });
    res.status(201).json({ success: true, data: row });
  } catch (e) {
    if (e.code === '23505') return bad(409, 'REQUIREMENT_EXISTS', 'That requirement is already configured.');
    res.status(500).json({ success: false, error: e.message });
  }
});

// Retire, never delete: the requirement stays as history of what dispatch was held to.
router.delete('/qc-requirements/:id', requirePermission('quality', 'edit'), canCreate, async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(`
      UPDATE qc_requirements SET active = false, retired_by = $3, retired_at = NOW()
       WHERE id = $1 AND active AND ($2::int IS NULL OR company_id = $2) RETURNING *`, [req.params.id, cid(req), uid(req)]);
    if (!row) return res.status(404).json({ success: false, error: 'Not found' });
    logAudit({ userId: uid(req), module: 'quality', recordId: row.id, recordType: 'qc_requirement', action: 'retire',
               newData: row, req, company_id: row.company_id });
    res.json({ success: true, data: row });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* GET /dispatch-readiness?sales_order_id= — what the dispatch gate would say. */
router.get('/dispatch-readiness', requirePermission('quality', 'view'), canView, async (req, res) => {
  const soId = req.query.sales_order_id;
  if (!/^\d+$/.test(String(soId ?? ''))) return res.status(400).json({ success: false, error: 'sales_order_id is required' });
  const client = await pool.connect();
  try {
    const { rows: [so] } = await client.query(
      `SELECT id, company_id FROM sales_orders WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`, [soId, cid(req)]);
    if (!so) return res.status(404).json({ success: false, error: 'Sales order not found' });
    res.json({ success: true, data: await finalInspectionReadiness(client, so.company_id, so.id) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  finally { client.release(); }
});

/* ── SUPPLIER QUALITY ────────────────────────────────────────────────────────
   One figure everywhere (12 Dec 26). Quantities come from supplier (source) and
   incoming inspections; with none recorded for a supplier, the GRN lines'
   rejected quantity is the measure — exactly the rule the Procurement
   scorecard (vendorHealth.computeAndSave) uses, whose saved quality / health
   score is shown alongside. Window: last 12 months unless from/to are given. */
const SUP_WINDOW = `($2::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) >= $2::date)
  AND ($3::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) < $3::date + INTERVAL '1 day')
  AND ($2::date IS NOT NULL OR $3::date IS NOT NULL OR COALESCE(r.completed_at, r.inspected_at) > NOW() - INTERVAL '12 months')`;

function supplierFigures(r) {
  const n = v => Number(v || 0);
  const inspected = n(r.insp_inspected_qty), rejected = n(r.insp_rejected_qty), lot = n(r.insp_lot_qty);
  const grnRec = n(r.grn_received_qty), grnRej = n(r.grn_rejected_qty);
  const basis = inspected > 0 ? 'inspection' : (grnRec > 0 ? 'grn' : null);
  const qIns = basis === 'inspection' ? inspected : grnRec;
  const qRej = basis === 'inspection' ? rejected : grnRej;
  const lots = n(r.lots), accepted = n(r.lots_accepted) + n(r.lots_conditional);
  return {
    ...r,
    basis,
    inspected_qty: qIns, rejected_qty: qRej,
    rejection_pct: qIns > 0 ? +(qRej * 100 / qIns).toFixed(2) : null,
    ppm: qIns > 0 ? Math.round(qRej * 1e6 / qIns) : null,
    inspection_ratio_pct: lot > 0 ? +(inspected * 100 / lot).toFixed(2) : null,
    lot_acceptance_pct: lots > 0 ? +(accepted * 100 / lots).toFixed(1) : null,
    lot_failure_pct: lots > 0 ? +(n(r.lots_rejected) * 100 / lots).toFixed(1) : null,
  };
}

router.get('/supplier-quality', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const params = [cid(req), req.query.from || null, req.query.to || null];
    const { rows } = await pool.query(
      `SELECT v.id AS vendor_id, v.vendor_name, v.vendor_code, v.city, v.status, v.is_critical_supplier,
              vhs.quality_score, vhs.health_score, vhs.health_status,
              ins.lots, ins.lots_accepted, ins.lots_conditional, ins.lots_rejected,
              ins.supplier_lots, ins.incoming_lots,
              ins.lot_qty AS insp_lot_qty, ins.inspected_qty AS insp_inspected_qty, ins.rejected_qty AS insp_rejected_qty,
              grn.grns, grn.received_qty AS grn_received_qty, grn.rejected_qty AS grn_rejected_qty,
              ncr.total_ncrs, ncr.open_ncrs, ncr.critical_ncrs,
              aud.audits, aud.last_audit_result, aud.last_audit_date
         FROM vendors v
         LEFT JOIN vendor_health_scores vhs ON vhs.vendor_id = v.id AND vhs.company_id IS NOT DISTINCT FROM v.company_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS lots,
                  COUNT(*) FILTER (WHERE r.overall_result = 'pass')::int AS lots_accepted,
                  COUNT(*) FILTER (WHERE r.overall_result = 'conditional')::int AS lots_conditional,
                  COUNT(*) FILTER (WHERE r.overall_result = 'fail')::int AS lots_rejected,
                  COUNT(*) FILTER (WHERE r.stage = 'SUPPLIER')::int AS supplier_lots,
                  COUNT(*) FILTER (WHERE r.stage = 'IQC')::int AS incoming_lots,
                  COALESCE(SUM(r.lot_qty), 0) AS lot_qty,
                  COALESCE(SUM(COALESCE(r.sample_qty, r.lot_qty)), 0) AS inspected_qty,
                  COALESCE(SUM(r.rejected_qty), 0) AS rejected_qty
             FROM inspection_reports r
            WHERE r.vendor_id = v.id AND r.deleted_at IS NULL AND r.status = 'completed' AND r.stage IN ('SUPPLIER','IQC')
              AND ($1::int IS NULL OR r.company_id = $1) AND ${SUP_WINDOW}) ins ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(DISTINCT g.id)::int AS grns, COALESCE(SUM(gi.quantity_received), 0) AS received_qty, COALESCE(SUM(gi.quantity_rejected), 0) AS rejected_qty
             FROM goods_receipt_notes g JOIN purchase_orders po ON po.id = g.po_id
             LEFT JOIN grn_items gi ON gi.grn_id = g.id
            WHERE po.supplier_id = v.id AND g.deleted_at IS NULL AND ($1::int IS NULL OR g.company_id = $1)
              AND ($2::date IS NULL OR g.received_date >= $2::date) AND ($3::date IS NULL OR g.received_date <= $3::date)
              AND ($2::date IS NOT NULL OR $3::date IS NOT NULL OR g.received_date > CURRENT_DATE - INTERVAL '12 months')) grn ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS total_ncrs, COUNT(*) FILTER (WHERE n.status <> 'closed')::int AS open_ncrs,
                  COUNT(*) FILTER (WHERE n.severity = 'critical')::int AS critical_ncrs
             FROM ncr_reports n WHERE n.vendor_id = v.id AND ($1::int IS NULL OR n.company_id = $1)
              AND n.created_at > NOW() - INTERVAL '12 months') ncr ON TRUE
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS audits,
                  (ARRAY_AGG(a.result ORDER BY COALESCE(a.actual_date, a.planned_date) DESC) FILTER (WHERE a.result IS NOT NULL))[1] AS last_audit_result,
                  MAX(COALESCE(a.actual_date, a.planned_date)) AS last_audit_date
             FROM quality_audits a WHERE a.vendor_id = v.id AND a.deleted_at IS NULL AND a.audit_type = 'supplier'
              AND ($1::int IS NULL OR a.company_id = $1)) aud ON TRUE
        WHERE ($1::int IS NULL OR v.company_id = $1) AND v.deleted_at IS NULL
        ORDER BY v.vendor_name`, params);
    res.json({ success: true, data: rows.map(supplierFigures) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/supplier-quality/:vendorId', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    const vid = req.params.vendorId;
    const { rows: [vendor] } = await pool.query(
      `SELECT v.id, v.vendor_name, v.vendor_code, v.category, v.city, v.email, v.phone, v.status, v.is_critical_supplier, v.defect_rate, v.on_time_pct,
              vhs.quality_score, vhs.health_score, vhs.health_status, vhs.delivery_score
         FROM vendors v LEFT JOIN vendor_health_scores vhs ON vhs.vendor_id = v.id AND vhs.company_id IS NOT DISTINCT FROM v.company_id
        WHERE v.id = $1 AND ($2::int IS NULL OR v.company_id = $2)`, [vid, companyId]);
    if (!vendor) return res.status(404).json({ success: false, error: 'Vendor not found' });
    const p = [vid, companyId];
    const [stages, inspections, ncrs, capas, audits, trend, grns] = await Promise.all([
      pool.query(`SELECT r.stage, COUNT(*)::int AS lots,
                         COUNT(*) FILTER (WHERE r.overall_result = 'pass')::int AS lots_accepted,
                         COUNT(*) FILTER (WHERE r.overall_result = 'conditional')::int AS lots_conditional,
                         COUNT(*) FILTER (WHERE r.overall_result = 'fail')::int AS lots_rejected,
                         COALESCE(SUM(r.lot_qty), 0) AS insp_lot_qty, COALESCE(SUM(COALESCE(r.sample_qty, r.lot_qty)), 0) AS insp_inspected_qty,
                         COALESCE(SUM(r.rejected_qty), 0) AS insp_rejected_qty
                    FROM inspection_reports r
                   WHERE r.vendor_id = $1 AND ($2::int IS NULL OR r.company_id = $2) AND r.deleted_at IS NULL AND r.status = 'completed'
                     AND r.stage IN ('SUPPLIER','IQC') AND COALESCE(r.completed_at, r.inspected_at) > NOW() - INTERVAL '12 months'
                   GROUP BY r.stage`, p),
      pool.query(`SELECT r.id, r.inspection_no, r.stage, r.status, r.overall_result, r.lot_qty, r.sample_qty, r.rejected_qty, r.defect_type,
                         r.inspected_at, r.completed_at, ii.item_name, g.grn_number
                    FROM inspection_reports r LEFT JOIN inventory_items ii ON ii.id = r.item_id LEFT JOIN goods_receipt_notes g ON g.id = r.grn_id
                   WHERE r.vendor_id = $1 AND ($2::int IS NULL OR r.company_id = $2) AND r.deleted_at IS NULL
                   ORDER BY r.inspected_at DESC LIMIT 25`, p),
      pool.query(`SELECT n.id, n.ncr_number, n.title, n.severity, n.status, n.created_at, g.grn_number FROM ncr_reports n
                    LEFT JOIN goods_receipt_notes g ON g.id = n.grn_id
                   WHERE n.vendor_id = $1 AND ($2::int IS NULL OR n.company_id = $2) ORDER BY n.created_at DESC LIMIT 25`, p),
      pool.query(`SELECT a.id, a.capa_number, a.description, a.status, a.due_date, n.ncr_number FROM capa_actions a
                    LEFT JOIN ncr_reports n ON n.id = a.ncr_id
                   WHERE (a.vendor_id = $1 OR n.vendor_id = $1) AND ($2::int IS NULL OR a.company_id = $2) ORDER BY a.id DESC LIMIT 25`, p),
      pool.query(`SELECT id, audit_no, title, status, result, score, planned_date, actual_date FROM quality_audits
                   WHERE vendor_id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL ORDER BY COALESCE(actual_date, planned_date) DESC LIMIT 10`, p),
      pool.query(`SELECT to_char(date_trunc('month', COALESCE(r.completed_at, r.inspected_at)), 'YYYY-MM') AS month,
                         COUNT(*)::int AS lots, COUNT(*) FILTER (WHERE r.overall_result = 'fail')::int AS lots_rejected,
                         COALESCE(SUM(COALESCE(r.sample_qty, r.lot_qty)), 0) AS insp_inspected_qty, COALESCE(SUM(r.rejected_qty), 0) AS insp_rejected_qty
                    FROM inspection_reports r
                   WHERE r.vendor_id = $1 AND ($2::int IS NULL OR r.company_id = $2) AND r.deleted_at IS NULL AND r.status = 'completed'
                     AND r.stage IN ('SUPPLIER','IQC') AND COALESCE(r.completed_at, r.inspected_at) > NOW() - INTERVAL '12 months'
                   GROUP BY 1 ORDER BY 1`, p),
      pool.query(`SELECT g.id, g.grn_number, g.received_date, g.quality_status, COALESCE(SUM(gi.quantity_received), 0) AS received_qty,
                         COALESCE(SUM(gi.quantity_rejected), 0) AS rejected_qty
                    FROM goods_receipt_notes g JOIN purchase_orders po ON po.id = g.po_id LEFT JOIN grn_items gi ON gi.grn_id = g.id
                   WHERE po.supplier_id = $1 AND ($2::int IS NULL OR g.company_id = $2) AND g.deleted_at IS NULL
                   GROUP BY g.id ORDER BY g.received_date DESC NULLS LAST LIMIT 25`, p),
    ]);
    const byStage = Object.fromEntries(['SUPPLIER', 'IQC'].map(s => [s, supplierFigures(stages.rows.find(r => r.stage === s) || {})]));
    const all = {};
    for (const k of ['lots', 'lots_accepted', 'lots_conditional', 'lots_rejected', 'insp_lot_qty', 'insp_inspected_qty', 'insp_rejected_qty']) {
      all[k] = stages.rows.reduce((a, r) => a + Number(r[k] || 0), 0);
    }
    all.grn_received_qty = grns.rows.reduce((a, r) => a + Number(r.received_qty || 0), 0);
    all.grn_rejected_qty = grns.rows.reduce((a, r) => a + Number(r.rejected_qty || 0), 0);
    res.json({ success: true, data: {
      vendor, combined: supplierFigures(all), stages: byStage,
      inspections: inspections.rows, ncrs: ncrs.rows, capas: capas.rows, audits: audits.rows,
      trend: trend.rows.map(supplierFigures), grns: grns.rows,
    } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── QUALITY SETTINGS ────────────────────────────────────────────────────────
   Every switch here is read by something (12 Dec 26):
     require_iqc_before_stock      grn.service holdForIqc (GRN stock waits for IQC)
     iqc_auto_ncr_on_fail          inspections + tests auto-raise an NCR on a fail
     default_sampling_plan_id      sample size when no inspection plan matches
     ncr_auto_number_prefix        NCR numbers (Quality + Procurement)
     ncr_approval_required         NCR close needs approval first (ncrCloseBlocker)
     ncr_containment_required      approval of a major/critical NCR needs containment
     ncr_escalate_critical_mins    jobs/ncrEscalation.cron.js
     capa_default_due_days         CAPA due date when none is given
     capa_verification_required    NCR close needs VERIFIED CAPAs
     capa_auto_notify_assignee     notification to the CAPA assignee
     capa_overdue_notify_days      jobs/capaOverdue.cron.js
     calibration_alert_days        calibration status window + jobs/calibrationDueAlerts.cron.js
     calibration_overdue_blocks_inspection  inspections refuse an out-of-calibration instrument
     fat_dispatch_gate / fat_punch_point_closure_req / fat_customer_witness_req  dispatch gate
     sat_customer_signoff_req      a SAT passes only with customer acceptance */
const SETTING_KEYS = ['require_iqc_before_stock', 'iqc_auto_ncr_on_fail', 'iqc_sampling_plan', 'default_sampling_plan_id',
  'ncr_auto_number_prefix', 'ncr_approval_required', 'ncr_escalate_critical_mins', 'ncr_containment_required',
  'capa_default_due_days', 'capa_verification_required', 'capa_auto_notify_assignee', 'capa_overdue_notify_days',
  'calibration_alert_days', 'calibration_overdue_blocks_inspection', 'fat_customer_witness_req', 'fat_punch_point_closure_req',
  'fat_dispatch_gate', 'sat_customer_signoff_req'];
const SETTING_NUMBERS = { ncr_escalate_critical_mins: [5, 10080], capa_default_due_days: [1, 365], capa_overdue_notify_days: [0, 90], calibration_alert_days: [1, 365] };

router.get('/settings', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const s = await getSettings(cid(req));
    res.json({ success: true, data: Object.fromEntries(SETTING_KEYS.map(k => [k, s[k]])) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.put('/settings', requirePermission('quality', 'edit'), canAdmin, async (req, res) => {
  try {
    const companyId = cid(req);
    if (companyId == null) return res.status(422).json({ success: false, error: 'Settings belong to a company.' });
    const body = req.body || {};
    const unknown = Object.keys(body).filter(k => !SETTING_KEYS.includes(k));
    if (unknown.length) return res.status(422).json({ success: false, error: `Not a quality setting: ${unknown.join(', ')}.` });
    const cur = await getSettings(companyId);
    const s = {};
    for (const k of SETTING_KEYS) s[k] = body[k] !== undefined ? body[k] : cur[k];
    for (const [k, [lo, hi]] of Object.entries(SETTING_NUMBERS)) {
      const v = Number(s[k]);
      if (!Number.isInteger(v) || v < lo || v > hi) return res.status(422).json({ success: false, error: `${k.replaceAll('_', ' ')} must be a whole number from ${lo} to ${hi}.` });
      s[k] = v;
    }
    if (!String(s.ncr_auto_number_prefix || '').trim() || !/^[A-Za-z0-9-]{1,10}$/.test(String(s.ncr_auto_number_prefix).trim())) {
      return res.status(422).json({ success: false, error: 'NCR prefix: 1–10 letters, digits or dashes.' });
    }
    if (s.default_sampling_plan_id) {
      const { rows } = await pool.query(`SELECT 1 FROM quality_sampling_plans WHERE id = $1 AND active AND (company_id IS NULL OR company_id = $2)`, [s.default_sampling_plan_id, companyId]);
      if (!rows.length) return res.status(422).json({ success: false, error: 'Default sampling plan not found.' });
    } else s.default_sampling_plan_id = null;
    const cols = SETTING_KEYS;
    const vals = cols.map(k => s[k]);
    const { rows } = await pool.query(
      `INSERT INTO quality_settings (company_id, ${cols.join(', ')}, updated_at)
       VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}, NOW())
       ON CONFLICT (company_id) DO UPDATE SET ${cols.map(k => `${k} = EXCLUDED.${k}`).join(', ')}, updated_at = NOW()
       RETURNING *`, [companyId, ...vals]);
    logAudit({ userId: uid(req), module: 'quality', recordId: rows[0].id, recordType: 'quality_settings', action: 'update', newData: s, req });
    res.json({ success: true, data: Object.fromEntries(SETTING_KEYS.map(k => [k, rows[0][k]])) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── QUALITY DASHBOARD ───────────────────────────────────────────────────── */
router.get('/dashboard', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    const range = resolveRange(req.query, { defaultPeriod: 'fytd' });
    const cp = [companyId, range.from, range.to];
    const inRange = (col) => `($2::date IS NULL OR ${col}>=$2::date) AND ($3::date IS NULL OR ${col}<($3::date + INTERVAL '1 day'))`;
    await refreshCalibrationStatus(companyId);
    const [stages, ncrs, capas, cats, open, cal, punch, recent, tests, audits] = await Promise.allSettled([
      pool.query(`SELECT stage, COUNT(*)::int AS lots,
                         COUNT(*) FILTER (WHERE overall_result = 'pass')::int AS passed,
                         COUNT(*) FILTER (WHERE overall_result = 'conditional')::int AS conditional,
                         COUNT(*) FILTER (WHERE overall_result = 'fail')::int AS failed,
                         COALESCE(SUM(lot_qty), 0)::float AS lot_qty,
                         COALESCE(SUM(COALESCE(sample_qty, lot_qty)), 0)::float AS inspected_qty,
                         COALESCE(SUM(rejected_qty), 0)::float AS rejected_qty
                    FROM inspection_reports
                   WHERE deleted_at IS NULL AND status = 'completed' AND ${inRange('COALESCE(completed_at, inspected_at)')}
                     AND ($1::int IS NULL OR company_id=$1) GROUP BY stage`, cp),
      pool.query(`SELECT severity,COUNT(*) as count FROM ncr_reports WHERE status!='closed' AND ($1::int IS NULL OR company_id=$1) GROUP BY severity`, [companyId]),
      pool.query(`SELECT COUNT(*) as count FROM capa_actions WHERE status NOT IN ('completed','verified') AND due_date<CURRENT_DATE AND ($1::int IS NULL OR company_id=$1)`, [companyId]),
      pool.query(`SELECT COALESCE(NULLIF(TRIM(defect_type), ''), 'Not classified') AS category, COUNT(*)::int AS count, COALESCE(SUM(rejected_qty), 0)::float AS qty
                    FROM inspection_reports WHERE deleted_at IS NULL AND status = 'completed' AND COALESCE(rejected_qty, 0) > 0
                     AND ${inRange('COALESCE(completed_at, inspected_at)')} AND ($1::int IS NULL OR company_id=$1)
                   GROUP BY 1 ORDER BY qty DESC LIMIT 6`, cp),
      pool.query(`SELECT stage, COUNT(*)::int AS open FROM inspection_reports WHERE deleted_at IS NULL AND status IN ('pending','in-progress') AND ($1::int IS NULL OR company_id=$1) GROUP BY stage`, [companyId]),
      pool.query(`SELECT COUNT(*) FILTER (WHERE calibration_status IN ('overdue','expired'))::int AS overdue, COUNT(*) FILTER (WHERE calibration_status = 'due')::int AS due
                    FROM calibration_equipment WHERE deleted_at IS NULL AND status = 'active' AND ($1::int IS NULL OR company_id=$1)`, [companyId]),
      pool.query(`SELECT COUNT(*) as count FROM punch_points WHERE status NOT IN ('closed','waived') AND ($1::int IS NULL OR company_id=$1)`, [companyId]),
      pool.query(`SELECT n.id, n.ncr_number,n.title,n.severity,n.status,n.created_at,v.vendor_name FROM ncr_reports n LEFT JOIN vendors v ON v.id=n.vendor_id WHERE ($1::int IS NULL OR n.company_id=$1) ORDER BY n.created_at DESC LIMIT 6`, [companyId]),
      pool.query(`SELECT COUNT(*) FILTER (WHERE result = 'pending')::int AS pending FROM quality_tests WHERE ($1::int IS NULL OR company_id=$1)`, [companyId]),
      pool.query(`SELECT COUNT(*) FILTER (WHERE status IN ('planned','in_progress'))::int AS open,
                         (SELECT COUNT(*)::int FROM quality_audit_findings f WHERE f.status = 'open' AND ($1::int IS NULL OR f.company_id=$1)) AS open_findings
                    FROM quality_audits WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id=$1)`, [companyId]),
    ]);
    const ok = (p, fallback) => (p.status === 'fulfilled' ? p.value.rows : fallback);
    const openBy = Object.fromEntries(ok(open, []).map(r => [r.stage, r.open]));
    const stageRows = STAGES.map(s => {
      const r = ok(stages, []).find(x => x.stage === s) || { lots: 0, passed: 0, conditional: 0, failed: 0, lot_qty: 0, inspected_qty: 0, rejected_qty: 0 };
      return {
        stage: s, label: STAGE_LABEL[s], open: openBy[s] || 0, ...r,
        inspection_ratio_pct: r.lot_qty > 0 ? +(r.inspected_qty * 100 / r.lot_qty).toFixed(1) : null,
        rejection_pct: r.inspected_qty > 0 ? +(r.rejected_qty * 100 / r.inspected_qty).toFixed(2) : null,
        ppm: r.inspected_qty > 0 ? Math.round(r.rejected_qty * 1e6 / r.inspected_qty) : null,
        lot_failure_pct: r.lots > 0 ? +(r.failed * 100 / r.lots).toFixed(1) : null,
      };
    });
    const totals = stageRows.reduce((a, r) => ({ lots: a.lots + r.lots, passed: a.passed + r.passed + r.conditional, failed: a.failed + r.failed,
      inspected: a.inspected + r.inspected_qty, rejected: a.rejected + r.rejected_qty }), { lots: 0, passed: 0, failed: 0, inspected: 0, rejected: 0 });
    const ncrBySeverity = { critical: 0, major: 0, minor: 0 };
    ok(ncrs, []).forEach(r => { ncrBySeverity[r.severity] = parseInt(r.count); });
    const calRow = ok(cal, [{ overdue: 0, due: 0 }])[0] || { overdue: 0, due: 0 };
    const audRow = ok(audits, [{ open: 0, open_findings: 0 }])[0] || { open: 0, open_findings: 0 };
    res.json({
      period: range.period, period_label: range.label, period_from: range.from, period_to: range.to,
      stages: stageRows,
      lots_in_period: totals.lots,
      pass_rate_pct: totals.lots ? Math.round(totals.passed * 100 / totals.lots) : null,
      rejection_pct: totals.inspected ? +(totals.rejected * 100 / totals.inspected).toFixed(2) : null,
      ppm: totals.inspected ? Math.round(totals.rejected * 1e6 / totals.inspected) : null,
      open_inspections: Object.values(openBy).reduce((a, b) => a + b, 0),
      open_ncrs_total: Object.values(ncrBySeverity).reduce((a, b) => a + b, 0),
      open_ncrs_by_severity: ncrBySeverity,
      overdue_capas: parseInt(ok(capas, [{ count: 0 }])[0].count),
      top_defect_categories: ok(cats, []),
      calibration_overdue: calRow.overdue, calibration_due_count: calRow.due + calRow.overdue,
      open_punch_points: parseInt(ok(punch, [{ count: 0 }])[0].count),
      pending_tests: ok(tests, [{ pending: 0 }])[0]?.pending || 0,
      open_audits: audRow.open, open_audit_findings: audRow.open_findings,
      recent_ncrs: ok(recent, []),
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── REPORTS ─────────────────────────────────────────────────────────────── */
router.get('/reports/ncr-trend', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    const { from, to } = req.query;
    const months = parseInt(req.query.months) || 12;
    const { rows } = await pool.query(
      `SELECT to_char(date_trunc('month',created_at),'YYYY-MM') as month,
        COUNT(*)::int as total, COUNT(*) FILTER (WHERE severity='critical')::int as critical,
        COUNT(*) FILTER (WHERE severity='major')::int as major, COUNT(*) FILTER (WHERE severity='minor')::int as minor,
        COUNT(*) FILTER (WHERE status='closed')::int as closed,
        COUNT(*) FILTER (WHERE vendor_id IS NOT NULL)::int as supplier
       FROM ncr_reports
       WHERE ($2::int IS NULL OR company_id=$2)
         AND ($3::date IS NULL OR created_at >= $3::date) AND ($4::date IS NULL OR created_at < $4::date + INTERVAL '1 day')
         AND ($3::date IS NOT NULL OR $4::date IS NOT NULL OR created_at >= date_trunc('month', NOW()) - ($1 * INTERVAL '1 month') + INTERVAL '1 month')
       GROUP BY date_trunc('month',created_at) ORDER BY 1`,
      [months, companyId, from || null, to || null]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Inspections by stage with quantities (the same figures as /inspect/metrics).
router.get('/reports/inspection-summary', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    const { from, to } = req.query;
    const { rows } = await pool.query(
      `SELECT r.stage, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE r.overall_result = 'pass')::int AS passed,
              COUNT(*) FILTER (WHERE r.overall_result = 'conditional')::int AS conditional,
              COUNT(*) FILTER (WHERE r.overall_result = 'fail')::int AS failed,
              COALESCE(SUM(r.lot_qty), 0)::float AS lot_qty,
              COALESCE(SUM(COALESCE(r.sample_qty, r.lot_qty)), 0)::float AS inspected_qty,
              COALESCE(SUM(r.rejected_qty), 0)::float AS rejected_qty
         FROM inspection_reports r
        WHERE r.deleted_at IS NULL AND r.status = 'completed' AND ($1::int IS NULL OR r.company_id = $1)
          AND ($2::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) >= $2::date)
          AND ($3::date IS NULL OR COALESCE(r.completed_at, r.inspected_at) < $3::date + INTERVAL '1 day')
        GROUP BY r.stage`, [companyId, from || null, to || null]);
    const data = STAGES.map(s => {
      const r = rows.find(x => x.stage === s) || { total: 0, passed: 0, conditional: 0, failed: 0, lot_qty: 0, inspected_qty: 0, rejected_qty: 0 };
      return { stage: s, label: STAGE_LABEL[s], ...r,
        pass_rate: r.total ? +((r.passed + r.conditional) * 100 / r.total).toFixed(1) : null,
        inspection_ratio_pct: r.lot_qty > 0 ? +(r.inspected_qty * 100 / r.lot_qty).toFixed(1) : null,
        rejection_pct: r.inspected_qty > 0 ? +(r.rejected_qty * 100 / r.inspected_qty).toFixed(2) : null,
        ppm: r.inspected_qty > 0 ? Math.round(r.rejected_qty * 1e6 / r.inspected_qty) : null };
    });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// CAPA performance: on-time closure and effectiveness.
router.get('/reports/capa-summary', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { rows: [r] } = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('completed','verified'))::int AS done,
              COUNT(*) FILTER (WHERE status IN ('completed','verified') AND completion_date IS NOT NULL AND due_date IS NOT NULL AND completion_date <= due_date)::int AS on_time,
              COUNT(*) FILTER (WHERE status NOT IN ('completed','verified') AND due_date < CURRENT_DATE)::int AS overdue,
              ROUND(AVG(effectiveness_rating) FILTER (WHERE status = 'verified'), 1) AS avg_effectiveness
         FROM capa_actions WHERE ($1::int IS NULL OR company_id = $1)
          AND ($2::date IS NULL OR created_at >= $2::date) AND ($3::date IS NULL OR created_at < $3::date + INTERVAL '1 day')`,
      [cid(req), req.query.from || null, req.query.to || null]);
    res.json({ success: true, data: { ...r, on_time_pct: r.done ? Math.round(r.on_time * 100 / r.done) : null } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* ── QUALITY TESTS (material-in-stores + all production levels) ──────────────
 * Flexible, N-per-source test rows. A "source" is polymorphic: a GRN (material
 * received into Stores) or a production_operation (any level of production).
 * The Quality department decides how many tests to run and records each result;
 * a failing test can auto-raise an NCR and rolls the parent's quality_status up. */

// Evaluate pass/fail from a numeric spec window, else fall back to expected_value
function evaluateTestResult({ actual_value, spec_min, spec_max, expected_value }) {
  if (actual_value == null || actual_value === '') return 'pending';
  const num = parseFloat(actual_value);
  const hasNumericSpec = spec_min != null || spec_max != null;
  if (hasNumericSpec && !Number.isNaN(num)) {
    if (spec_min != null && num < parseFloat(spec_min)) return 'fail';
    if (spec_max != null && num > parseFloat(spec_max)) return 'fail';
    return 'pass';
  }
  if (expected_value != null && String(expected_value).trim() !== '') {
    return String(actual_value).trim().toLowerCase() === String(expected_value).trim().toLowerCase()
      ? 'pass' : 'fail';
  }
  return 'pending'; // recorded but pass/fail decided by inspector via explicit result
}

// Moved to modules/quality/services/qualityRollup.service.js so Procurement's
// own inspection screen can reach it too — while it was private here, a pass
// recorded there released nothing. Imported at the top of this file.

// GET /quality/tests — list with source filters
router.get('/tests', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const { source_type, source_id, grn_id, production_order_id, operation_id, status, result, stage, limit = 200 } = req.query;
    const companyId = cid(req);
    const params = [companyId];
    let q = `SELECT t.*, e.name AS assigned_name, g.grn_number, po.production_order_no AS production_order_number
             FROM quality_tests t
             LEFT JOIN employees e ON e.id = t.assigned_to
             LEFT JOIN goods_receipt_notes g ON g.id = t.grn_id
             LEFT JOIN production_orders po ON po.id = t.production_order_id
             WHERE ($1::int IS NULL OR t.company_id=$1)`;
    if (source_type === 'production') q += ` AND t.source_type IN ('production_order','production_operation')`;
    else if (source_type)    { params.push(source_type);         q += ` AND t.source_type=$${params.length}`; }
    if (req.query.q)         { params.push('%' + req.query.q + '%'); q += ` AND (t.test_name ILIKE $${params.length} OR t.item_name ILIKE $${params.length} OR g.grn_number ILIKE $${params.length} OR t.batch_number ILIKE $${params.length})`; }
    if (req.query.from)      { params.push(req.query.from);      q += ` AND t.created_at >= $${params.length}::date`; }
    if (req.query.to)        { params.push(req.query.to);        q += ` AND t.created_at < $${params.length}::date + INTERVAL '1 day'`; }
    if (source_id)           { params.push(source_id);           q += ` AND t.source_id=$${params.length}`; }
    if (grn_id)              { params.push(grn_id);              q += ` AND t.grn_id=$${params.length}`; }
    if (production_order_id) { params.push(production_order_id); q += ` AND t.production_order_id=$${params.length}`; }
    if (operation_id)        { params.push(operation_id);        q += ` AND t.operation_id=$${params.length}`; }
    if (status)              { params.push(status);              q += ` AND t.status=$${params.length}`; }
    if (result)              { params.push(result);              q += ` AND t.result=$${params.length}`; }
    if (stage)               { params.push(stage);               q += ` AND t.stage=$${params.length}`; }
    params.push(Math.min(parseInt(limit) || 200, 2000)); q += ` ORDER BY t.created_at DESC LIMIT $${params.length}`;
    const { rows } = await pool.query(q, params);
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// GET /quality/tests/summary — pending/pass/fail counts (Quality dept worklist)
router.get('/tests/summary', requirePermission('quality', 'view'), canView, async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE result='pending') AS pending,
         COUNT(*) FILTER (WHERE result='pass') AS passed,
         COUNT(*) FILTER (WHERE result='fail') AS failed,
         COUNT(*) FILTER (WHERE source_type='grn') AS material_tests,
         COUNT(*) FILTER (WHERE source_type IN ('production_operation','production_order')) AS production_tests
       FROM quality_tests WHERE ($1::int IS NULL OR company_id=$1)`, [companyId]);
    res.json({ success: true, data: rows[0] });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Normalise + insert one test row
async function insertQualityTest(t, companyId, userId) {
  const grn_id = t.grn_id || (t.source_type === 'grn' ? t.source_id : null) || null;
  const operation_id = t.operation_id || (t.source_type === 'production_operation' ? t.source_id : null) || null;
  // quality_tests.stage is IQC | IPQC | FQC | PDI; a supplier-stage test is an incoming one here.
  const rawStage = String(t.stage || '').trim().toUpperCase();
  const stage = rawStage === 'PDI' ? 'PDI' : ({ SUPPLIER: 'IQC' }[normStage(rawStage)] || normStage(rawStage) || (t.source_type === 'grn' ? 'IQC' : 'IPQC'));
  const { rows } = await pool.query(
    `INSERT INTO quality_tests
       (company_id, source_type, source_id, grn_id, production_order_id, operation_id, item_id, item_name,
        batch_number, stage, test_name, test_method, parameter, spec_min, spec_max, unit, expected_value,
        is_mandatory, assigned_to, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
    [companyId, t.source_type, t.source_id || grn_id || operation_id || null, grn_id,
     t.production_order_id || null, operation_id, t.item_id || null, t.item_name || null,
     t.batch_number || null, stage, t.test_name, t.test_method || null, t.parameter || null,
     t.spec_min ?? null, t.spec_max ?? null, t.unit || null, t.expected_value || null,
     t.is_mandatory !== false, t.assigned_to || null, userId]
  );
  return rows[0];
}

// POST /quality/tests — create one test or a batch { tests: [...] }
router.post('/tests', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const userId = uid(req);
    const list = Array.isArray(req.body.tests) ? req.body.tests : [req.body];
    if (!list.length || list.some(t => !t.test_name || !t.source_type)) {
      return res.status(400).json({ success: false, error: 'each test needs test_name and source_type' });
    }
    const created = [];
    for (const t of list) created.push(await insertQualityTest(t, companyId, userId));
    // Roll parent status to at least 'pending'
    await rollupQualityStatus({ grn_id: created[0].grn_id, operation_id: created[0].operation_id });
    logAudit({ userId, module: 'quality', recordId: created[0].id, recordType: 'quality_test', action: 'create', newData: { count: created.length, source_type: list[0].source_type }, req });
    res.status(201).json({ success: true, data: created });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// POST /quality/tests/from-grn/:grnId — link a stores material lot to Quality by
// seeding one pending test per GRN line item, and flag the GRN for inspection
router.post('/tests/from-grn/:grnId', requirePermission('quality', 'add'), canCreate, async (req, res) => {
  try {
    const companyId = cid(req);
    const userId = uid(req);
    const grnId = parseInt(req.params.grnId, 10);
    const { assigned_to, tests: customTests } = req.body;
    const grn = await pool.query('SELECT id, grn_number FROM goods_receipt_notes WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)', [grnId, companyId]);
    if (!grn.rows.length) return res.status(404).json({ success: false, error: 'GRN not found' });
    const items = await pool.query(
      `SELECT gi.item_id, ii.item_name
       FROM grn_items gi LEFT JOIN inventory_items ii ON ii.id = gi.item_id WHERE gi.grn_id=$1`, [grnId]);
    const created = [];
    if (Array.isArray(customTests) && customTests.length) {
      for (const t of customTests) {
        created.push(await insertQualityTest({ ...t, source_type: 'grn', grn_id: grnId, assigned_to: t.assigned_to || assigned_to }, companyId, userId));
      }
    } else {
      // Default: one incoming-quality check per received item
      const lines = items.rows.length ? items.rows : [{ item_id: null, item_name: 'Received material' }];
      for (const it of lines) {
        created.push(await insertQualityTest({
          source_type: 'grn', grn_id: grnId, item_id: it.item_id, item_name: it.item_name,
          stage: 'IQC', test_name: `Incoming quality check — ${it.item_name || 'material'}`,
          assigned_to,
        }, companyId, userId));
      }
    }
    await pool.query(`UPDATE goods_receipt_notes SET quality_status='pending', updated_at=NOW() WHERE id=$1`, [grnId]).catch(() => {});
    logAudit({ userId, module: 'quality', recordId: grnId, recordType: 'grn', action: 'send_to_quality', newData: { grn_number: grn.rows[0].grn_number, tests: created.length }, req });
    res.status(201).json({ success: true, data: created });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// PUT /quality/tests/:id — record a reading / result; auto-evaluate + auto-NCR on fail
router.put('/tests/:id', requirePermission('quality', 'edit'), canCreate, captureBefore('quality_tests'), async (req, res) => {
  try {
    const companyId = cid(req);
    const userId = uid(req);
    const { actual_value, remarks, assigned_to, test_name, parameter, spec_min, spec_max, unit, expected_value, test_method, is_mandatory } = req.body;
    let { result, status } = req.body;
    const cur = await pool.query('SELECT * FROM quality_tests WHERE id=$1 AND ($2::int IS NULL OR company_id=$2)', [req.params.id, companyId]);
    if (!cur.rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    const row = cur.rows[0];
    const effSpecMin = spec_min !== undefined ? spec_min : row.spec_min;
    const effSpecMax = spec_max !== undefined ? spec_max : row.spec_max;
    const effExpected = expected_value !== undefined ? expected_value : row.expected_value;
    // Auto-evaluate result from the reading unless caller set it explicitly
    if (result === undefined && actual_value !== undefined) {
      result = evaluateTestResult({ actual_value, spec_min: effSpecMin, spec_max: effSpecMax, expected_value: effExpected });
    }
    if (status === undefined && result && result !== 'pending') status = 'completed';
    const testedName = (await pool.query('SELECT name FROM employees WHERE id=$1', [userId]).catch(() => ({ rows: [] }))).rows[0]?.name || req.user?.name || null;
    const { rows } = await pool.query(
      `UPDATE quality_tests SET
         actual_value=COALESCE($1,actual_value), result=COALESCE($2,result), status=COALESCE($3,status),
         remarks=COALESCE($4,remarks), assigned_to=COALESCE($5,assigned_to), test_name=COALESCE($6,test_name),
         parameter=COALESCE($7,parameter), spec_min=$8, spec_max=$9, unit=COALESCE($10,unit),
         expected_value=COALESCE($11,expected_value), test_method=COALESCE($12,test_method),
         is_mandatory=COALESCE($13,is_mandatory),
         tested_by=CASE WHEN $2 IS NOT NULL THEN $14 ELSE tested_by END,
         tested_by_name=CASE WHEN $2 IS NOT NULL THEN $15 ELSE tested_by_name END,
         tested_at=CASE WHEN $2 IS NOT NULL AND $2<>'pending' THEN NOW() ELSE tested_at END,
         updated_at=NOW()
       WHERE id=$16 RETURNING *`,
      [actual_value ?? null, result ?? null, status ?? null, remarks ?? null, assigned_to ?? null,
       test_name ?? null, parameter ?? null, effSpecMin ?? null, effSpecMax ?? null, unit ?? null,
       effExpected ?? null, test_method ?? null, is_mandatory ?? null, userId, testedName, req.params.id]
    );
    const updated = rows[0];
    // Hold the parent production order + auto-NCR on failure (NCR governed by quality_settings)
    let autoNcr = null;
    if (result === 'fail' && row.result !== 'fail') {
      if (updated.production_order_id) await holdProductionOrderOnQcFail('production_order', updated.production_order_id);
      else if (updated.operation_id) await holdProductionOrderOnQcFail('production_operation', updated.operation_id);
      const settings = await pool.query('SELECT iqc_auto_ncr_on_fail, ncr_auto_number_prefix FROM quality_settings WHERE company_id=$1', [companyId]).catch(() => ({ rows: [] }));
      if (settings.rows[0]?.iqc_auto_ncr_on_fail) {
        const prefix = settings.rows[0]?.ncr_auto_number_prefix || 'NCR';
        const ncrNum = `${prefix}-${new Date().getFullYear()}-${String(Date.now()).slice(-5)}`;
        const source = updated.source_type === 'grn' ? 'procurement' : 'production';
        // Must mirror holdProductionOrderOnQcFail's branching two lines above
        // (production_order_id takes priority over operation_id) — hasOpenNcr()
        // in execution.routes.js only ever matches ('production_order', <order
        // id>) or ('production_operation', <a real production_operations.id>).
        // This used to hardcode 'production_operation' with reference_id =
        // source_id for every non-GRN failure, so an order-level test (no
        // operation_id) raised an NCR tagged with the order's own id under the
        // wrong reference_type — hasOpenNcr's subquery could never match it
        // back to a production_operations row, so the stop-ship gate could
        // never see it and the hold was trivially clearable.
        const refType = updated.source_type === 'grn' ? 'grn'
          : updated.production_order_id ? 'production_order'
          : 'production_operation';
        const refId = updated.source_type === 'grn' ? (updated.source_id || updated.operation_id)
          : updated.production_order_id ? updated.production_order_id
          : (updated.operation_id || updated.source_id);
        const src = await vendorOfGrn(updated.grn_id);
        const nr = await pool.query(
          `INSERT INTO ncr_reports (title, description, ncr_number, detected_by, reference_type, reference_id, grn_id, po_id, vendor_id, severity, source, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'major',$10,$11) RETURNING *`,
          [`Quality test failed — ${updated.test_name}`,
           `Test "${updated.test_name}" failed. Reading: ${actual_value ?? ''} ${updated.unit || ''}. ${remarks || ''}`.trim(),
           ncrNum, testedName, refType, refId, updated.grn_id || null, src?.po_id ?? null, src?.vendor_id ?? null, source, companyId]
        ).catch(() => ({ rows: [] }));
        if (nr.rows[0]) {
          autoNcr = nr.rows[0];
          await pool.query('UPDATE quality_tests SET ncr_id=$1 WHERE id=$2', [autoNcr.id, updated.id]).catch(() => {});
        }
      }
    }
    await rollupQualityStatus({ grn_id: updated.grn_id, operation_id: updated.operation_id });
    logAudit({ userId, module: 'quality', recordId: updated.id, recordType: 'quality_test', action: 'result', newData: { result: updated.result }, req });
    res.json({ success: true, data: updated, auto_ncr: autoNcr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// DELETE /quality/tests/:id
router.delete('/tests/:id', requirePermission('quality', 'delete'), canManage, captureBefore('quality_tests'), async (req, res) => {
  try {
    const { rows } = await pool.query('DELETE FROM quality_tests WHERE id=$1 AND ($2::int IS NULL OR company_id=$2) RETURNING grn_id, operation_id', [req.params.id, cid(req)]);
    if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
    await rollupQualityStatus({ grn_id: rows[0].grn_id, operation_id: rows[0].operation_id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ── TRACEABILITY ────────────────────────────────────────────────────────── */
const TRACEABLE_TYPES = ['fat_report','sat_report','commissioning','serial','service_report','qc'];

router.get('/traceability/:entityType/:entityId/documents', requirePermission('quality', 'view'), canView, async (req, res) => {
  const { entityType, entityId } = req.params;
  if (!TRACEABLE_TYPES.includes(entityType)) return res.status(400).json({ error: `Unsupported entity type: ${entityType}` });
  try {
    const { rows } = await pool.query(
      'SELECT * FROM document_master WHERE linked_entity_type=$1 AND linked_entity_id=$2 AND deleted_at IS NULL ORDER BY revision DESC',
      [entityType, parseInt(entityId)]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/traceability/:entityType/:entityId/signatures', requirePermission('quality', 'view'), canView, async (req, res) => {
  const { entityType, entityId } = req.params;
  if (!TRACEABLE_TYPES.includes(entityType)) return res.status(400).json({ error: `Unsupported entity type: ${entityType}` });
  try {
    const { rows } = await pool.query(
      `SELECT s.*,(SELECT json_agg(al ORDER BY al.occurred_at) FROM signature_audit_log al WHERE al.signing_id=s.id) AS audit_trail
       FROM document_signings s WHERE s.linked_entity_type=$1 AND s.linked_entity_id=$2 ORDER BY s.created_at`,
      [entityType, parseInt(entityId)]
    );
    res.json({ success: true, data: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
