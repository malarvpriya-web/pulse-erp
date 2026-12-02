// backend/src/modules/finance/tcs.routes.js
// Tax Collected at Source (TCS, Section 206C). Mirrors the TDS module.
// Seller collects TCS from the buyer (collectee); returns filed via Form 27EQ,
// certificate issued as Form 27D.
//
// 1 Dec 26 (Tax & Compliance audit): every read used `company_id = $n OR $n IS
// NULL` and mark-deposited / form27d took any tenant's row by id; the amounts
// in POST /transactions came from the browser; there was no edit or delete.
import express from 'express';
import pool from '../../config/db.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { fyOfDate, quarterOfDate, PAN_FORMAT } from './services/tdsCompute.service.js';
import { consumeApproval } from './services/dailyPaymentRequest.service.js';

const router = express.Router();
router.use(requirePermission('finance', 'view'));

// ── TCS section master (Section 206C sub-sections) ─────────────────────────────
// rate_with_pan / rate_without_pan in percent; threshold = per-buyer annual limit.
// `omitted_from`: 206C(1H) (sale of goods) was omitted by the Finance Act 2025
// from 1 April 2025 — 194Q TDS by the buyer covers it. New receipts under it
// are refused; old ones stay for the FY 2024-25 returns.
const TCS_SECTIONS = {
  '206C(1)-scrap':   { description: 'Sale of scrap',                           rate_with_pan: 1,   rate_without_pan: 5,  threshold: 0 },
  '206C(1)-tendu':   { description: 'Tendu leaves',                            rate_with_pan: 5,   rate_without_pan: 10, threshold: 0 },
  '206C(1)-timber':  { description: 'Timber / forest produce',                 rate_with_pan: 2,   rate_without_pan: 5,  threshold: 0 },
  '206C(1)-minerals':{ description: 'Minerals (coal, lignite, iron ore)',      rate_with_pan: 1,   rate_without_pan: 5,  threshold: 0 },
  '206C(1C)':        { description: 'Parking lot / toll plaza / mining lease', rate_with_pan: 2,   rate_without_pan: 5,  threshold: 0 },
  '206C(1F)':        { description: 'Sale of motor vehicle (> ₹10L)',          rate_with_pan: 1,   rate_without_pan: 5,  threshold: 1000000 },
  '206C(1G)':        { description: 'Overseas tour package / LRS remittance',  rate_with_pan: 5,   rate_without_pan: 10, threshold: 1000000 },
  '206C(1H)':        { description: 'Sale of goods (> ₹50L/yr) — omitted from 1 Apr 2025', rate_with_pan: 0.1, rate_without_pan: 1, threshold: 5000000, omitted_from: '2025-04-01',
                       note: 'Omitted by the Finance Act 2025 from 1 April 2025. Kept only for FY 2024-25 and earlier.' },
};

function currentFY() {
  const now = new Date();
  const yr = now.getFullYear();
  const mo = now.getMonth() + 1;
  return mo >= 4 ? `${yr}-${yr + 1}` : `${yr - 1}-${yr}`;
}

function maskPAN(pan) {
  if (!pan || pan.length < 5) return pan;
  return pan[0] + pan[1] + '*'.repeat(pan.length - 3) + pan[pan.length - 1];
}

const scopeCid = req => companyOf(req) ?? req.scope?.company_id ?? null;
const fail = (res, http, error, code) => res.status(http).json({ error, ...(code ? { code } : {}) });
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const isoDay = (v) => (v instanceof Date ? v.toLocaleDateString('en-CA') : v ? String(v).slice(0, 10) : null);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownCollectee(id, companyId) {
  const { rows: [c] } = await pool.query('SELECT * FROM tcs_collectees WHERE id = $1 AND company_id = $2', [id, companyId]);
  return c || null;
}

async function collecteeBody(req, existing = null) {
  const b = req.body || {};
  const party_name = String(b.party_name ?? existing?.party_name ?? '').trim();
  const section = String(b.section ?? existing?.section ?? '').trim();
  if (!party_name) return { error: 'Buyer name is required.' };
  if (!TCS_SECTIONS[section]) return { error: 'Choose a TCS section from the list.' };
  if (!existing && TCS_SECTIONS[section].omitted_from) return { error: `${section} was omitted from ${TCS_SECTIONS[section].omitted_from} — no new collectees under it.` };
  let pan = b.pan === undefined ? existing?.pan : String(b.pan || '').trim().toUpperCase();
  if (pan && pan.includes('*')) pan = existing?.pan ?? null;
  if (pan && !PAN_FORMAT.test(pan)) return { error: `PAN "${pan}" is not valid (format AAAAA9999A).` };
  const type = b.collectee_type ?? existing?.collectee_type ?? 'company';
  if (!['company', 'individual', 'huf', 'firm'].includes(type)) return { error: 'Collectee type must be company, individual, HUF or firm.' };
  let party_id = b.party_id === undefined ? existing?.party_id ?? null : (b.party_id || null);
  if (party_id) {
    if (!UUID_RE.test(String(party_id))) return { error: 'Pick the customer from the list.' };
    const { rows: [p] } = await pool.query('SELECT id FROM parties WHERE id = $1 AND company_id = $2', [party_id, scopeCid(req)]);
    if (!p) return { error: 'That customer is not in this company.' };
  }
  const m = TCS_SECTIONS[section];
  const num = (v, d) => (v === undefined || v === '' || v === null ? d : Number(v));
  const threshold = num(b.threshold_limit, existing?.threshold_limit ?? m.threshold);
  const rWith = num(b.rate_with_pan, existing?.rate_with_pan ?? m.rate_with_pan);
  const rWithout = num(b.rate_without_pan, existing?.rate_without_pan ?? m.rate_without_pan);
  for (const [k, v] of [['Threshold', threshold], ['Rate with PAN', rWith], ['Rate without PAN', rWithout]]) {
    if (!Number.isFinite(Number(v)) || Number(v) < 0) return { error: `${k} must be a number of 0 or more.` };
  }
  if (Number(rWith) > 100 || Number(rWithout) > 100) return { error: 'Rates are percentages — 100 at most.' };
  return { value: { party_name, pan: pan || null, collectee_type: type, section, party_id, threshold_limit: Number(threshold), rate_with_pan: Number(rWith), rate_without_pan: Number(rWithout) } };
}

/** One TCS calculation for compute, record and edit. */
async function computeTcs({ companyId, collectee_id, receipt_amount, receipt_date, excludeTxnId = null }) {
  const amount = Number(receipt_amount);
  if (!Number.isFinite(amount) || amount <= 0) return { http: 422, error: 'Enter the amount received (more than 0).' };
  const date = String(receipt_date || new Date().toLocaleDateString('en-CA')).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00`).getTime())) return { http: 422, error: 'Receipt date must be a valid date.' };
  if (!collectee_id) return { http: 422, error: 'Choose the collectee.' };
  const collectee = await ownCollectee(collectee_id, companyId);
  if (!collectee) return { http: 404, error: 'Collectee not found' };
  if (!collectee.is_active) return { http: 422, error: `${collectee.party_name} is deactivated — reactivate it first.` };
  const sec = TCS_SECTIONS[collectee.section];
  if (sec?.omitted_from && date >= sec.omitted_from) return { http: 422, error: `${collectee.section} was omitted from ${sec.omitted_from} — no TCS is collected under it on this date.` };
  const fy = fyOfDate(date);
  const { rows: [cum] } = await pool.query(`
    SELECT COALESCE(SUM(receipt_amount), 0)::float AS paid FROM tcs_transactions
     WHERE collectee_id = $1 AND financial_year = $2 AND receipt_date <= $3 AND company_id = $4 AND ($5::int IS NULL OR id <> $5)`,
  [collectee.id, fy, date, companyId, excludeTxnId]);
  const before = Number(cum.paid || 0);
  const threshold = Number(collectee.threshold_limit || 0);
  let taxable = amount, note;
  if (before + amount <= threshold) { taxable = 0; note = `Within the threshold (₹${(before + amount).toLocaleString('en-IN')} of ₹${threshold.toLocaleString('en-IN')} this year). No TCS.`; }
  else if (before < threshold) { taxable = amount - (threshold - before); note = `Threshold crossed with this receipt — TCS on ₹${taxable.toLocaleString('en-IN')}.`; }
  else note = 'Threshold already crossed this year — TCS on the whole receipt.';
  // Section 206CC: without a valid PAN, the higher of twice the rate and 5%.
  const validPan = PAN_FORMAT.test(String(collectee.pan || '').trim().toUpperCase());
  const rate = validPan ? Number(collectee.rate_with_pan || 0) : Math.max(5, 2 * Number(collectee.rate_with_pan || 0), Number(collectee.rate_without_pan || 0));
  if (!validPan) note += ` No valid PAN — higher rate under section 206CC (${rate}%).`;
  const tcs = round2(taxable * rate / 100);
  return {
    value: {
      collectee: { id: collectee.id, party_name: collectee.party_name, party_id: collectee.party_id },
      section: collectee.section, receipt_date: date, financial_year: fy, quarter: quarterOfDate(date),
      receipt_amount: round2(amount), cumulative_this_fy: round2(before), threshold_limit: threshold,
      taxable_base: round2(taxable), tcs_rate: rate, tcs_amount: tcs, surcharge: 0, education_cess: 0, total_tcs: tcs,
      amount_collectible: round2(amount + tcs), pan_status: validPan ? 'available' : 'not_available', breakdown_note: note,
    },
  };
}

// ── GET /sections ──────────────────────────────────────────────────────────────
router.get('/sections', (req, res) => res.json(TCS_SECTIONS));

// ── GET /collectees ────────────────────────────────────────────────────────────
router.get('/collectees', async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const { rows } = await pool.query(`
      SELECT c.*, p.name AS customer_name,
        COALESCE(SUM(t.total_tcs), 0)       AS tcs_this_fy,
        COALESCE(SUM(t.receipt_amount), 0)  AS receipts_this_fy,
        COUNT(t.id)::int                     AS transaction_count
      FROM tcs_collectees c
      LEFT JOIN parties p ON p.id = c.party_id
      LEFT JOIN tcs_transactions t
        ON t.collectee_id = c.id AND t.financial_year = $1 AND t.company_id = c.company_id
      WHERE c.company_id = $2 AND ($3::boolean OR c.is_active = true)
      GROUP BY c.id, p.name
      ORDER BY c.is_active DESC, c.party_name
    `, [req.query.financial_year || currentFY(), companyId, req.query.include_inactive === '1']);
    return res.json(rows.map(r => ({ ...r, pan: maskPAN(r.pan) })));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get('/collectees/:id', async (req, res) => {
  try {
    const c = await ownCollectee(req.params.id, scopeCid(req));
    if (!c) return fail(res, 404, 'Collectee not found');
    return res.json(c);
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── POST /collectees ───────────────────────────────────────────────────────────
router.post('/collectees', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const r = await collecteeBody(req);
    if (r.error) return fail(res, 422, r.error);
    const v = r.value;
    const { rows: [dup] } = await pool.query(
      `SELECT id FROM tcs_collectees WHERE company_id = $1 AND is_active AND section = $2 AND ((pan IS NOT NULL AND pan = $3) OR LOWER(party_name) = LOWER($4))`,
      [companyId, v.section, v.pan, v.party_name]);
    if (dup) return fail(res, 409, `${v.party_name} is already a collectee under ${v.section}.`, 'DUPLICATE_COLLECTEE');
    const { rows: [row] } = await pool.query(`
      INSERT INTO tcs_collectees
        (party_id, party_name, pan, collectee_type, section, threshold_limit, rate_with_pan, rate_without_pan, company_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *
    `, [v.party_id, v.party_name, v.pan, v.collectee_type, v.section, v.threshold_limit, v.rate_with_pan, v.rate_without_pan, companyId]);
    return res.status(201).json(row);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── PUT /collectees/:id ────────────────────────────────────────────────────────
router.put('/collectees/:id', requirePermission('finance', 'edit'), captureBefore('tcs_collectees'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const existing = await ownCollectee(req.params.id, companyId);
    if (!existing) return fail(res, 404, 'Collectee not found');
    const r = await collecteeBody(req, existing);
    if (r.error) return fail(res, 422, r.error);
    const v = r.value;
    const { rows: [row] } = await pool.query(`
      UPDATE tcs_collectees
      SET party_name=$1, pan=$2, collectee_type=$3, section=$4,
          threshold_limit=$5, rate_with_pan=$6, rate_without_pan=$7, is_active=$8, party_id=$9
      WHERE id=$10 AND company_id=$11 RETURNING *
    `, [v.party_name, v.pan, v.collectee_type, v.section, v.threshold_limit, v.rate_with_pan, v.rate_without_pan,
        req.body.is_active === undefined ? existing.is_active : !!req.body.is_active, v.party_id, existing.id, companyId]);
    return res.json(row);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── DELETE /collectees/:id — remove, or deactivate when it has history ─────────
router.delete('/collectees/:id', requirePermission('finance', 'delete'), captureBefore('tcs_collectees'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const c = await ownCollectee(req.params.id, companyId);
    if (!c) return fail(res, 404, 'Collectee not found');
    const { rows: [{ n }] } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM tcs_transactions WHERE collectee_id = $1) + (SELECT COUNT(*) FROM form27d_records WHERE collectee_id = $1) AS n`, [c.id]);
    if (Number(n) > 0) {
      await pool.query('UPDATE tcs_collectees SET is_active = false WHERE id = $1', [c.id]);
      return res.json({ deactivated: true, message: `${c.party_name} has TCS history, so it was deactivated instead of deleted.` });
    }
    await pool.query('DELETE FROM tcs_collectees WHERE id = $1', [c.id]);
    return res.json({ deleted: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── GET /transactions ──────────────────────────────────────────────────────────
router.get('/transactions', async (req, res) => {
  const { collectee_id, quarter, financial_year, deposited, section, q } = req.query;
  const companyId = scopeCid(req);
  try {
    let query = `
      SELECT t.*, c.party_name, c.pan
      FROM tcs_transactions t
      LEFT JOIN tcs_collectees c ON c.id = t.collectee_id
      WHERE t.company_id = $1
    `;
    const params = [companyId];
    if (collectee_id)   { params.push(collectee_id);   query += ` AND t.collectee_id = $${params.length}`; }
    if (quarter)        { params.push(quarter);        query += ` AND t.quarter = $${params.length}`; }
    if (financial_year) { params.push(financial_year); query += ` AND t.financial_year = $${params.length}`; }
    if (section)        { params.push(section);        query += ` AND t.section = $${params.length}`; }
    if (deposited !== undefined && deposited !== '') {
      params.push(deposited === 'true');
      query += ` AND COALESCE(t.deposited, false) = $${params.length}`;
    }
    if (q) { params.push(`%${q}%`); const p = `$${params.length}`; query += ` AND (c.party_name ILIKE ${p} OR c.pan ILIKE ${p} OR t.challan_number ILIKE ${p})`; }
    query += ' ORDER BY t.receipt_date DESC, t.id DESC';
    const { rows } = await pool.query(query, params);
    return res.json(rows.map(r => ({ ...r, pan: maskPAN(r.pan) })));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /compute — preview, writes nothing ────────────────────────────────────
router.post('/compute', async (req, res) => {
  try {
    const r = await computeTcs({ companyId: scopeCid(req), ...req.body });
    if (r.error) return fail(res, r.http, r.error);
    return res.json(r.value);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /transactions — amounts computed here, not taken from the browser ────
router.post('/transactions', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const r = await computeTcs({ companyId, collectee_id: req.body.collectee_id, receipt_amount: req.body.receipt_amount, receipt_date: req.body.receipt_date });
    if (r.error) return fail(res, r.http, r.error);
    const c = r.value;
    const { rows: [row] } = await pool.query(`
      INSERT INTO tcs_transactions
        (collectee_id, party_id, section, receipt_date, receipt_amount, tcs_rate, tcs_amount,
         surcharge, education_cess, total_tcs, deposited, quarter, financial_year, company_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,$8,false,$9,$10,$11)
      RETURNING *
    `, [c.collectee.id, c.collectee.party_id || null, c.section, c.receipt_date, c.receipt_amount, c.tcs_rate, c.tcs_amount,
        c.total_tcs, c.quarter, c.financial_year, companyId]);
    return res.status(201).json({ ...row, computation: c });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

async function ownEditableTcs(id, companyId) {
  const { rows: [t] } = await pool.query('SELECT * FROM tcs_transactions WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!t) return { http: 404, error: 'Transaction not found' };
  if (t.deposited) return { http: 409, error: 'This TCS is already deposited — it cannot be changed.' };
  return { t };
}

router.put('/transactions/:id', requirePermission('finance', 'edit'), captureBefore('tcs_transactions'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const own = await ownEditableTcs(req.params.id, companyId);
    if (own.error) return fail(res, own.http, own.error);
    const t = own.t;
    const r = await computeTcs({ companyId, collectee_id: req.body.collectee_id ?? t.collectee_id,
      receipt_amount: req.body.receipt_amount ?? t.receipt_amount, receipt_date: req.body.receipt_date ?? isoDay(t.receipt_date), excludeTxnId: t.id });
    if (r.error) return fail(res, r.http, r.error);
    const c = r.value;
    const { rows: [row] } = await pool.query(`
      UPDATE tcs_transactions SET collectee_id=$1, party_id=$2, section=$3, receipt_date=$4, receipt_amount=$5, tcs_rate=$6,
             tcs_amount=$7, total_tcs=$8, quarter=$9, financial_year=$10
       WHERE id=$11 AND company_id=$12 RETURNING *`,
    [c.collectee.id, c.collectee.party_id || null, c.section, c.receipt_date, c.receipt_amount, c.tcs_rate, c.tcs_amount, c.total_tcs,
      c.quarter, c.financial_year, t.id, companyId]);
    return res.json({ ...row, computation: c });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

router.delete('/transactions/:id', requirePermission('finance', 'delete'), captureBefore('tcs_transactions'), async (req, res) => {
  const companyId = scopeCid(req);
  try {
    const own = await ownEditableTcs(req.params.id, companyId);
    if (own.error) return fail(res, own.http, own.error);
    await pool.query('DELETE FROM tcs_transactions WHERE id = $1 AND company_id = $2', [own.t.id, companyId]);
    return res.json({ deleted: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── POST /transactions/:id/mark-deposited ──────────────────────────────────────
router.post('/transactions/:id/mark-deposited', requirePermission('finance', 'edit'), async (req, res) => {
  const companyId = scopeCid(req);
  const challan_number = String(req.body?.challan_number || '').trim();
  const bsr_code = String(req.body?.bsr_code || '').trim();
  const challan_date = String(req.body?.challan_date || '').slice(0, 10);
  if (!challan_number) return fail(res, 422, 'Enter the challan serial number.');
  if (!/^[0-9]{7}$/.test(bsr_code)) return fail(res, 422, 'BSR code is the 7-digit bank branch code on the challan.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(challan_date)) return fail(res, 422, 'Enter the challan date.');
  try {
    const { rows: [t] } = await pool.query('SELECT id, deposited, receipt_date FROM tcs_transactions WHERE id = $1 AND company_id = $2', [req.params.id, companyId]);
    if (!t) return fail(res, 404, 'Transaction not found');
    if (t.deposited) return fail(res, 409, 'Already marked deposited.');
    if (challan_date < isoDay(t.receipt_date)) return fail(res, 422, 'The challan date is before the receipt the TCS was collected on.');
    // Daily Payment Request: the super admin must have approved this deposit.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [locked] } = await client.query(
        `SELECT id, deposited, COALESCE(NULLIF(total_tcs, 0), tcs_amount) AS due FROM tcs_transactions WHERE id = $1 AND company_id = $2 FOR UPDATE`, [t.id, companyId]);
      if (locked.deposited) { await client.query('ROLLBACK'); return fail(res, 409, 'Already marked deposited.'); }
      await consumeApproval(client, { companyId, type: 'tcs', sourceId: t.id, amount: Number(locked.due) || null,
        reference: challan_number, userId: req.user?.userId ?? req.user?.id ?? null, label: `This TCS deposit` });
      const { rows: [row] } = await client.query(`
        UPDATE tcs_transactions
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

// ── GET /quarterly-summary ─────────────────────────────────────────────────────
router.get('/quarterly-summary', async (req, res) => {
  const fy = req.query.financial_year || currentFY();
  const quarter = req.query.quarter || null;
  const companyId = scopeCid(req);
  try {
    const sums = `
        COALESCE(SUM(receipt_amount), 0)::float AS total_receipt,
        COALESCE(SUM(total_tcs), 0)::float      AS total_tcs_collected,
        COALESCE(SUM(CASE WHEN deposited THEN total_tcs ELSE 0 END), 0)::float  AS total_deposited,
        COALESCE(SUM(CASE WHEN NOT COALESCE(deposited,false) THEN total_tcs ELSE 0 END), 0)::float AS pending_amount,
        COUNT(*)::int AS entries`;
    const { rows: byQuarter } = await pool.query(`
      SELECT quarter, ${sums} FROM tcs_transactions
      WHERE financial_year = $1 AND company_id = $2 GROUP BY quarter ORDER BY quarter`, [fy, companyId]);
    const { rows: bySection } = await pool.query(`
      SELECT section, ${sums} FROM tcs_transactions
      WHERE financial_year = $1 AND company_id = $2 AND ($3::varchar IS NULL OR quarter = $3)
      GROUP BY section ORDER BY section`, [fy, companyId, quarter]);
    const scope = quarter ? byQuarter.filter(r => r.quarter === quarter) : byQuarter;
    const total = (k) => scope.reduce((s, r) => s + Number(r[k] || 0), 0);
    return res.json({
      financial_year: fy, quarter,
      by_quarter: ['Q1', 'Q2', 'Q3', 'Q4'].map(qq => byQuarter.find(r => r.quarter === qq) || { quarter: qq, total_receipt: 0, total_tcs_collected: 0, total_deposited: 0, pending_amount: 0, entries: 0 }),
      by_section: bySection,
      total_receipt: total('total_receipt'),
      total_tcs_collected: total('total_tcs_collected'),
      total_deposited: total('total_deposited'),
      pending_amount: total('pending_amount'),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /form27eq — structured data for Form 27EQ quarterly return ─────────────
router.get('/form27eq', async (req, res) => {
  const { financial_year, quarter } = req.query;
  const fy  = financial_year || currentFY();
  const qtr = quarter;
  const companyId = scopeCid(req);
  try {
    const { rows: txns } = await pool.query(`
      SELECT t.*, c.party_name AS collectee_name, c.pan AS collectee_pan, c.collectee_type
      FROM tcs_transactions t
      LEFT JOIN tcs_collectees c ON c.id = t.collectee_id
      WHERE t.financial_year = $1
        AND ($2::varchar IS NULL OR t.quarter = $2)
        AND t.company_id = $3
      ORDER BY t.quarter, t.section, t.receipt_date
    `, [fy, qtr || null, companyId]);

    const quarterMap = {};
    for (const t of txns) {
      if (!quarterMap[t.quarter]) quarterMap[t.quarter] = { quarter: t.quarter, sections: {}, totals: { receipt: 0, tcs: 0 } };
      if (!quarterMap[t.quarter].sections[t.section]) quarterMap[t.quarter].sections[t.section] = [];
      quarterMap[t.quarter].sections[t.section].push({
        sno:            quarterMap[t.quarter].sections[t.section].length + 1,
        collectee_name: t.collectee_name || 'Unknown',
        collectee_pan:  t.collectee_pan  || 'PANNOTAVBL',
        collectee_type: t.collectee_type || 'company',
        receipt_date:   t.receipt_date,
        amount_received:parseFloat(t.receipt_amount || 0),
        tcs_rate:       parseFloat(t.tcs_rate || 0),
        tcs_amount:     parseFloat(t.tcs_amount || 0),
        total_tcs:      parseFloat(t.total_tcs || 0),
        challan_number: t.challan_number || '',
        challan_date:   t.challan_date   || '',
        bsr_code:       t.bsr_code       || '',
        deposited:      t.deposited,
      });
      quarterMap[t.quarter].totals.receipt += parseFloat(t.receipt_amount || 0);
      quarterMap[t.quarter].totals.tcs     += parseFloat(t.total_tcs || 0);
    }

    const quarters = Object.values(quarterMap).map(q => ({
      ...q,
      sections: Object.entries(q.sections).map(([sec, entries]) => ({
        section: sec,
        entries,
        section_total_receipt: entries.reduce((s, e) => s + e.amount_received, 0),
        section_total_tcs:     entries.reduce((s, e) => s + e.total_tcs, 0),
      })),
    }));

    return res.json({
      financial_year: fy,
      form_type: '27EQ',
      quarters,
      grand_total: {
        receipt: txns.reduce((s, t) => s + parseFloat(t.receipt_amount || 0), 0),
        tcs:     txns.reduce((s, t) => s + parseFloat(t.total_tcs || 0), 0),
      },
      instructions: 'Use this data to fill NSDL RPU software for Form 27EQ quarterly TCS return filing.',
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /form27d/generate — TCS certificate ───────────────────────────────────
// Company-scoped; refuses a quarter with nothing collected or still undeposited;
// re-generating replaces the earlier certificate.
router.post('/form27d/generate', requirePermission('finance', 'add'), async (req, res) => {
  const { collectee_id, financial_year, quarter } = req.body || {};
  const companyId = scopeCid(req);
  if (!['Q1', 'Q2', 'Q3', 'Q4'].includes(quarter)) return fail(res, 422, 'Choose the quarter.');
  try {
    const fy = financial_year || currentFY();
    const collectee = await ownCollectee(collectee_id, companyId);
    if (!collectee) return fail(res, 404, 'Collectee not found');

    const { rows: [company] } = await pool.query(`
      SELECT name, COALESCE(address,'') AS address, COALESCE(tan,'') AS tan, COALESCE(pan,'') AS pan,
             COALESCE(city,'') AS city, COALESCE(state,'') AS state, COALESCE(pincode,'') AS pincode
      FROM companies WHERE id = $1`, [companyId]);
    if (!company?.tan) return fail(res, 422, 'The company TAN is not set — add it in Settings → Company Profile first.', 'TAN_MISSING');

    const { rows: txns } = await pool.query(`
      SELECT * FROM tcs_transactions
      WHERE collectee_id=$1 AND financial_year=$2 AND quarter=$3 AND company_id=$4
      ORDER BY receipt_date
    `, [collectee.id, fy, quarter, companyId]);
    if (!txns.length) return fail(res, 422, `No TCS was collected from ${collectee.party_name} in ${quarter} ${fy}.`);
    const pending = txns.filter(t => !t.deposited);
    if (pending.length) return fail(res, 422, `${pending.length} collection(s) in ${quarter} are not deposited yet — mark them deposited with the challan first.`, 'TCS_NOT_DEPOSITED');

    const totalReceipt = txns.reduce((s, t) => s + parseFloat(t.receipt_amount || 0), 0);
    const totalTcs     = txns.reduce((s, t) => s + parseFloat(t.total_tcs || 0), 0);
    const certNumber   = `27D/${fy}/${quarter}/${collectee.id}`;
    const certificateData = {
      certificate_number: certNumber,
      financial_year: fy,
      quarter,
      collector_details: {
        name: company.name,
        address: [company.address, company.city, company.state, company.pincode].filter(Boolean).join(', '),
        tan: company.tan,
        pan: company.pan || null,
      },
      collectee: { name: collectee.party_name, pan: collectee.pan || 'PANNOTAVBL' },
      section: collectee.section,
      receipt_wise_table: txns.map((t, i) => ({
        sno: i + 1,
        receipt_date: t.receipt_date,
        amount_received: parseFloat(t.receipt_amount),
        tcs_collected: parseFloat(t.total_tcs),
        tcs_deposited: parseFloat(t.total_tcs),
        date_of_deposit: t.challan_date,
        challan_number: t.challan_number,
        bsr_code: t.bsr_code,
      })),
      total_receipt: totalReceipt,
      total_tcs: totalTcs,
      generated_at: new Date().toISOString(),
    };

    await pool.query('DELETE FROM form27d_records WHERE company_id = $1 AND collectee_id = $2 AND financial_year = $3 AND quarter = $4',
      [companyId, collectee.id, fy, quarter]);
    const { rows: [cert] } = await pool.query(`
      INSERT INTO form27d_records
        (collectee_id, company_id, financial_year, quarter, certificate_number, issued_date, total_receipt, total_tcs, status, certificate_data)
      VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,$6,$7,'issued',$8)
      RETURNING *
    `, [collectee.id, companyId, fy, quarter, certNumber, totalReceipt, totalTcs, JSON.stringify(certificateData)]);

    return res.status(201).json({ ...cert, party_name: collectee.party_name, certificate_data: certificateData });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /form27d ───────────────────────────────────────────────────────────────
router.get('/form27d', async (req, res) => {
  const { financial_year, quarter } = req.query;
  try {
    const { rows } = await pool.query(`
      SELECT f.*, c.party_name
      FROM form27d_records f
      LEFT JOIN tcs_collectees c ON c.id = f.collectee_id
      WHERE f.company_id = $1
        AND ($2::varchar IS NULL OR f.financial_year = $2)
        AND ($3::varchar IS NULL OR f.quarter = $3)
      ORDER BY f.created_at DESC
    `, [scopeCid(req), financial_year || null, quarter || null]);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GET /206c1h-tracker — cumulative receipts per buyer for 206C(1H) ───────────
router.get('/206c1h-tracker', async (req, res) => {
  const fy = req.query.financial_year || currentFY();
  const threshold = 5000000; // ₹50 lakhs
  const companyId = scopeCid(req);
  try {
    const fyStart = fy.split('-')[0];
    const startDate = `${fyStart}-04-01`;
    const endDate   = `${parseInt(fyStart) + 1}-03-31`;
    const { rows } = await pool.query(`
      SELECT
        i.customer_id                  AS party_id,
        COALESCE(p.name, 'Unknown')    AS buyer_name,
        COALESCE(p.pan, '')            AS pan,
        COALESCE(p.gstin, '')          AS gstin,
        COUNT(i.id)                    AS invoice_count,
        COALESCE(SUM(i.total_amount), 0) AS total_receipts,
        CASE WHEN COALESCE(SUM(i.total_amount), 0) >= $1 THEN true ELSE false END AS threshold_crossed,
        CASE WHEN COALESCE(SUM(i.total_amount), 0) >= $1
          THEN ROUND((COALESCE(SUM(i.total_amount), 0) - $1) * 0.001, 2) ELSE 0 END AS tcs_applicable,
        COALESCE((SELECT SUM(t.tcs_amount) FROM tcs_transactions t
                  WHERE t.party_id = i.customer_id AND t.section = '206C(1H)' AND t.financial_year = $2 AND t.company_id = $5), 0) AS tcs_already_collected
      FROM invoices i
      LEFT JOIN parties p ON p.id = i.customer_id
      WHERE i.invoice_date BETWEEN $3 AND $4
        AND i.deleted_at IS NULL
        AND i.customer_id IS NOT NULL
        AND i.company_id = $5
        AND LOWER(COALESCE(i.status, '')) NOT IN ('draft', 'cancelled')
      GROUP BY i.customer_id, p.name, p.pan, p.gstin
      ORDER BY total_receipts DESC
    `, [threshold, fy, startDate, endDate, companyId]);

    return res.json({
      financial_year: fy,
      threshold_limit: threshold,
      omitted: Number(fyStart) >= 2025,
      note: Number(fyStart) >= 2025 ? 'Section 206C(1H) was omitted from 1 April 2025 — no TCS on sale of goods from FY 2025-26.' : null,
      buyers: rows.map(r => ({
        ...r,
        total_receipts:        parseFloat(r.total_receipts),
        tcs_applicable:        parseFloat(r.tcs_applicable),
        tcs_already_collected: parseFloat(r.tcs_already_collected),
        tcs_balance_due:       Math.max(0, parseFloat(r.tcs_applicable) - parseFloat(r.tcs_already_collected)),
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

export default router;
