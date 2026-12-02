// backend/src/modules/finance/tds.routes.js
import express from 'express';
import pool from '../../config/db.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { salaryDetailsForYear } from '../payroll/payrollCompliance.service.js';
import { computeTds, fyOfDate, quarterOfDate, TDS_SECTIONS, PAN_FORMAT } from './services/tdsCompute.service.js';
import { taxSettings, dueDateFor } from './services/taxCalendar.service.js';
import { consumeApproval } from './services/dailyPaymentRequest.service.js';

const router = express.Router();

// PC-01 D6 (04 Nov 26): the salary Form 138 / 24Q extract carries every
// employee's salary, PAN and TDS. It has its own narrow right,
// payroll_tds_extract:export, held by exactly the roles that reached it through
// finance:view before. It grants nothing else, and finance:view no longer opens
// it. Every other TDS route keeps the router-wide finance:view gate.
const SALARY_TDS_EXTRACT_PATHS = new Set(['/form24q', '/form24q-download']);
const salaryTdsExtract = requirePermission('payroll_tds_extract', 'export');
const financeView = requirePermission('finance', 'view');
// Express routing ignores case and a trailing slash, so the check does too —
// '/Form24Q/' must not slip past it into the finance:view branch.
const normalisedPath = (p) => (String(p || '').replace(/\/+$/, '') || '/').toLowerCase();
router.use((req, res, next) =>
  (SALARY_TDS_EXTRACT_PATHS.has(normalisedPath(req.path)) ? salaryTdsExtract : financeView)(req, res, next));

// The dev-only boot seed that lived here (1 Dec 26: removed) inserted five
// deductees with NO company_id whenever the table was empty, so they were
// invisible to every tenant and re-appeared after any cleanup.

// ── Helpers ───────────────────────────────────────────────────────────────────
function currentFY() {
  const now = new Date();
  const yr = now.getFullYear();
  const mo = now.getMonth() + 1;
  return mo >= 4 ? `${yr}-${yr + 1}` : `${yr - 1}-${yr}`;
}
const cidOf = (req) => companyOf(req) ?? req.scope?.company_id ?? null;
const fail = (res, http, error, code) => res.status(http).json({ error, ...(code ? { code } : {}) });
const BSR_RE = /^[0-9]{7}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Mask PAN: show first 2 + last 1 chars (AB*******K). Full PAN only on GET /deductees/:id.
function maskPAN(pan) {
  if (!pan || pan.length < 5) return pan;
  return pan[0] + pan[1] + '*'.repeat(pan.length - 3) + pan[pan.length - 1];
}

/** Validated deductee body. `existing` = the stored row when editing. */
async function deducteeBody(req, existing = null) {
  const b = req.body || {};
  const party_name = String(b.party_name ?? existing?.party_name ?? '').trim();
  const section = String(b.section ?? existing?.section ?? '').trim().toUpperCase();
  if (!party_name) return { error: 'Deductee name is required.' };
  if (!section) return { error: 'TDS section is required.' };
  if (section === '192') return { error: 'Salary TDS (section 192 / 392) comes from payroll — it is not entered here.' };
  // A masked PAN coming back from the list (AB*****K) means "unchanged".
  let pan = b.pan === undefined ? existing?.pan : String(b.pan || '').trim().toUpperCase();
  if (pan && pan.includes('*')) pan = existing?.pan ?? null;
  if (pan && !PAN_FORMAT.test(pan)) return { error: `PAN "${pan}" is not valid (format AAAAA9999A).` };
  const num = (v, d) => (v === undefined || v === '' || v === null ? d : Number(v));
  const master = TDS_SECTIONS[section] || {};
  const threshold = num(b.threshold_limit, existing?.threshold_limit ?? master.threshold ?? 30000);
  const rWith = num(b.rate_with_pan, existing?.rate_with_pan ?? master.rate_with_pan ?? 10);
  const rWithout = num(b.rate_without_pan, existing?.rate_without_pan ?? master.rate_without_pan ?? 20);
  for (const [k, v] of [['Threshold', threshold], ['Rate with PAN', rWith], ['Rate without PAN', rWithout]]) {
    if (!Number.isFinite(Number(v)) || Number(v) < 0) return { error: `${k} must be a number of 0 or more.` };
  }
  if (Number(rWith) > 100 || Number(rWithout) > 100) return { error: 'Rates are percentages — 100 at most.' };
  const type = b.deductee_type ?? existing?.deductee_type ?? 'company';
  if (!['individual', 'company', 'huf', 'firm'].includes(type)) return { error: 'Deductee type must be individual, company, HUF or firm.' };

  let vendor_id = b.vendor_id === undefined ? existing?.vendor_id ?? null : (b.vendor_id ? Number(b.vendor_id) : null);
  if (vendor_id) {
    const { rows: [v] } = await pool.query('SELECT id FROM vendors WHERE id = $1 AND company_id = $2', [vendor_id, cidOf(req)]);
    if (!v) return { error: 'That supplier is not in this company’s vendor master.' };
  }

  // Lower / nil deduction certificate (section 197).
  const ldc = {
    lower_deduction_cert_number: b.lower_deduction_cert_number === undefined ? existing?.lower_deduction_cert_number ?? null : (String(b.lower_deduction_cert_number || '').trim() || null),
    lower_deduction_rate:        b.lower_deduction_rate === undefined ? existing?.lower_deduction_rate ?? null : (b.lower_deduction_rate === '' || b.lower_deduction_rate === null ? null : Number(b.lower_deduction_rate)),
    lower_deduction_valid_from:  b.lower_deduction_valid_from === undefined ? existing?.lower_deduction_valid_from ?? null : (b.lower_deduction_valid_from || null),
    lower_deduction_valid_to:    b.lower_deduction_valid_to === undefined ? existing?.lower_deduction_valid_to ?? null : (b.lower_deduction_valid_to || null),
  };
  if (ldc.lower_deduction_cert_number) {
    if (ldc.lower_deduction_rate === null || !Number.isFinite(ldc.lower_deduction_rate) || ldc.lower_deduction_rate < 0 || ldc.lower_deduction_rate > 100) {
      return { error: 'Enter the rate on the lower-deduction certificate (0–100%).' };
    }
    if (!ldc.lower_deduction_valid_from || !ldc.lower_deduction_valid_to) return { error: 'Enter the certificate’s valid-from and valid-to dates.' };
    if (String(ldc.lower_deduction_valid_to).slice(0, 10) < String(ldc.lower_deduction_valid_from).slice(0, 10)) return { error: 'Certificate valid-to is before valid-from.' };
  } else {
    ldc.lower_deduction_rate = null; ldc.lower_deduction_valid_from = null; ldc.lower_deduction_valid_to = null;
  }
  return {
    value: {
      party_name, pan: pan || null, deductee_type: type, section, vendor_id,
      threshold_limit: Number(threshold), rate_with_pan: Number(rWith), rate_without_pan: Number(rWithout), ...ldc,
    },
  };
}

async function ownDeductee(id, companyId) {
  const { rows: [d] } = await pool.query('SELECT * FROM tds_deductees WHERE id = $1 AND company_id = $2', [id, companyId]);
  return d || null;
}

// ── GET /sections — the TDS section master (non-salary) ───────────────────────
router.get('/sections', (req, res) => {
  const out = {};
  for (const [k, v] of Object.entries(TDS_SECTIONS)) if (k !== '192') out[k] = v;
  res.json(out);
});

// ── GET /deductees ────────────────────────────────────────────────────────────
// ?include_inactive=1 also lists deactivated deductees (Deductees tab filter).
router.get('/deductees', async (req, res) => {
  const companyId = cidOf(req);
  const fy = req.query.financial_year || currentFY();
  try {
    const { rows } = await pool.query(`
      SELECT d.*, v.vendor_name, v.vendor_code,
        COALESCE(SUM(t.total_tds), 0)      AS tds_this_fy,
        COALESCE(SUM(t.payment_amount), 0) AS payments_this_fy,
        COUNT(t.id)::int                    AS transaction_count
      FROM tds_deductees d
      LEFT JOIN vendors v ON v.id = d.vendor_id
      LEFT JOIN tds_transactions t
        ON t.deductee_id = d.id AND t.financial_year = $1 AND t.company_id = d.company_id
      WHERE d.company_id = $2 AND d.deleted_at IS NULL
        AND ($3::boolean OR d.is_active = true)
      GROUP BY d.id, v.vendor_name, v.vendor_code
      ORDER BY d.is_active DESC, d.party_name
    `, [fy, companyId, req.query.include_inactive === '1']);
    return res.json(rows.map(r => ({ ...r, pan: maskPAN(r.pan) })));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /deductees/:id — full record (edit dialog), PAN unmasked ──────────────
router.get('/deductees/:id', async (req, res) => {
  try {
    const d = await ownDeductee(req.params.id, cidOf(req));
    if (!d) return fail(res, 404, 'Deductee not found');
    return res.json(d);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── POST /deductees ───────────────────────────────────────────────────────────
router.post('/deductees', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = cidOf(req);
  try {
    const r = await deducteeBody(req);
    if (r.error) return fail(res, 422, r.error);
    const v = r.value;
    const { rows: [dup] } = await pool.query(`
      SELECT id FROM tds_deductees
       WHERE company_id = $1 AND deleted_at IS NULL AND is_active AND section = $2
         AND ((pan IS NOT NULL AND pan = $3) OR LOWER(party_name) = LOWER($4))`,
      [companyId, v.section, v.pan, v.party_name]);
    if (dup) return fail(res, 409, `${v.party_name} is already a deductee under ${v.section}.`, 'DUPLICATE_DEDUCTEE');
    const { rows: [row] } = await pool.query(`
      INSERT INTO tds_deductees (party_name, pan, deductee_type, section, threshold_limit, rate_with_pan, rate_without_pan,
                                 vendor_id, lower_deduction_cert_number, lower_deduction_rate,
                                 lower_deduction_valid_from, lower_deduction_valid_to, company_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *
    `, [v.party_name, v.pan, v.deductee_type, v.section, v.threshold_limit, v.rate_with_pan, v.rate_without_pan,
        v.vendor_id, v.lower_deduction_cert_number, v.lower_deduction_rate, v.lower_deduction_valid_from, v.lower_deduction_valid_to, companyId]);
    return res.status(201).json(row);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── PUT /deductees/:id ────────────────────────────────────────────────────────
router.put('/deductees/:id', requirePermission('finance', 'edit'), captureBefore('tds_deductees'), async (req, res) => {
  const companyId = cidOf(req);
  try {
    const existing = await ownDeductee(req.params.id, companyId);
    if (!existing) return fail(res, 404, 'Deductee not found');
    const r = await deducteeBody(req, existing);
    if (r.error) return fail(res, 422, r.error);
    const v = r.value;
    const isActive = req.body.is_active === undefined ? existing.is_active : !!req.body.is_active;
    const { rows: [row] } = await pool.query(`
      UPDATE tds_deductees
         SET party_name=$1, pan=$2, deductee_type=$3, section=$4, threshold_limit=$5, rate_with_pan=$6, rate_without_pan=$7,
             vendor_id=$8, lower_deduction_cert_number=$9, lower_deduction_rate=$10,
             lower_deduction_valid_from=$11, lower_deduction_valid_to=$12, is_active=$13
       WHERE id=$14 AND company_id=$15 RETURNING *
    `, [v.party_name, v.pan, v.deductee_type, v.section, v.threshold_limit, v.rate_with_pan, v.rate_without_pan,
        v.vendor_id, v.lower_deduction_cert_number, v.lower_deduction_rate, v.lower_deduction_valid_from, v.lower_deduction_valid_to,
        isActive, req.params.id, companyId]);
    return res.json(row);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── DELETE /deductees/:id — remove, or deactivate when it has history ─────────
router.delete('/deductees/:id', requirePermission('finance', 'delete'), captureBefore('tds_deductees'), async (req, res) => {
  const companyId = cidOf(req);
  try {
    const d = await ownDeductee(req.params.id, companyId);
    if (!d) return fail(res, 404, 'Deductee not found');
    const { rows: [{ n }] } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM tds_transactions WHERE deductee_id = $1)
            + (SELECT COUNT(*) FROM form16a_records WHERE deductee_id = $1) AS n`, [d.id]);
    if (Number(n) > 0) {
      await pool.query('UPDATE tds_deductees SET is_active = false WHERE id = $1', [d.id]);
      return res.json({ deactivated: true, message: `${d.party_name} has TDS history, so it was deactivated instead of deleted.` });
    }
    await pool.query('DELETE FROM tds_deductees WHERE id = $1', [d.id]);
    return res.json({ deleted: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── GET /transactions ─────────────────────────────────────────────────────────
// Filters: deductee_id, quarter, financial_year, section, deposited, source
// (manual | bill | salary), q (name / PAN / challan).
router.get('/transactions', async (req, res) => {
  const { deductee_id, quarter, financial_year, deposited, section, source, q } = req.query;
  const companyId = cidOf(req);
  try {
    let query = `
      SELECT t.*,
             COALESCE(d.party_name, NULLIF(TRIM(CONCAT(e.first_name, ' ', e.last_name)), ''), 'Unlinked') AS party_name,
             COALESCE(d.pan, e.pan_number) AS pan,
             b.bill_number,
             CASE WHEN t.section = '192' THEN 'salary' WHEN t.bill_id IS NOT NULL THEN 'bill' ELSE 'manual' END AS source
      FROM tds_transactions t
      LEFT JOIN tds_deductees d ON d.id = t.deductee_id
      LEFT JOIN employees e ON e.id = t.employee_id
      LEFT JOIN bills b ON b.id = t.bill_id
      WHERE t.company_id = $1
    `;
    const params = [companyId];
    const add = (sql, v) => { params.push(v); query += sql.replace('$?', `$${params.length}`); };
    if (deductee_id)    add(' AND t.deductee_id = $?', deductee_id);
    if (quarter)        add(' AND t.quarter = $?', quarter);
    if (financial_year) add(' AND t.financial_year = $?', financial_year);
    if (section)        add(' AND t.section = $?', section);
    if (deposited !== undefined && deposited !== '') add(' AND COALESCE(t.deposited, false) = $?', deposited === 'true');
    if (source === 'salary') query += ` AND t.section = '192'`;
    if (source === 'bill')   query += ` AND t.bill_id IS NOT NULL AND t.section <> '192'`;
    if (source === 'manual') query += ` AND t.bill_id IS NULL AND t.section <> '192'`;
    if (q) {
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      query += ` AND (d.party_name ILIKE ${p} OR CONCAT(e.first_name, ' ', e.last_name) ILIKE ${p} OR t.challan_number ILIKE ${p} OR d.pan ILIKE ${p} OR b.bill_number ILIKE ${p})`;
    }
    query += ' ORDER BY t.payment_date DESC, t.id DESC';
    const { rows } = await pool.query(query, params);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /compute — preview only, writes nothing ──────────────────────────────
router.post('/compute', async (req, res) => {
  try {
    const r = await computeTds(pool, { companyId: cidOf(req), deductee_id: req.body.deductee_id, payment_amount: req.body.payment_amount, payment_date: req.body.payment_date });
    if (r.error) return fail(res, r.http || 400, r.error);
    return res.json(r.value);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /transactions ────────────────────────────────────────────────────────
// The amounts are computed HERE. The page used to send its own tds_amount /
// rate — recording without pressing Compute first stored ₹0 TDS, and any
// client could post whatever figures it liked.
router.post('/transactions', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = cidOf(req);
  const { deductee_id, payment_date, payment_amount, notes } = req.body || {};
  try {
    const r = await computeTds(pool, { companyId, deductee_id, payment_amount, payment_date });
    if (r.error) return fail(res, r.http || 400, r.error);
    const c = r.value;
    const { rows: [row] } = await pool.query(`
      INSERT INTO tds_transactions
        (deductee_id, section, payment_date, payment_amount, tds_rate, tds_amount,
         surcharge, education_cess, total_tds, deposited, quarter, financial_year, company_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11,$12)
      RETURNING *
    `, [c.deductee.id, c.section, c.payment_date, c.payment_amount, c.tds_rate, c.tds_amount,
        c.surcharge, c.education_cess, c.total_tds, quarterOfDate(c.payment_date), fyOfDate(c.payment_date), companyId]);
    void notes;
    return res.status(201).json({ ...row, computation: c });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

async function ownEditableTxn(id, companyId) {
  const { rows: [t] } = await pool.query('SELECT * FROM tds_transactions WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!t) return { http: 404, error: 'Transaction not found' };
  if (t.deposited) return { http: 409, error: 'This TDS is already deposited — it cannot be changed.' };
  if (t.section === '192') return { http: 409, error: 'Salary TDS comes from payroll — change it there.' };
  if (t.bill_id) return { http: 409, error: 'This TDS was deducted on a supplier bill — change the bill instead.' };
  return { t };
}

// ── PUT /transactions/:id — change date / amount of an undeposited entry ──────
router.put('/transactions/:id', requirePermission('finance', 'edit'), captureBefore('tds_transactions'), async (req, res) => {
  const companyId = cidOf(req);
  try {
    const own = await ownEditableTxn(req.params.id, companyId);
    if (own.error) return fail(res, own.http, own.error);
    const t = own.t;
    const r = await computeTds(pool, {
      companyId, deductee_id: req.body.deductee_id ?? t.deductee_id,
      payment_amount: req.body.payment_amount ?? t.payment_amount,
      payment_date: req.body.payment_date ?? String(t.payment_date instanceof Date ? t.payment_date.toLocaleDateString('en-CA') : t.payment_date).slice(0, 10),
      excludeTxnId: t.id,
    });
    if (r.error) return fail(res, r.http || 400, r.error);
    const c = r.value;
    const { rows: [row] } = await pool.query(`
      UPDATE tds_transactions
         SET deductee_id=$1, section=$2, payment_date=$3, payment_amount=$4, tds_rate=$5, tds_amount=$6,
             surcharge=$7, education_cess=$8, total_tds=$9, quarter=$10, financial_year=$11
       WHERE id=$12 AND company_id=$13 RETURNING *`,
    [c.deductee.id, c.section, c.payment_date, c.payment_amount, c.tds_rate, c.tds_amount, c.surcharge, c.education_cess, c.total_tds,
      quarterOfDate(c.payment_date), fyOfDate(c.payment_date), t.id, companyId]);
    return res.json({ ...row, computation: c });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── DELETE /transactions/:id — undeposited manual entries only ────────────────
router.delete('/transactions/:id', requirePermission('finance', 'delete'), captureBefore('tds_transactions'), async (req, res) => {
  const companyId = cidOf(req);
  try {
    const own = await ownEditableTxn(req.params.id, companyId);
    if (own.error) return fail(res, own.http, own.error);
    await pool.query('DELETE FROM tds_transactions WHERE id = $1 AND company_id = $2', [own.t.id, companyId]);
    return res.json({ deleted: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── POST /transactions/:id/mark-deposited ─────────────────────────────────────
// Was unscoped (any tenant's row by id) and accepted an empty challan.
router.post('/transactions/:id/mark-deposited', requirePermission('finance', 'approve'), async (req, res) => {
  const companyId = cidOf(req);
  const challan_number = String(req.body?.challan_number || '').trim();
  const bsr_code = String(req.body?.bsr_code || '').trim();
  const challan_date = String(req.body?.challan_date || '').slice(0, 10);
  if (!challan_number) return fail(res, 422, 'Enter the challan serial number.');
  if (!BSR_RE.test(bsr_code)) return fail(res, 422, 'BSR code is the 7-digit bank branch code on the challan.');
  if (!DATE_RE.test(challan_date)) return fail(res, 422, 'Enter the challan date.');
  try {
    const { rows: [t] } = await pool.query('SELECT id, deposited, payment_date FROM tds_transactions WHERE id = $1 AND company_id = $2', [req.params.id, companyId]);
    if (!t) return fail(res, 404, 'Transaction not found');
    if (t.deposited) return fail(res, 409, 'Already marked deposited.');
    const paid = t.payment_date instanceof Date ? t.payment_date.toLocaleDateString('en-CA') : String(t.payment_date).slice(0, 10);
    if (challan_date < paid) return fail(res, 422, 'The challan date is before the payment the TDS was deducted on.');
    // Daily Payment Request: the super admin must have approved this deposit.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [locked] } = await client.query(
        `SELECT id, deposited, COALESCE(NULLIF(total_tds, 0), tds_amount) AS due FROM tds_transactions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [t.id, companyId]);
      if (locked.deposited) { await client.query('ROLLBACK'); return fail(res, 409, 'Already marked deposited.'); }
      await consumeApproval(client, { companyId, type: 'tds', sourceId: t.id, amount: Number(locked.due) || null,
        reference: challan_number, userId: req.user?.userId ?? req.user?.id ?? null, label: `This TDS deposit` });
      const { rows: [row] } = await client.query(`
        UPDATE tds_transactions
        SET deposited=true, challan_number=$1, challan_date=$2, bsr_code=$3
        WHERE id=$4 AND company_id=$5 RETURNING *
      `, [challan_number, challan_date, bsr_code, t.id, companyId]);
      await client.query('COMMIT');
      return res.json(row);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (String(e.code || '').startsWith('PAYMENT_')) return res.status(e.status).json({ code: e.code, error: e.message });
      throw e;
    } finally { client.release(); }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /quarterly-summary ────────────────────────────────────────────────────
// by_quarter and by_section carry the SAME field names (total_payment,
// total_tds_deducted, total_deposited, pending_amount). The page read
// total_payments / pending_amount from rows that had total_payment /
// pending_deposit, so every section row showed ₹0. ?quarter= narrows by_section.
router.get('/quarterly-summary', async (req, res) => {
  const fy = req.query.financial_year || currentFY();
  const quarter = req.query.quarter || null;
  const source = ['salary', 'non_salary'].includes(req.query.source) ? req.query.source : 'all';
  const companyId = cidOf(req);
  const srcSql = source === 'salary' ? `AND section = '192'` : source === 'non_salary' ? `AND section <> '192'` : '';
  try {
    const sums = `
        COALESCE(SUM(payment_amount), 0)::float                                       AS total_payment,
        COALESCE(SUM(total_tds), 0)::float                                            AS total_tds_deducted,
        COALESCE(SUM(CASE WHEN deposited THEN total_tds ELSE 0 END), 0)::float        AS total_deposited,
        COALESCE(SUM(CASE WHEN NOT COALESCE(deposited,false) THEN total_tds ELSE 0 END), 0)::float AS pending_amount,
        COALESCE(SUM(CASE WHEN NOT COALESCE(deposited,false) THEN total_tds ELSE 0 END), 0)::float AS pending_deposit,
        COUNT(*)::int                                                                 AS entries`;
    const { rows: byQuarter } = await pool.query(`
      SELECT quarter, ${sums}
      FROM tds_transactions
      WHERE financial_year = $1 AND company_id = $2 ${srcSql}
      GROUP BY quarter ORDER BY quarter
    `, [fy, companyId]);
    const { rows: bySection } = await pool.query(`
      SELECT section, ${sums}
      FROM tds_transactions
      WHERE financial_year = $1 AND company_id = $2 AND ($3::varchar IS NULL OR quarter = $3) ${srcSql}
      GROUP BY section ORDER BY section
    `, [fy, companyId, quarter]);
    const scope = quarter ? byQuarter.filter(r => r.quarter === quarter) : byQuarter;
    const total = (k) => scope.reduce((s, r) => s + Number(r[k] || 0), 0);
    return res.json({
      financial_year: fy,
      quarter,
      source,
      by_quarter: ['Q1', 'Q2', 'Q3', 'Q4'].map(qq => byQuarter.find(r => r.quarter === qq) || { quarter: qq, total_payment: 0, total_tds_deducted: 0, total_deposited: 0, pending_amount: 0, pending_deposit: 0, entries: 0 }),
      by_section: bySection,
      total_payment: total('total_payment'),
      total_tds_deducted: total('total_tds_deducted'),
      total_deposited: total('total_deposited'),
      pending_amount: total('pending_amount'),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /form16a/generate ────────────────────────────────────────────────────
// Company-scoped; refuses a quarter with no deducted TDS or with TDS still to
// deposit (Form 16A certifies DEPOSITED tax — it quotes the challans).
// Re-generating the same deductee/FY/quarter replaces the earlier certificate
// instead of piling up copies.
router.post('/form16a/generate', requirePermission('finance', 'add'), async (req, res) => {
  const { deductee_id, financial_year, quarter } = req.body || {};
  const companyId = cidOf(req);
  if (!['Q1', 'Q2', 'Q3', 'Q4'].includes(quarter)) return fail(res, 422, 'Choose the quarter.');
  try {
    const fy = financial_year || currentFY();
    const deductee = await ownDeductee(deductee_id, companyId);
    if (!deductee) return fail(res, 404, 'Deductee not found');

    const { rows: [company] } = await pool.query(`
      SELECT name, COALESCE(address, '') AS address, COALESCE(tan, '') AS tan, COALESCE(pan, '') AS pan,
             COALESCE(city, '') AS city, COALESCE(state, '') AS state, COALESCE(pincode, '') AS pincode
        FROM companies WHERE id = $1`, [companyId]);
    if (!company?.tan) return fail(res, 422, 'The company TAN is not set — add it in Settings → Company Profile first.', 'TAN_MISSING');

    const { rows: txns } = await pool.query(`
      SELECT * FROM tds_transactions
      WHERE deductee_id=$1 AND financial_year=$2 AND quarter=$3 AND company_id=$4
      ORDER BY payment_date
    `, [deductee.id, fy, quarter, companyId]);
    if (!txns.length) return fail(res, 422, `No TDS was deducted from ${deductee.party_name} in ${quarter} ${fy}.`);
    const pending = txns.filter(t => !t.deposited);
    if (pending.length) return fail(res, 422, `${pending.length} deduction(s) in ${quarter} are not deposited yet — mark them deposited with the challan first.`, 'TDS_NOT_DEPOSITED');

    const totalPayment = txns.reduce((s, t) => s + parseFloat(t.payment_amount || 0), 0);
    const totalTds     = txns.reduce((s, t) => s + parseFloat(t.total_tds || 0), 0);
    const certNumber   = `16A/${fy}/${quarter}/${deductee.id}`;
    const certificateData = {
      certificate_number: certNumber,
      financial_year: fy,
      quarter,
      deductor_details: {
        name: company.name,
        address: [company.address, company.city, company.state, company.pincode].filter(Boolean).join(', '),
        tan: company.tan,
        pan: company.pan || null,
      },
      deductee: { name: deductee.party_name, pan: deductee.pan || 'PANNOTAVBL' },
      section: deductee.section,
      payment_wise_table: txns.map((t, i) => ({
        sno: i + 1,
        payment_date: t.payment_date,
        amount_paid: parseFloat(t.payment_amount),
        tds_deducted: parseFloat(t.total_tds),
        tds_deposited: parseFloat(t.total_tds),
        date_of_deposit: t.challan_date,
        challan_number: t.challan_number,
        bsr_code: t.bsr_code,
      })),
      total_payment: totalPayment,
      total_tds: totalTds,
      generated_at: new Date().toISOString(),
    };

    await pool.query(`DELETE FROM form16a_records WHERE company_id = $1 AND deductee_id = $2 AND financial_year = $3 AND quarter = $4`,
      [companyId, deductee.id, fy, quarter]);
    const { rows: [cert] } = await pool.query(`
      INSERT INTO form16a_records
        (deductee_id, financial_year, quarter, certificate_number, issued_date, total_payment, total_tds, status, certificate_data, company_id)
      VALUES ($1,$2,$3,$4,CURRENT_DATE,$5,$6,'issued',$7,$8)
      RETURNING *
    `, [deductee.id, fy, quarter, certNumber, totalPayment, totalTds, JSON.stringify(certificateData), companyId]);

    return res.status(201).json({ ...cert, party_name: deductee.party_name, certificate_data: certificateData });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /form16a ──────────────────────────────────────────────────────────────
// Was unscoped: every tenant's certificates. Filters: financial_year, quarter, deductee_id.
router.get('/form16a', async (req, res) => {
  const { financial_year, quarter, deductee_id } = req.query;
  try {
    const { rows } = await pool.query(`
      SELECT f.*, d.party_name, d.section
      FROM form16a_records f
      LEFT JOIN tds_deductees d ON d.id = f.deductee_id
      WHERE f.company_id = $1
        AND ($2::varchar IS NULL OR f.financial_year = $2)
        AND ($3::varchar IS NULL OR f.quarter = $3)
        AND ($4::int IS NULL OR f.deductee_id = $4)
      ORDER BY f.created_at DESC
    `, [cidOf(req), financial_year || null, quarter || null, deductee_id ? Number(deductee_id) : null]);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /26as-summary/:deducteeId ─────────────────────────────────────────────
router.get('/26as-summary/:deducteeId', async (req, res) => {
  const fy = req.query.financial_year || currentFY();
  const companyId = cidOf(req);
  try {
    const deductee = await ownDeductee(req.params.deducteeId, companyId);
    if (!deductee) return fail(res, 404, 'Deductee not found');
    const { rows: txns } = await pool.query(`
      SELECT * FROM tds_transactions
      WHERE deductee_id=$1 AND financial_year=$2 AND company_id=$3
      ORDER BY quarter, payment_date
    `, [deductee.id, fy, companyId]);

    const quarterMap = {};
    for (const t of txns) {
      if (!quarterMap[t.quarter]) {
        quarterMap[t.quarter] = { quarter: t.quarter, transactions: [], total_payment: 0, total_tds: 0, deposited_amount: 0 };
      }
      quarterMap[t.quarter].transactions.push(t);
      quarterMap[t.quarter].total_payment   += parseFloat(t.payment_amount || 0);
      quarterMap[t.quarter].total_tds       += parseFloat(t.total_tds || 0);
      if (t.deposited) quarterMap[t.quarter].deposited_amount += parseFloat(t.total_tds || 0);
    }

    return res.json({ deductee: { ...deductee, pan: maskPAN(deductee.pan) }, financial_year: fy, quarters: Object.values(quarterMap) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /compliance-calendar ──────────────────────────────────────────────────
// TDS deposit dues (company-scoped; the due day comes from Tax & Compliance →
// Settings, March = 30 April) + the quarterly return due dates. The old version
// summed every tenant's undeposited TDS.
router.get('/compliance-calendar', async (req, res) => {
  const companyId = cidOf(req);
  try {
    const settings = await taxSettings(pool, companyId);
    const today = new Date().toLocaleDateString('en-CA');
    const { rows: pending } = await pool.query(`
      SELECT EXTRACT(MONTH FROM payment_date)::int AS m, EXTRACT(YEAR FROM payment_date)::int AS y,
             section, COALESCE(SUM(total_tds), 0)::float AS amount_due
        FROM tds_transactions
       WHERE company_id = $1 AND NOT COALESCE(deposited, false)
       GROUP BY 1, 2, 3 ORDER BY 2, 1, 3`, [companyId]);
    const status = (due) => (due < today ? 'overdue' : due === today ? 'due_today' : 'upcoming');
    const days = (due) => Math.round((new Date(`${due}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000);
    const calendar = pending.map(p => {
      const due = dueDateFor('tds_deposit', p.y, p.m, settings);
      return { due_date: due, kind: 'tds_deposit', description: `TDS deposit — section ${p.section} for ${new Date(p.y, p.m - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' })}`,
        amount_due: p.amount_due, section: p.section, status: status(due), days_remaining: days(due) };
    });
    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    for (const [q, due] of [['Q1', `${fyStart}-07-31`], ['Q2', `${fyStart}-10-31`], ['Q3', `${fyStart + 1}-01-31`], ['Q4', `${fyStart + 1}-05-31`]]) {
      calendar.push({ due_date: due, kind: 'tds_return', description: `Form 26Q / Form 138 — ${q} ${fyStart}-${String(fyStart + 1).slice(2)} return`, amount_due: 0, status: status(due), days_remaining: days(due) });
    }
    return res.json(calendar.sort((a, b) => a.due_date.localeCompare(b.due_date)));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /194q-tracker — cumulative purchase tracking per vendor per FY ────────
// Section 194Q: buyer turnover > ₹10 Cr must deduct 0.1% TDS when purchases
// from a single seller cross ₹50L (5,000,000) in a financial year.
router.get('/194q-tracker', async (req, res) => {
  const fy = req.query.financial_year || currentFY();
  const threshold = 5000000; // ₹50 lakhs
  try {
    // Aggregate purchases from bills grouped by supplier (supplier_id) for the FY
    const fyStart = fy.split('-')[0];
    const startDate = `${fyStart}-04-01`;
    const endDate   = `${parseInt(fyStart) + 1}-03-31`;

    const { rows } = await pool.query(`
      SELECT
        b.supplier_id,
        COALESCE(p.name, b.party_name, 'Unknown') AS supplier_name,
        COALESCE(p.pan, '')                              AS pan,
        COALESCE(p.gstin, '')                            AS gstin,
        COUNT(b.id)                                      AS invoice_count,
        COALESCE(SUM(b.subtotal), 0)                     AS taxable_purchases,
        COALESCE(SUM(b.total_amount), 0)                 AS total_purchases,
        CASE WHEN COALESCE(SUM(b.subtotal), 0) >= $1
          THEN true ELSE false END                        AS threshold_crossed,
        CASE WHEN COALESCE(SUM(b.subtotal), 0) >= $1
          THEN ROUND(COALESCE(SUM(b.subtotal), 0) * 0.001, 2)
          ELSE 0 END                                      AS tds_applicable,
        COALESCE(
          (SELECT SUM(t.tds_amount) FROM tds_transactions t
           JOIN bills tb ON tb.id = t.bill_id
           WHERE tb.supplier_id = b.supplier_id
             AND t.section  = '194Q'
             AND t.company_id = $5
             AND t.financial_year = $2), 0
        )                                                  AS tds_already_deducted
      FROM bills b
      LEFT JOIN parties p ON p.id = b.supplier_id
      WHERE b.bill_date BETWEEN $3 AND $4
        AND b.deleted_at IS NULL
        AND b.company_id = $5
        AND LOWER(COALESCE(b.status, '')) NOT IN ('draft', 'cancelled', 'rejected')
        AND b.supplier_id IS NOT NULL
      GROUP BY b.supplier_id, p.name, b.party_name, p.pan, p.gstin
      ORDER BY total_purchases DESC
    `, [threshold, fy, startDate, endDate, cidOf(req)]);

    return res.json({
      financial_year: fy,
      threshold_limit: threshold,
      vendors: rows.map(r => ({
        ...r,
        taxable_purchases:   parseFloat(r.taxable_purchases),
        total_purchases:     parseFloat(r.total_purchases),
        tds_applicable:      parseFloat(r.tds_applicable),
        tds_already_deducted:parseFloat(r.tds_already_deducted),
        tds_balance_due:     Math.max(0, parseFloat(r.tds_applicable) - parseFloat(r.tds_already_deducted)),
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /form26q — structured data for Form 26Q TRACES filing ─────────────────
// Generates the quarter-wise data in the format required for NSDL RPU software.
// The frontend can use this to pre-fill the TRACES return or export to CSV/Excel.
router.get('/form26q', async (req, res) => {
  const { financial_year, quarter } = req.query;
  const fy  = financial_year || currentFY();
  const qtr = quarter;       // e.g. 'Q1', 'Q2', 'Q3', 'Q4' — if omitted, all quarters
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;

  try {
    const { rows: txns } = await pool.query(`
      SELECT
        t.id,
        t.section,
        t.payment_date,
        t.payment_amount,
        t.tds_rate,
        t.tds_amount,
        t.surcharge,
        t.education_cess,
        t.total_tds,
        t.challan_number,
        t.challan_date,
        t.bsr_code,
        t.deposited,
        t.quarter,
        t.financial_year,
        d.party_name      AS deductee_name,
        d.pan             AS deductee_pan,
        d.deductee_type,
        d.section         AS master_section
      FROM tds_transactions t
      LEFT JOIN tds_deductees d ON d.id = t.deductee_id
      WHERE t.financial_year = $1
        AND ($2::varchar IS NULL OR t.quarter = $2)
        AND t.section != '192'
        AND t.company_id = $3
      ORDER BY t.quarter, t.section, t.payment_date
    `, [fy, qtr || null, companyId]);

    // Group by quarter → section
    const quarterMap = {};
    for (const t of txns) {
      if (!quarterMap[t.quarter]) quarterMap[t.quarter] = { quarter: t.quarter, sections: {}, totals: { payment: 0, tds: 0 } };
      if (!quarterMap[t.quarter].sections[t.section]) quarterMap[t.quarter].sections[t.section] = [];
      quarterMap[t.quarter].sections[t.section].push({
        sno:            quarterMap[t.quarter].sections[t.section].length + 1,
        deductee_name:  t.deductee_name || 'Unknown',
        deductee_pan:   t.deductee_pan  || 'PANNOTAVBL',
        deductee_type:  t.deductee_type || 'company',
        payment_date:   t.payment_date,
        amount_paid:    parseFloat(t.payment_amount || 0),
        tds_rate:       parseFloat(t.tds_rate || 0),
        tds_amount:     parseFloat(t.tds_amount || 0),
        surcharge:      parseFloat(t.surcharge || 0),
        education_cess: parseFloat(t.education_cess || 0),
        total_tds:      parseFloat(t.total_tds || 0),
        challan_number: t.challan_number || '',
        challan_date:   t.challan_date   || '',
        bsr_code:       t.bsr_code       || '',
        deposited:      t.deposited,
      });
      quarterMap[t.quarter].totals.payment += parseFloat(t.payment_amount || 0);
      quarterMap[t.quarter].totals.tds     += parseFloat(t.total_tds || 0);
    }

    // Summary for each quarter
    const quarters = Object.values(quarterMap).map(q => ({
      ...q,
      sections: Object.entries(q.sections).map(([sec, entries]) => ({
        section: sec,
        entries,
        section_total_payment: entries.reduce((s, e) => s + e.amount_paid, 0),
        section_total_tds:     entries.reduce((s, e) => s + e.total_tds, 0),
      })),
    }));

    return res.json({
      financial_year:  fy,
      form_type:       '26Q',
      quarters,
      grand_total: {
        payment: txns.reduce((s, t) => s + parseFloat(t.payment_amount || 0), 0),
        tds:     txns.reduce((s, t) => s + parseFloat(t.total_tds || 0), 0),
      },
      instructions: 'Use this data to fill NSDL RPU software for Form 26Q quarterly return filing.',
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── Form 138 (formerly Form 24Q) — quarterly statement of salary TDS ─────────
// Tax years from 2026-27 (Income-tax Act 2025 / Income-tax Rules 2026):
//   the DEDUCTION from salary is made under s.392 (was s.192);
//   the QUARTERLY STATEMENT is Form No. 138, furnished under s.397(3)(b) read
//   with Rule 219 (was Form 24Q under s.200(3) / Rule 31A).
// Earlier years keep the 1961 Act's labels. Protean's RPU/FVU v1.1 note
// ("Key Features", effective FY 2026-27) renames Form 24Q to Form No. 138,
// replaces "Financial Year" with "Tax Year" and drops the "See Sections 192"
// caption. tds_transactions.section stays '192' — it is the stored ledger
// key (payroll.service.js writes it), not a statutory label. Endpoint paths
// keep "form24q" for compatibility. (manual §200)
//
// Built from FINALISED payroll only (approved / paid, is_test = false). The old
// version summed every payroll_runs row in the FY regardless of status, so
// drafts and the seeded Q1 rows (salary ₹175 / ₹200 with TDS ₹3,150 / ₹3,600)
// went into the return; it wrote PANNOTAVBL for a missing PAN, reported
// "TDS deposited" = "TDS deducted" with no challan behind it, and still
// produced the file with "TAN_NOT_CONFIGURED".
//
// The download refuses (422) while any ERROR remains.

const QUARTER_MONTHS = { Q1: [4, 5, 6], Q2: [7, 8, 9], Q3: [10, 11, 12], Q4: [1, 2, 3] };
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAN_RE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;

// Labels that depend on which Act governs the year — see the comment above.
export function salaryTdsLabels(startYear) {
  return startYear >= 2026
    ? { form_type: '138', form_label: 'Form 138 (formerly Form 24Q)', section: '392', period_term: 'Tax Year',
        statute: 'Quarterly statement under s.397(3)(b) of the Income-tax Act 2025 (Rule 219, Income-tax Rules 2026); salary TDS deducted under s.392' }
    : { form_type: '24Q', form_label: 'Form 24Q (Income-tax Rules 1962)', section: '192', period_term: 'FY',
        statute: 'Quarterly statement under s.200(3) of the Income-tax Act 1961 (Rule 31A, Income-tax Rules 1962); salary TDS deducted under s.192' };
}

function parseFY(fy) {
  const [a, b] = String(fy || '').split('-');
  const start = parseInt(a);
  if (!start) return null;
  let end = parseInt(b);
  // '2026-27' used to give endYear 27 — Q4 then read Jan–Mar of year 27.
  if (!end || end < 100) end = start + 1;
  if (end !== start + 1) return null;
  return { start, end, label: `${start}-${end}` };
}

async function buildForm138({ companyId, financial_year, quarter }) {
  const fy = parseFY(financial_year || currentFY());
  if (!fy) return { http: 400, body: { message: 'financial_year must look like 2026-2027 or 2026-27' } };
  if (quarter && !QUARTER_MONTHS[quarter]) return { http: 400, body: { message: 'quarter must be Q1, Q2, Q3 or Q4' } };
  if (companyId == null) return { http: 400, body: { message: 'Company context required' } };

  const labels = salaryTdsLabels(fy.start);
  const yearOf = (mo) => ([1, 2, 3].includes(mo) ? fy.end : fy.start);
  const quarters = quarter ? [quarter] : ['Q1', 'Q2', 'Q3', 'Q4'];
  const keys = quarters.flatMap(q => QUARTER_MONTHS[q].map(mo => yearOf(mo) * 100 + mo));

  const [{ rows: runs }, { rows: [co] }, { rows: excluded }, { rows: deposits }] = await Promise.all([
    pool.query(`
      SELECT pr.id, pr.employee_id, pr.month, pr.year, pr.status, pr.tds, pr.gross, pr.period_label, pr.is_test,
             e.first_name, e.last_name, e.pan_number, e.office_id
        FROM payroll_runs pr JOIN employees e ON e.id = pr.employee_id
       WHERE e.company_id = $1 AND (pr.year * 100 + pr.month) = ANY($2::int[])
       ORDER BY e.first_name, e.last_name, pr.year, pr.month`, [companyId, keys]),
    pool.query(`SELECT name, tan, pan FROM companies WHERE id = $1`, [companyId]),
    pool.query(`
      SELECT pr.is_test, pr.status, COUNT(*)::int AS n
        FROM payroll_runs pr JOIN employees e ON e.id = pr.employee_id
       WHERE e.company_id = $1 AND (pr.year * 100 + pr.month) = ANY($2::int[])
         AND (pr.is_test OR pr.status NOT IN ('approved', 'paid'))
       GROUP BY pr.is_test, pr.status`, [companyId, keys]),
    pool.query(`
      SELECT employee_id, payroll_month AS month, payroll_year AS year,
             SUM(total_tds) FILTER (WHERE deposited AND challan_number IS NOT NULL) AS deposited
        FROM tds_transactions
       WHERE section = '192' AND (company_id = $1 OR company_id IS NULL)
         AND (payroll_year * 100 + payroll_month) = ANY($2::int[])
       GROUP BY employee_id, payroll_month, payroll_year`, [companyId, keys]),
  ]);

  const final = runs.filter(r => !r.is_test && ['approved', 'paid'].includes(r.status));
  const depMap = new Map(deposits.map(d => [`${d.employee_id}-${d.year}-${d.month}`, Number(d.deposited || 0)]));
  const errors = [], warnings = [];
  const tan = (co?.tan || process.env.EMPLOYER_TAN || '').trim().toUpperCase();
  if (!TAN_RE.test(tan)) errors.push({ code: 'TAN', message: tan ? `Employer TAN "${tan}" is invalid (format AAAA99999A)` : 'Employer TAN is not configured (Company profile → TAN)' });

  for (const q of quarters) {
    const pend = runs.filter(r => !r.is_test && !['approved', 'paid'].includes(r.status) && QUARTER_MONTHS[q].includes(r.month));
    if (pend.length) errors.push({ code: 'UNAPPROVED', quarter: q, message: `${q}: ${pend.length} payroll record(s) are not approved — approve payroll before filing` });
  }

  const quarterMap = {};
  for (const r of final) {
    const q = Object.keys(QUARTER_MONTHS).find(k => QUARTER_MONTHS[k].includes(r.month));
    quarterMap[q] ??= { quarter: q, deductees: {}, totals: { salary: 0, tds: 0, deposited: 0 } };
    const key = String(r.employee_id);
    const name = `${r.first_name || ''} ${r.last_name || ''}`.trim();
    const pan = String(r.pan_number || '').trim().toUpperCase();
    const d = (quarterMap[q].deductees[key] ??= {
      employee_id: r.employee_id, employee_code: r.office_id || null, employee_name: name,
      employee_pan: pan || null, pan_valid: PAN_RE.test(pan), section: labels.section, months: [],
      total_salary: 0, total_tds: 0, total_deposited: 0,
    });
    const tds = Number(r.tds || 0), gross = Number(r.gross || 0);
    const dep = depMap.get(`${r.employee_id}-${r.year}-${r.month}`) || 0;
    if (tds > gross) errors.push({ code: 'TDS_GT_SALARY', quarter: q, employee_code: r.office_id, message: `${name} (${r.office_id}) ${r.period_label}: TDS ₹${tds} exceeds salary ₹${gross} — invalid record` });
    d.months.push({ month: r.month, year: r.year, period_label: r.period_label, salary_paid: gross, tds_deducted: tds, tds_deposited: dep });
    d.total_salary += gross; d.total_tds += tds; d.total_deposited += dep;
    quarterMap[q].totals.salary += gross; quarterMap[q].totals.tds += tds; quarterMap[q].totals.deposited += dep;
  }
  for (const q of Object.values(quarterMap)) {
    for (const d of Object.values(q.deductees)) {
      if (!d.pan_valid) errors.push({ code: 'PAN', quarter: q.quarter, employee_code: d.employee_code, message: `${d.employee_name} (${d.employee_code}): PAN ${d.employee_pan ? `"${d.employee_pan}" is invalid` : 'is missing'}` });
      if (d.total_tds > 0 && Math.round(d.total_deposited) !== Math.round(d.total_tds)) {
        errors.push({ code: 'CHALLAN', quarter: q.quarter, employee_code: d.employee_code, message: `${d.employee_name} (${d.employee_code}): TDS deducted ₹${Math.round(d.total_tds)} but challan-backed deposit ₹${Math.round(d.total_deposited)}` });
      }
    }
  }
  for (const x of excluded) {
    warnings.push({ code: x.is_test ? 'TEST_EXCLUDED' : 'NOT_FINAL_EXCLUDED', message: `${x.n} ${x.is_test ? 'test' : `"${x.status}"`} payroll record(s) excluded from this return` });
  }

  // Q4 (or the whole year) carries each employee's salary and tax for the year.
  const salaryDetails = (!quarter || quarter === 'Q4') ? await salaryDetailsForYear({ company_id: companyId, financial_year: fy.label }) : [];
  for (const s of salaryDetails) {
    if (s.difference < -1) warnings.push({ code: 'TDS_SHORT', employee_code: s.employee_code, message: `${s.employee_name} (${s.employee_code}): tax for the year ₹${s.tax_payable} but ₹${s.tds_deducted} deducted — short by ₹${-s.difference}. Deduct the balance before the year closes.` });
    if (s.difference > 1) warnings.push({ code: 'TDS_EXCESS', employee_code: s.employee_code, message: `${s.employee_name} (${s.employee_code}): ₹${s.difference} more tax deducted than the year's tax — the employee claims it back in the return.` });
  }

  const qs = Object.values(quarterMap).map(q => ({
    quarter: q.quarter, totals: q.totals,
    deductees: Object.values(q.deductees).map((d, i) => ({ sno: i + 1, ...d })),
  })).sort((a, b) => a.quarter.localeCompare(b.quarter));
  return {
    http: 200,
    body: {
      // Form No. 138 applies from tax year 2026-27 (Income-tax Rules 2026);
      // earlier years are filed as Form 24Q under the 1962 Rules.
      financial_year: fy.label,
      form_type: labels.form_type,
      form_label: labels.form_label,
      salary_tds_section: labels.section,
      period_term: labels.period_term,
      statute: labels.statute,
      source: 'payroll_runs (approved/paid, test excluded)',
      employer: { name: co?.name || null, tan: tan || null },
      quarters: qs,
      salary_details: salaryDetails,
      grand_total: qs.reduce((a, q) => ({ salary: a.salary + q.totals.salary, tds: a.tds + q.totals.tds, deposited: a.deposited + q.totals.deposited }), { salary: 0, tds: 0, deposited: 0 }),
      validation: { ok: errors.length === 0, errors, warnings },
    },
  };
}

router.get('/form24q', async (req, res) => {
  try {
    const r = await buildForm138({ companyId: companyOf(req), financial_year: req.query.financial_year, quarter: req.query.quarter });
    res.status(r.http).json(r.body);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /form24q-download — data extract for preparing Form 138 in the return
// preparation utility. NOT an FVU file. Refused while validation errors exist.
router.get('/form24q-download', async (req, res) => {
  try {
    const r = await buildForm138({ companyId: companyOf(req), financial_year: req.query.financial_year, quarter: req.query.quarter });
    if (r.http !== 200) return res.status(r.http).json(r.body);
    const b = r.body;
    if (!b.validation.ok) {
      return res.status(422).json({ message: `Form 138 cannot be generated: ${b.validation.errors.length} validation error(s)`, validation: b.validation });
    }
    if (!b.quarters.length) return res.status(404).json({ message: 'No approved salary TDS records for the requested period.' });
    const lines = [
      `${b.form_type === '138' ? 'FORM 138 (formerly FORM 24Q)' : 'FORM 24Q'} - Salary TDS statement data extract | ${b.period_term} ${b.financial_year}${req.query.quarter ? ` | ${req.query.quarter}` : ''}`,
      b.statute,
      `Employer: ${b.employer.name || ''} | TAN: ${b.employer.tan}`,
      `Generated: ${new Date().toISOString()} | Source: approved payroll (Pulse ERP)`,
      '',
      // "Act Section" is the statutory section, NOT an RPU section code.
      'Sl.No|Quarter|Employee Code|Employee PAN|Employee Name|Act Section|Salary Paid|TDS Deducted|TDS Deposited',
    ];
    let n = 0;
    for (const q of b.quarters) for (const d of q.deductees) {
      lines.push([++n, q.quarter, d.employee_code, d.employee_pan, d.employee_name, b.salary_tds_section,
        Math.round(d.total_salary), Math.round(d.total_tds), Math.round(d.total_deposited)].join('|'));
    }
    lines.push('', `TOTAL|||||| ${Math.round(b.grand_total.salary)}|${Math.round(b.grand_total.tds)}|${Math.round(b.grand_total.deposited)}`);
    if (b.salary_details?.length) {
      lines.push('', 'SALARY DETAILS FOR THE YEAR (Annexure II of the former Form 24Q)',
        'Employee Code|Employee PAN|Employee Name|Regime|Gross Salary|Perquisites|Standard Deduction|Professional Tax|HRA/LTA Exempt|Chapter VI-A|Taxable Income|Tax|Surcharge|Cess|Tax Payable|TDS Deducted|Difference');
      for (const s of b.salary_details) {
        lines.push([s.employee_code, s.employee_pan, s.employee_name, s.regime, s.gross_salary, s.perquisites, s.standard_deduction, s.professional_tax,
          Math.round((s.hra_exemption || 0) + (s.lta_exemption || 0)), s.chapter_via, s.taxable_income, s.tax, s.surcharge, s.cess, s.tax_payable, s.tds_deducted, s.difference].join('|'));
      }
    }
    lines.push('', 'NOTE: This is a validated data extract, not a filed return. "Act Section" is the statutory section, not an RPU section code. Prepare and validate the statement in the official utility (RPU/FVU) before filing.');
    const fileName = `Form${b.form_type}_${b.financial_year.replace('-', '_')}${req.query.quarter ? `_${req.query.quarter}` : ''}.txt`;
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(lines.join('\n'));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /lower-deduction-cert — store 197 certificate for a deductee ─────────
router.post('/lower-deduction-cert', requirePermission('finance', 'add'), async (req, res) => {
  const {
    deductee_id,
    cert_number,
    applicable_rate,
    valid_from,
    valid_to,
  } = req.body;

  if (!deductee_id || !cert_number || applicable_rate === undefined) {
    return res.status(400).json({ error: 'deductee_id, cert_number, and applicable_rate are required' });
  }

  try {
    const { rows: [row] } = await pool.query(`
      UPDATE tds_deductees
      SET lower_deduction_cert_number = $1,
          lower_deduction_rate        = $2,
          lower_deduction_valid_from  = $3,
          lower_deduction_valid_to    = $4
      WHERE id = $5 AND company_id = $6
      RETURNING *
    `, [cert_number, parseFloat(applicable_rate), valid_from || null, valid_to || null, deductee_id, cidOf(req)]);

    if (!row) return res.status(404).json({ error: 'Deductee not found' });
    return res.json(row);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
