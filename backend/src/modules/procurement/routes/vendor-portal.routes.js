import express from 'express';
import pool from '../../../config/db.js';
import { companyOf } from '../../../shared/scope.js';
import { saveVendorScorecard } from '../services/vendorScorecard.service.js';
import { requireProcurement } from '../procurement.authz.js';

const router = express.Router();
const cid = req => companyOf(req);
const uid = req => req.user?.userId ?? req.user?.id ?? null;

const APPROVAL_FLOW = [
  { level: 1, name: 'SCM Review' },
  { level: 2, name: 'Quality Review' },
  { level: 3, name: 'Finance Review' },
  { level: 4, name: 'Management Approval' },
];

// ── GET /vendor-portal/registrations ─────────────────────────────────────────
router.get('/registrations', requireProcurement('view'), async (req, res) => {
  try {
    const { status, search } = req.query;
    const companyId = cid(req);
    const conds = [];
    const params = [];
    let idx = 1;
    if (companyId) { conds.push(`(company_id=$${idx++} OR company_id IS NULL)`); params.push(companyId); }
    if (status) { conds.push(`status=$${idx++}`); params.push(status); }
    if (search) { conds.push(`(vendor_name ILIKE $${idx} OR email ILIKE $${idx} OR gstin ILIKE $${idx})`); params.push(`%${search}%`); idx++; }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT * FROM vendor_registrations ${where} ORDER BY created_at DESC`, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /vendor-portal/registrations/:id ─────────────────────────────────────
router.get('/registrations/:id', requireProcurement('view'), async (req, res) => {
  try {
    const { rows: [vr] } = await pool.query(`SELECT * FROM vendor_registrations WHERE id=$1 AND ($2::int IS NULL OR company_id=$2 OR company_id IS NULL)`, [req.params.id, cid(req) ?? null]);
    if (!vr) return res.status(404).json({ error: 'Not found' });
    res.json(vr);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /vendor-portal/registrations — THE way staff add a vendor ──────────
// 14 Dec 26 (owner): Vendor Center had two ways in. Master "+ Add Vendor" wrote
// straight into `vendors` as active with no review (all 15 live vendors came in
// that way, none through approval), beside this registration, which goes
// SCM → Quality → Finance → Management. Now there is one: both buttons open the
// same form, it lands here, and the vendor reaches the master only when
// management approves (vendor-approval.routes → management-review). So this
// accepts the full field set the Master form used to write, and applies the
// same GSTIN/PAN checks POST /procurement/vendors did.
const REG_WRITABLE = [
  'vendor_name', 'vendor_type', 'category', 'products_services',
  'gstin', 'pan', 'msme_status', 'udyam_number', 'iec', 'cin',
  'bank_name', 'account_number', 'ifsc',
  'address', 'city', 'state', 'country', 'pincode',
  'contact_person', 'email', 'phone', 'website',
  'iso_certificates', 'quality_docs_link', 'nda_signed',
  'technical_capability', 'annual_turnover', 'num_employees', 'year_established',
  'lead_time_days', 'credit_limit', 'payment_terms_days',
];
const REG_NUMERIC = new Set(['annual_turnover', 'num_employees', 'year_established', 'lead_time_days', 'credit_limit', 'payment_terms_days']);
const REG_BOOL = new Set(['msme_status', 'nda_signed']);
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE   = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

router.post('/registrations', requireProcurement('add'), async (req, res) => {
  try {
    const body = req.body || {};
    const f = {};
    for (const col of REG_WRITABLE) {
      let v = body[col];
      if (typeof v === 'string') v = v.trim();
      if (v === '' || v === undefined) v = null;
      if (v !== null && REG_NUMERIC.has(col)) { const n = Number(v); v = Number.isFinite(n) ? n : null; }
      if (REG_BOOL.has(col)) v = v === true || v === 'true';
      if ((col === 'gstin' || col === 'pan') && v) v = String(v).toUpperCase();
      f[col] = v;
    }
    // The Master form called it postal_code; the registration calls it pincode.
    if (!f.pincode && body.postal_code) f.pincode = String(body.postal_code).trim() || null;

    if (!f.vendor_name) return res.status(400).json({ error: 'Vendor name is required.' });
    if (!f.email) return res.status(400).json({ error: 'Vendor e-mail is required — purchase orders and RFQs are sent to it.' });
    if (f.gstin && !GSTIN_RE.test(f.gstin)) {
      return res.status(400).json({ error: 'GSTIN must be 15 characters in the format 22AAAAA0000A1Z5. Leave it blank if the supplier is unregistered.' });
    }
    if (f.pan && !PAN_RE.test(f.pan)) {
      return res.status(400).json({ error: 'PAN must be 10 characters in the format AAAAA0000A. Leave it blank if it is not known.' });
    }

    const companyId = cid(req);

    // One supplier, one record: refuse a second registration for a vendor that
    // is already in the master or already waiting in the approval queue.
    const { rows: dupV } = await pool.query(`
      SELECT id, vendor_name, gstin FROM vendors
       WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1 OR company_id IS NULL)
         AND ((($2)::text IS NOT NULL AND UPPER(gstin) = $2) OR LOWER(TRIM(vendor_name)) = LOWER($3))
       LIMIT 1`, [companyId, f.gstin, f.vendor_name]);
    if (dupV.length) {
      return res.status(409).json({
        error: `${dupV[0].vendor_name} is already in the vendor master${dupV[0].gstin && dupV[0].gstin === f.gstin ? ` with GSTIN ${f.gstin}` : ''}. Edit that vendor instead.`,
        code: 'VENDOR_EXISTS', vendor_id: dupV[0].id,
      });
    }
    const { rows: dupR } = await pool.query(`
      SELECT id, vendor_name, status FROM vendor_registrations
       WHERE ($1::int IS NULL OR company_id = $1 OR company_id IS NULL)
         AND status NOT IN ('Approved', 'Rejected')
         AND ((($2)::text IS NOT NULL AND UPPER(gstin) = $2) OR LOWER(TRIM(vendor_name)) = LOWER($3))
       LIMIT 1`, [companyId, f.gstin, f.vendor_name]);
    if (dupR.length) {
      return res.status(409).json({
        error: `${dupR[0].vendor_name} is already waiting for approval (${dupR[0].status}).`,
        code: 'REGISTRATION_PENDING', registration_id: dupR[0].id,
      });
    }

    const cols = [...REG_WRITABLE, 'status', 'company_id', 'submitted_by'];
    const vals = [...REG_WRITABLE.map(c => f[c]), 'Submitted', companyId, uid(req)];
    const { rows: [vr] } = await pool.query(
      `INSERT INTO vendor_registrations (${cols.join(', ')})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      vals,
    );
    res.status(201).json({ message: 'Sent for approval — SCM review is next.', id: vr.id, status: vr.status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PUT /vendor-portal/registrations/:id/review — RETIRED 10 Dec 26 ─────────
// This was a second approval path beside Vendor Center → Registrations (the
// 4-stage review in vendor-approval.routes). The caller CHOSE the stage, so
// anyone with approve rights could pick 'management' first and create the
// vendor having passed no SCM/Quality/Finance check; it also had no company
// filter and no row lock. It now refuses and points at the real path.
router.put('/registrations/:id/review', requireProcurement('view'), (req, res) => {
  res.status(410).json({
    error: 'Registrations are reviewed in Vendor Center → Registrations, one stage at a time (SCM → Quality → Finance → Management).',
    code: 'USE_VENDOR_APPROVAL',
  });
});

// ── Vendor Scorecard CRUD ─────────────────────────────────────────────────────
router.get('/scorecards', requireProcurement('view', 'qc_manager', 'qc_engineer'), async (req, res) => {
  try {
    const { vendor_id, year, quarter } = req.query;
    const companyId = cid(req);
    const conds = [];
    const params = [];
    let idx = 1;
    if (companyId) { conds.push(`vs.company_id=$${idx++}`); params.push(companyId); }
    if (vendor_id) { conds.push(`vs.vendor_id=$${idx++}`); params.push(vendor_id); }
    if (year) { conds.push(`vs.period_year=$${idx++}`); params.push(year); }
    if (quarter) { conds.push(`vs.period_quarter=$${idx++}`); params.push(quarter); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await pool.query(`
      SELECT vs.*, v.vendor_name, v.category
      FROM vendor_scorecards vs
      LEFT JOIN vendors v ON v.id = vs.vendor_id
      ${where}
      ORDER BY vs.period_year DESC, vs.period_quarter DESC
    `, params);
    res.json(rows);
  } catch { res.json([]); }
});

router.post('/scorecards', requireProcurement('edit', 'qc_manager', 'qc_engineer'), async (req, res) => {
  try {
    // 10 Dec 26: one writer, one weighted formula (vendorScorecard.service.js) —
    // shared with Vendor 360, which used to overwrite this row with its own maths.
    const b = req.body || {};
    const sc = await saveVendorScorecard({
      companyId: cid(req), vendorId: b.vendor_id, year: b.period_year, quarter: b.period_quarter,
      scores: b, remarks: b.remarks, userId: uid(req),
    });
    res.status(201).json(sc);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ── Top vendors by score (for CEO dashboard) ──────────────────────────────────
router.get('/scorecards/top', requireProcurement('view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const cFilter = companyId ? `WHERE vs.company_id=${companyId}` : '';
    const { rows } = await pool.query(`
      SELECT v.vendor_name, v.category,
             AVG(vs.overall_score)::numeric(5,2) AS avg_score,
             vs.risk_rating,
             COUNT(vs.id) AS eval_count
      FROM vendor_scorecards vs
      JOIN vendors v ON v.id = vs.vendor_id
      ${cFilter}
      GROUP BY v.vendor_name, v.category, vs.risk_rating
      ORDER BY avg_score DESC LIMIT 10
    `);
    res.json(rows);
  } catch { res.json([]); }
});

export default router;
