import express from 'express';
import pool from '../../config/db.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import { companyOf } from '../../shared/scope.js';
import { toCsvObjects } from '../../shared/csv.js';
// ⚠ These four were CALLED but never imported — every e-invoice / e-way-bill
// endpoint threw ReferenceError and answered 500. Caught by `npm run lint`.
import {
  buildIrpPayload, buildEwbPayload, irpConfigured, submitToIrp,
} from './services/eInvoice.service.js';
import { gstr1Data, gstr3bData, parsePeriod } from './services/gstReturns.service.js';
import { TDS_SECTIONS } from './services/tdsCompute.service.js';
import { taxSettings, dueDateFor, gstPeriod } from './services/taxCalendar.service.js';
import { gstPeriods, gstDue, payGst, cancelGst } from './services/gstPayment.service.js';
import { logAudit } from '../../services/AuditService.js';

const router = express.Router();
// The router-level requirePermission('finance','view') below is a floor, not a
// gate on writes: every mutating route must name its own action. Without one, a
// view-only finance role could file GST returns, record TDS and raise self
// invoices. Audit logging records who did it; it does not authorise it.
router.use(requirePermission('finance', 'view'));

// ── GST Rate master ───────────────────────────────────────────────────────────
const GST_RATES = [0, 5, 12, 18, 28];

// ── Helpers ───────────────────────────────────────────────────────────────────

// GSTIN format: 2-digit state code + 10-char PAN + entity code + Z + check digit
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function validateGSTIN(gstin) {
  if (!gstin) return true; // null/empty is allowed (unregistered party)
  return GSTIN_REGEX.test(gstin.trim().toUpperCase());
}

// applyRounding: respects gst_rounding setting from company_settings
// method: 'round' (default) | 'floor' | 'ceil'
function applyRounding(value, method = 'round') {
  const factor = 100; // 2 decimal places
  if (method === 'floor') return Math.floor(value * factor) / factor;
  if (method === 'ceil')  return Math.ceil(value  * factor) / factor;
  return Math.round(value * factor) / factor;
}

function computeGST(amount, rate, isIGST = false, roundingMethod = 'round') {
  const gst = applyRounding(amount * rate / 100, roundingMethod);
  if (isIGST) return { igst: gst, cgst: 0, sgst: 0, total_gst: gst };
  const half = applyRounding(gst / 2, roundingMethod);
  return { igst: 0, cgst: half, sgst: gst - half, total_gst: gst };
}

// Shared helper: read company's gst_rounding setting
async function getGSTRounding(companyId) {
  try {
    const { rows } = await pool.query(
      `SELECT settings->>'gst_rounding' AS m FROM company_settings WHERE company_id=$1 AND module='finance' LIMIT 1`,
      [companyId ?? 0]
    );
    return rows[0]?.m || 'round';
  } catch { return 'round'; }
}

function isIGST(sellerState, buyerState) {
  return sellerState && buyerState && sellerState !== buyerState;
}


// ── Company tax identity (GSTIN / PAN / TAN) ─────────────────────────────────
// The page read /company-profile, which is closed to the Finance role, so a
// Finance user always saw "GSTIN not configured". finance:view is enough here;
// editing stays on Settings → Company Profile.
router.get('/company-tax-ids', async (req, res) => {
  try {
    const { rows: [c] } = await pool.query(
      `SELECT name, gstin, pan, tan, state, state_code FROM companies WHERE id = $1`, [companyOf(req)]);
    if (!c) return res.status(404).json({ error: 'Company not found' });
    const gstinState = c.gstin ? c.gstin.slice(0, 2) : null;
    return res.json({ ...c, gstin_state_code: gstinState });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// ── Filing status endpoints ───────────────────────────────────────────────────
const RETURN_TYPES = ['gstr1', 'gstr3b'];
router.get('/filing-status', async (req, res) => {
  const { period, type = 'gstr1' } = req.query;
  if (!period) return res.status(400).json({ error: 'period required' });
  const company_id = companyOf(req);
  try {
    const { rows } = await pool.query(
      `SELECT status, reference_no, filed_at, notes, updated_at FROM gst_filings
       WHERE company_id=$1 AND period=$2 AND return_type=$3`,
      [company_id, period, type]
    );
    return res.json(rows[0] || { status: 'draft' });
  } catch {
    return res.json({ status: 'draft' });
  }
});

// GET /filing-status/list?financial_year=2026 — every month of the FY, both returns
router.get('/filing-status/list', async (req, res) => {
  const now = new Date();
  const fy = Number(req.query.financial_year) || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
  const periods = Array.from({ length: 12 }, (_, i) => { const m = ((i + 3) % 12) + 1; const y = m >= 4 ? fy : fy + 1; return `${String(m).padStart(2, '0')}${y}`; });
  try {
    const { rows } = await pool.query(
      `SELECT period, return_type, status, reference_no, filed_at FROM gst_filings WHERE company_id = $1 AND period = ANY($2)`,
      [companyOf(req), periods]);
    return res.json({ financial_year: fy, periods, filings: rows });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

// POST /filing-status — mark filed (ARN required), nil-filed (only when the
// period really has no documents), or back to draft ("Reopen").
router.post('/filing-status', requirePermission('finance', 'edit'), async (req, res) => {
  const { period, return_type, status, reference_no, filed_at, notes } = req.body || {};
  const company_id = companyOf(req);
  const p = parsePeriod(period);
  if (!p) return res.status(422).json({ error: 'period must be MMYYYY (e.g. 102026)' });
  if (!RETURN_TYPES.includes(return_type)) return res.status(422).json({ error: 'return_type must be gstr1 or gstr3b' });
  if (!['draft', 'filed', 'nil_filed'].includes(status)) return res.status(422).json({ error: 'status must be draft, filed or nil_filed' });
  const today = new Date().toLocaleDateString('en-CA');
  const filedOn = filed_at ? String(filed_at).slice(0, 10) : today;
  if (status !== 'draft') {
    const periodEnd = new Date(p.year, p.month, 0).toLocaleDateString('en-CA');
    if (today <= periodEnd) return res.status(422).json({ error: 'A return can be filed only after its month has ended.' });
    if (filedOn > today) return res.status(422).json({ error: 'The filing date cannot be in the future.' });
  }
  if (status === 'filed' && !String(reference_no || '').trim()) {
    return res.status(422).json({ error: 'Enter the ARN (acknowledgement number) the GST portal gave you.' });
  }
  try {
    if (status === 'nil_filed') {
      const data = return_type === 'gstr1' ? await gstr1Data(pool, company_id, period) : await gstr3bData(pool, company_id, period);
      const docs = return_type === 'gstr1'
        ? data.invoices.length + data.credit_notes.length
        : data.sales_before_notes.docs + data.itc_gross.docs + data.rcm_inward.docs;
      if (docs > 0) return res.status(422).json({ error: `This period has ${docs} document(s) — it is not a nil return.`, code: 'NOT_NIL' });
    }
    const { rows } = await pool.query(`
      INSERT INTO gst_filings (company_id, period, return_type, status, reference_no, filed_at, notes, created_by, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
      ON CONFLICT (company_id, period, return_type)
      DO UPDATE SET status=$4, reference_no=$5, filed_at=$6, notes=$7, updated_at=NOW()
      RETURNING *
    `, [company_id, period, return_type, status,
        status === 'draft' ? null : (String(reference_no || '').trim() || null),
        status === 'draft' ? null : filedOn, notes || null, req.user?.userId ?? req.user?.id ?? null]);
    return res.json(rows[0]);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GSTR-1 Data (Outward Supplies) ────────────────────────────────────────────
router.get('/gstr1', async (req, res) => {
  if (!parsePeriod(req.query.period)) return res.status(400).json({ error: 'period required (MMYYYY)' });
  try {
    return res.json(await gstr1Data(pool, companyOf(req), req.query.period));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GSTR-3B Summary ───────────────────────────────────────────────────────────
router.get('/gstr3b', async (req, res) => {
  if (!parsePeriod(req.query.period)) return res.status(400).json({ error: 'period required (MMYYYY)' });
  try {
    return res.json(await gstr3bData(pool, companyOf(req), req.query.period));
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── GST calendar — due dates + filing status for every month of the FY ────────
router.get('/calendar', async (req, res) => {
  const companyId = companyOf(req);
  const now = new Date();
  const fy = Number(req.query.financial_year) || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
  try {
    const settings = await taxSettings(pool, companyId);
    const months = Array.from({ length: 12 }, (_, i) => { const m = ((i + 3) % 12) + 1; return { m, y: m >= 4 ? fy : fy + 1 }; });
    const periods = months.map(({ y, m }) => gstPeriod(y, m));
    const { rows: filings } = await pool.query(
      `SELECT period, return_type, status, reference_no, filed_at FROM gst_filings WHERE company_id = $1 AND period = ANY($2)`,
      [companyId, periods]);
    const today = now.toLocaleDateString('en-CA');
    const out = [];
    for (const { y, m } of months) {
      for (const kind of RETURN_TYPES) {
        const due = dueDateFor(kind, y, m, settings);
        if (!due) continue;
        const period = gstPeriod(y, m);
        const f = filings.find(x => x.period === period && x.return_type === kind);
        const done = f && ['filed', 'nil_filed'].includes(f.status);
        const label = new Date(y, m - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' });
        out.push({
          kind, period, due_date: due,
          description: `${kind === 'gstr1' ? 'GSTR-1' : 'GSTR-3B'} — ${settings.gst_filing_frequency === 'Quarterly' ? `quarter ending ${label}` : label}`,
          filing_status: f?.status || 'draft', reference_no: f?.reference_no || null, filed_at: f?.filed_at || null,
          status: done ? 'filed' : due < today ? 'overdue' : due === today ? 'due_today' : 'upcoming',
          days_remaining: Math.round((new Date(`${due}T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000),
        });
      }
    }
    out.push({ kind: 'gstr9', period: `${fy}-${fy + 1}`, due_date: `${fy + 1}-12-31`, description: `GSTR-9 annual return ${fy}-${String(fy + 1).slice(2)}`,
      filing_status: 'draft', status: `${fy + 1}-12-31` < today ? 'overdue' : 'upcoming',
      days_remaining: Math.round((new Date(`${fy + 1}-12-31T00:00:00`) - new Date(`${today}T00:00:00`)) / 86400000) });
    return res.json({ financial_year: fy, frequency: settings.gst_filing_frequency, items: out.sort((a, b) => a.due_date.localeCompare(b.due_date)) });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});


// ── Compute GST on invoice ────────────────────────────────────────────────────
// Calculator only — reads the request body, writes nothing. 'view' is correct.
router.post('/compute', (req, res) => {
  const { amount, gst_rate, seller_state, buyer_state, seller_gstin, buyer_gstin } = req.body;
  if (!amount || gst_rate === undefined) {
    return res.status(400).json({ error: 'amount and gst_rate required' });
  }
  if (seller_gstin && !validateGSTIN(seller_gstin)) {
    return res.status(400).json({ error: `Invalid seller GSTIN format: ${seller_gstin}` });
  }
  if (buyer_gstin && !validateGSTIN(buyer_gstin)) {
    return res.status(400).json({ error: `Invalid buyer GSTIN format: ${buyer_gstin}` });
  }
  const interstate = isIGST(seller_state, buyer_state);
  const result = computeGST(parseFloat(amount), parseFloat(gst_rate), interstate);
  return res.json({
    taxable_amount: parseFloat(amount),
    gst_rate: parseFloat(gst_rate),
    supply_type: interstate ? 'interstate' : 'intrastate',
    ...result,
    invoice_total: parseFloat(amount) + result.total_gst,
  });
});

// ── TDS — moved (1 Dec 26) ────────────────────────────────────────────────────
// /gst/tds* was a SECOND TDS register next to /tds/*: POST /gst/tds wrote rows
// with no company_id and a rate that was always 10% (it read sectionData.rate,
// a field the master never had), and /gst/tds/compute was a third calculator.
// The section master is kept here for old callers; everything else answers 410.
router.get('/tds/sections', (req, res) => {
  const out = {};
  for (const [k, v] of Object.entries(TDS_SECTIONS)) if (k !== '192') out[k] = v;
  res.json(out);
});
const TDS_MOVED = (req, res) => res.status(410).json({
  error: 'TDS moved to Finance → Tax & Compliance → TDS (/api/v1/tds).', code: 'TDS_MOVED',
});
router.post('/tds/compute', TDS_MOVED);
router.get('/tds', TDS_MOVED);
router.post('/tds', TDS_MOVED);
router.get('/tds/summary', TDS_MOVED);

// ── RCM: list bills pending self-invoice generation ───────────────────────────
// Section 9(3)/9(4) CGST Act: registered buyers must pay GST on purchases from
// unregistered suppliers or notified services on reverse charge basis.
// Was unscoped — every tenant's RCM bills.
router.get('/rcm/bills', async (req, res) => {
  const { month, year, pending_only } = req.query;
  try {
    let q = `
      SELECT
        b.id, b.bill_number, b.bill_date, COALESCE(p.name, b.party_name) AS party_name,
        COALESCE(b.subtotal, 0) AS taxable_value,
        COALESCE(b.cgst, 0) AS cgst, COALESCE(b.sgst, 0) AS sgst,
        COALESCE(b.igst, 0) AS igst,
        b.total_amount, b.supply_type, b.is_rcm, b.status,
        b.rcm_self_invoice_id,
        rsi.self_invoice_number, rsi.total_gst AS rcm_tax,
        p.gstin AS supplier_gstin
      FROM bills b
      LEFT JOIN rcm_self_invoices rsi ON rsi.id = b.rcm_self_invoice_id
      LEFT JOIN parties p ON p.id = b.supplier_id
      WHERE b.is_rcm = true AND b.company_id = $1 AND b.deleted_at IS NULL
    `;
    const params = [companyOf(req)];
    if (month)  { params.push(parseInt(month));  q += ` AND EXTRACT(MONTH FROM b.bill_date) = $${params.length}`; }
    if (year)   { params.push(parseInt(year));   q += ` AND EXTRACT(YEAR  FROM b.bill_date) = $${params.length}`; }
    if (pending_only === 'true') q += ` AND b.rcm_self_invoice_id IS NULL`;
    q += ' ORDER BY b.bill_date DESC';

    const { rows } = await pool.query(q, params);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


// ── RCM: generate self-invoice for a bill ─────────────────────────────────────
// Creates the self-invoice document and posts the double-sided RCM journal:
//   DR  Input Tax Credit — CGST/SGST/IGST  (1020/1021/1022)
//   CR  GST Payable     — CGST/SGST/IGST  (2010/2011/2012)
// Both legs cancel each other in GSTR-3B Table 3.1(d) vs Table 4(A)(3).
router.post('/rcm/self-invoice', requirePermission('finance', 'add'), async (req, res) => {
  const { bill_id, invoice_date, gst_rate, supply_type = 'intrastate', notes, created_by } = req.body;
  if (!bill_id || !invoice_date) {
    return res.status(400).json({ error: 'bill_id and invoice_date are required' });
  }

  try {
    const { rows: [bill] } = await pool.query(
      `SELECT b.*, p.name AS p_name, p.gstin AS p_gstin
       FROM bills b LEFT JOIN parties p ON p.id = b.supplier_id
       WHERE b.id = $1 AND b.company_id = $2 AND b.deleted_at IS NULL`,
      [bill_id, companyOf(req)]
    );
    if (!bill) return res.status(404).json({ error: 'Bill not found' });
    if (!bill.is_rcm) return res.status(400).json({ error: 'This bill is not flagged as RCM.' });
    if (bill.rcm_self_invoice_id) {
      return res.status(409).json({ error: 'Self-invoice already generated for this bill.', self_invoice_id: bill.rcm_self_invoice_id });
    }

    const taxableValue = parseFloat(bill.subtotal || bill.total_amount);
    const rate = parseFloat(gst_rate || 18);
    const roundingMethod = await getGSTRounding(bill.company_id);
    const isIGSTSupply = (supply_type === 'interstate');
    const { cgst, sgst, igst, total_gst: totalGst } = computeGST(taxableValue, rate, isIGSTSupply, roundingMethod);

    // Generate sequential self-invoice number
    // Numbered per company; the UNIQUE(self_invoice_number) index is global, so
    // the company id is part of the number.
    const { rows: [{ cnt }] } = await pool.query('SELECT COUNT(*)::int AS cnt FROM rcm_self_invoices WHERE company_id = $1', [companyOf(req)]);
    const selfInvNumber = `RCM-SI-${companyOf(req)}-${String(cnt + 1).padStart(4, '0')}`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Insert self-invoice record
      const { rows: [si] } = await client.query(
        `INSERT INTO rcm_self_invoices
           (self_invoice_number, bill_id, invoice_date, supplier_name, supply_type,
            taxable_value, gst_rate, cgst_amount, sgst_amount, igst_amount, total_gst,
            total_amount, notes, created_by, company_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [selfInvNumber, bill_id, invoice_date,
         bill.p_name || bill.party_name || 'Unregistered Supplier',
         supply_type, taxableValue, rate, cgst, sgst, igst, totalGst,
         taxableValue + totalGst, notes || null, req.user?.userId ?? req.user?.id ?? created_by ?? null, companyOf(req)]
      );

      // Journal entry — DR ITC accounts, CR GST payable accounts
      const { rows: [{ max_num }] } = await client.query(
        `SELECT MAX(REGEXP_REPLACE(entry_number, '[^0-9]', '', 'g')::bigint) AS max_num FROM journal_entries WHERE entry_number LIKE 'JE%'`
      );
      const seq = (max_num || 0) + 1;
      const entryNumber = `JE${String(seq).padStart(4, '0')}`;

      const { rows: [je] } = await client.query(
        `INSERT INTO journal_entries
           (entry_number, entry_date, entry_type, reference_type, reference_id,
            description, is_posted, status, created_by, company_id)
         VALUES ($1,$2,'RCM',$3,$4,$5,true,'posted',$6,$7) RETURNING *`,
        [entryNumber, invoice_date, 'rcm_self_invoice', si.id,
         `RCM Self-Invoice ${selfInvNumber} — ${bill.p_name || 'Unregistered Supplier'}`,
         created_by || null, companyOf(req)]
      );

      // ITC accounts (debit) and GST payable accounts (credit) per supply type
      const itcLines   = isIGSTSupply
        ? [{ code: '1022', amt: igst, desc: 'IGST ITC on RCM' }]
        : [{ code: '1020', amt: cgst, desc: 'CGST ITC on RCM' }, { code: '1021', amt: sgst, desc: 'SGST ITC on RCM' }];
      const taxLines   = isIGSTSupply
        ? [{ code: '2012', amt: igst, desc: 'IGST Payable — RCM' }]
        : [{ code: '2010', amt: cgst, desc: 'CGST Payable — RCM' }, { code: '2011', amt: sgst, desc: 'SGST Payable — RCM' }];

      for (const l of itcLines) {
        if (l.amt <= 0) continue;
        const { rows: [acc] } = await client.query(
          `SELECT id FROM chart_of_accounts WHERE code=$1 LIMIT 1`, [l.code]
        );
        await client.query(
          // company_id on the line, not only the entry (see §174.4 / §175.4).
          `INSERT INTO journal_lines (entry_id, account_id, account_code, narration, debit, credit, company_id)
           VALUES ($1,$2,$3,$4,$5,0,$6)`,
          [je.id, acc?.id || null, l.code, l.desc, l.amt, companyOf(req)]
        );
      }
      for (const l of taxLines) {
        if (l.amt <= 0) continue;
        const { rows: [acc] } = await client.query(
          `SELECT id FROM chart_of_accounts WHERE code=$1 LIMIT 1`, [l.code]
        );
        await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, narration, debit, credit, company_id)
           VALUES ($1,$2,$3,$4,0,$5,$6)`,
          [je.id, acc?.id || null, l.code, l.desc, l.amt, companyOf(req)]
        );
      }

      // Update totals on journal entry
      await client.query(
        `UPDATE journal_entries SET total_debit=$1, total_credit=$2 WHERE id=$3`,
        [totalGst, totalGst, je.id]
      );

      // Link journal entry to self-invoice and self-invoice to bill
      await client.query(`UPDATE rcm_self_invoices SET journal_entry_id=$1 WHERE id=$2`, [je.id, si.id]);
      await client.query(`UPDATE bills SET rcm_self_invoice_id=$1 WHERE id=$2`, [si.id, bill_id]);

      await client.query('COMMIT');
      return res.status(201).json({
        self_invoice: { ...si, journal_entry_id: je.id },
        journal_entry_number: entryNumber,
        cgst, sgst, igst,
        total_gst: totalGst,
        message: `Self-invoice ${selfInvNumber} generated. RCM journal entry posted.`,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── RCM: GSTR-3B Table 3.1(d) — inward supplies under RCM ───────────────────
router.get('/rcm/gstr3b-table', async (req, res) => {
  const { period } = req.query; // MMYYYY
  if (!period) return res.status(400).json({ error: 'period required (MMYYYY)' });
  const month = parseInt(period.slice(0, 2));
  const year  = parseInt(period.slice(2));
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  try {
    const { rows } = await pool.query(`
      SELECT
        COALESCE(SUM(taxable_value), 0)  AS taxable_value,
        COALESCE(SUM(igst_amount), 0)    AS igst,
        COALESCE(SUM(cgst_amount), 0)    AS cgst,
        COALESCE(SUM(sgst_amount), 0)    AS sgst,
        COUNT(*)::int                    AS invoice_count
      FROM rcm_self_invoices
      WHERE EXTRACT(MONTH FROM invoice_date) = $1
        AND EXTRACT(YEAR  FROM invoice_date) = $2
        AND company_id = $3
    `, [month, year, companyId]);

    const r = rows[0];
    return res.json({
      period,
      table_3_1_d: {
        description:   'Inward supplies liable to reverse charge',
        taxable_value: parseFloat(r.taxable_value),
        igst:          parseFloat(r.igst),
        cgst:          parseFloat(r.cgst),
        sgst:          parseFloat(r.sgst),
        invoice_count: r.invoice_count,
      },
      note: 'ITC on RCM is claimable in Table 4(A)(3) of GSTR-3B only in the month of actual payment to the government.',
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── CSV helpers ───────────────────────────────────────────────────────────────
// The local csvEscape/toCSV this replaces quoted for commas, quotes and
// newlines and stopped there — which leaves a party name beginning with = + - @
// to be EVALUATED by whatever opens a GSTR return. `minimal: true` keeps the
// conditional quoting, so the bytes of a well-formed return are unchanged and
// only the injection is closed. See shared/csv.js.
const toCSV = (rows) => (rows.length ? toCsvObjects(rows, { minimal: true }) : '');

function fmtDate(d) {
  if (!d) return '';
  const dt = new Date(d);
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yyyy = dt.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function fmtAmt(v) { return parseFloat(v || 0).toFixed(2); }

// ── GET /gstr1/export?period=MMYYYY ──────────────────────────────────────────
// GSTN offline-tool style CSV: B2B, B2C, credit notes (CDNR) and HSN summary.
// Same figures as GET /gstr1 (gstReturns.service.js).
router.get('/gstr1/export', async (req, res) => {
  const { period } = req.query;
  if (!parsePeriod(period)) {
    return res.status(400).json({ error: 'period required in MMYYYY format (e.g. 032026)' });
  }
  try {
    const d = await gstr1Data(pool, companyOf(req), period);
    const b2bCsv = toCSV(d.b2b.map(r => ({
      'GSTIN of Recipient':  r.party_gstin || '',
      'Receiver Name':       r.party_name  || 'Unknown',
      'Invoice Number':      r.invoice_number,
      'Invoice Date':        fmtDate(r.invoice_date),
      'Invoice Value':       fmtAmt(r.total_amount),
      'Place of Supply':     r.party_state || '',
      'Reverse Charge':      r.reverse_charge ? 'Y' : 'N',
      'Applicable % of Tax Rate': '',
      'Invoice Type':        'Regular',
      'E-Commerce GSTIN':    '',
      'Rate':                fmtAmt(r.gst_rate),
      'Taxable Value':       fmtAmt(r.taxable_value),
      'Integrated Tax Amt':  fmtAmt(r.igst),
      'Central Tax Amt':     fmtAmt(r.cgst),
      'State/UT Tax Amt':    fmtAmt(r.sgst),
      'Cess Amount':         '0.00',
    })));
    // B2C Large = inter-state invoice to an unregistered buyer above ₹1 lakh.
    const b2cCsv = toCSV(d.b2c.map(r => ({
      'Type':                Number(r.igst) > 0 && Number(r.total_amount) > 100000 ? 'B2CL' : 'B2CS',
      'Invoice Number':      r.invoice_number,
      'Place of Supply':     r.party_state || '',
      'Rate':                fmtAmt(r.gst_rate),
      'Taxable Value':       fmtAmt(r.taxable_value),
      'Integrated Tax Amt':  fmtAmt(r.igst),
      'Central Tax Amt':     fmtAmt(r.cgst),
      'State/UT Tax Amt':    fmtAmt(r.sgst),
      'Cess Amount':         '0.00',
    })));
    const cdnCsv = toCSV(d.credit_notes.map(r => ({
      'GSTIN of Recipient': r.party_gstin || '',
      'Receiver Name':      r.party_name || '',
      'Note Number':        r.note_number,
      'Note Date':          fmtDate(r.note_date),
      'Note Type':          'C',
      'Original Invoice':   r.original_invoice || '',
      'Note Value':         fmtAmt(r.total_amount),
      'Taxable Value':      fmtAmt(r.taxable_value),
      'Integrated Tax Amt': fmtAmt(r.igst),
      'Central Tax Amt':    fmtAmt(r.cgst),
      'State/UT Tax Amt':   fmtAmt(r.sgst),
    })));
    const hsnCsv = toCSV(d.hsn.map(h => ({
      'HSN/SAC': h.hsn_sac, 'Rate': fmtAmt(h.gst_rate), 'Invoices': h.invoices, 'Taxable Value': fmtAmt(h.taxable_value),
      'Integrated Tax Amt': fmtAmt(h.igst), 'Central Tax Amt': fmtAmt(h.cgst), 'State/UT Tax Amt': fmtAmt(h.sgst),
    })));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GSTR1_${period}.csv"`);
    res.send([
      `# GSTR-1 Export — Period: ${period.slice(0, 2)}/${period.slice(2)} — Generated: ${new Date().toISOString()}`,
      `# B2B Invoices (${d.b2b.length} records)`, b2bCsv || '(none)', '',
      `# B2C Invoices (${d.b2c.length} records)`, b2cCsv || '(none)', '',
      `# Credit Notes — CDNR (${d.credit_notes.length} records)`, cdnCsv || '(none)', '',
      `# HSN Summary (${d.hsn.length} rows)`, hsnCsv || '(none)',
    ].join('\r\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /gstr3b/export?period=MMYYYY ─────────────────────────────────────────
// Table 3.1 – 6.1 CSV. Same figures (and the same Section 49 set-off) as GET /gstr3b.
router.get('/gstr3b/export', async (req, res) => {
  const { period } = req.query;
  const p = parsePeriod(period);
  if (!p) return res.status(400).json({ error: 'period required in MMYYYY format (e.g. 032026)' });
  try {
    const d = await gstr3bData(pool, companyOf(req), period);
    const o = d.outward_supplies, r = d.rcm_inward, i = d.itc_gross, rv = d.itc_reversed;
    const row = (Section, Description, tv, ig, cg, sg) => ({ Section, Description, 'Taxable Value': tv === '' ? '' : fmtAmt(tv), 'Integrated Tax': fmtAmt(ig), 'Central Tax': fmtAmt(cg), 'State/UT Tax': fmtAmt(sg), Cess: '0.00' });
    const rows = [
      row('3.1(a)', 'Outward taxable supplies (net of credit notes)', o.taxable_value, o.igst, o.cgst, o.sgst),
      row('3.1(d)', 'Inward supplies liable to reverse charge', r.taxable_value, r.igst, r.cgst, r.sgst),
      row('4(A)(3)', 'ITC — inward supplies liable to reverse charge', '', r.igst, r.cgst, r.sgst),
      row('4(A)(5)', 'ITC — all other ITC', '', i.igst - r.igst, i.cgst - r.cgst, i.sgst - r.sgst),
      row('4(B)(2)', 'ITC reversed — debit notes', '', rv.igst, rv.cgst, rv.sgst),
      row('4(C)', 'Net ITC available', '', d.itc_available.igst, d.itc_available.cgst, d.itc_available.sgst),
      row('6.1', 'Tax payable after set-off (incl. RCM in cash)', '', d.igst_payable, d.cgst_payable, d.sgst_payable),
    ];
    const mmm = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][p.month - 1];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="GSTR3B_${period}.csv"`);
    res.send(`# GSTR-3B Summary — Period: ${mmm} ${p.year} — Generated: ${new Date().toISOString()}\r\n` + toCSV(rows));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ── POST /gst/e-invoice/generate — E-Invoice (IRN) ───────────────────────────
// Legal mandate under GST Rule 48(4) for businesses with turnover > ₹5 Cr.
//
// Builds and VALIDATES a complete IRP payload (see eInvoice.service.js, which
// documents what the old inline version got wrong — no ItemList, wrong date
// format, placeholder seller details, an always-zero assessable value).
// Submission itself is not implemented and says so with a distinct code rather
// than returning something that looks like success.
router.post('/e-invoice/generate', requirePermission('finance', 'add'), async (req, res) => {
  const { invoice_id } = req.body;
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  try {
    const { payload, problems, invoice } = await buildIrpPayload(pool, {
      invoiceId: invoice_id, companyId,
    });

    // The duplicate guard is real now. It used to test `inv.irn`, and invoices
    // had no irn column, so it read undefined on every call and never fired.
    if (invoice.irn) {
      return res.status(409).json({
        error: 'IRN already generated for this invoice',
        irn: invoice.irn,
        ack_no: invoice.irn_ack_no,
        ack_date: invoice.irn_ack_date,
      });
    }

    if (problems.length) {
      return res.status(422).json({
        error: 'This invoice cannot be sent to the IRP yet.',
        code: 'EINVOICE_VALIDATION_FAILED',
        problems,
        irp_payload: payload,
      });
    }

    if (!irpConfigured()) {
      return res.status(503).json({
        error: 'E-invoicing is not configured. Set IRP_API_KEY, IRP_API_SECRET and IRP_GSTIN.',
        code: 'IRP_NOT_CONFIGURED',
        validated: true,
        irp_payload: payload,
      });
    }

    // Throws 501 — see eInvoice.service.js. Deliberately not faked.
    const ack = await submitToIrp(payload);
    const { rows: [saved] } = await pool.query(
      `UPDATE invoices
          SET irn = $2, irn_ack_no = $3, irn_ack_date = $4,
              irn_status = 'active', signed_qr_code = $5
        WHERE id = $1 RETURNING id, invoice_number, irn, irn_ack_no, irn_ack_date`,
      [invoice_id, ack.Irn, ack.AckNo, ack.AckDt, ack.SignedQRCode]
    );
    res.status(201).json(saved);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

// ── POST /gst/e-way-bill/generate — E-Way Bill stub ──────────────────────────
// Legal mandate under GST Rule 138 for goods movement > ₹50,000.
router.post('/e-way-bill/generate', requirePermission('finance', 'add'), async (req, res) => {
  const { invoice_id, vehicle_number, transporter_id, transport_mode, distance_km } = req.body;
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  try {
    const { payload, problems, invoice } = await buildEwbPayload(pool, {
      invoiceId: invoice_id, companyId,
      vehicleNumber: vehicle_number,
      transporterId: transporter_id,
      transportMode: transport_mode,
      distanceKm: distance_km,
    });

    if (invoice.ewb_no) {
      return res.status(409).json({
        error: 'An e-way bill already exists for this invoice',
        ewb_no: invoice.ewb_no,
        valid_until: invoice.ewb_valid_until,
      });
    }

    if (problems.length) {
      return res.status(422).json({
        error: 'This consignment cannot be sent to the e-way-bill portal yet.',
        code: 'EWB_VALIDATION_FAILED',
        problems,
        ewb_payload: payload,
      });
    }

    // Rule 138 applies above the consignment-value threshold; below it, no bill
    // is required and generating one would be wrong rather than merely unneeded.
    const EWB_THRESHOLD = 50000;
    if (parseFloat(payload.ValDtls.TotInvVal || 0) < EWB_THRESHOLD) {
      return res.status(422).json({
        error: `Consignment value ${payload.ValDtls.TotInvVal} is below the ${EWB_THRESHOLD} e-way-bill threshold.`,
        code: 'EWB_NOT_REQUIRED',
        ewb_payload: payload,
      });
    }

    return res.status(503).json({
      error: 'E-way-bill submission is not implemented: it needs a provider, credentials and a sandbox run.',
      code: 'EWB_NOT_IMPLEMENTED',
      validated: true,
      ewb_payload: payload,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

// ── GET /gst/gstr9 — GSTR-9 Annual Return ────────────────────────────────────
// CGST Act Section 44 — annual return; penalty ₹200/day if not filed.
router.get('/gstr9', requirePermission('finance', 'view'), async (req, res) => {
  const { financial_year } = req.query;
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  const now = new Date();
  const fyYear = financial_year || (now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
  const fyStart = `${fyYear}-04-01`;
  const fyEnd   = `${parseInt(fyYear) + 1}-03-31`;

  try {
    const [salesRow, purchaseRow, itcRow] = await Promise.all([
      pool.query(`
        SELECT
          COALESCE(SUM(subtotal), 0) AS taxable_value,
          COALESCE(SUM(cgst), 0) AS cgst,
          COALESCE(SUM(sgst), 0) AS sgst,
          COALESCE(SUM(igst), 0) AS igst,
          COALESCE(SUM(total_amount), 0) AS total_value
        FROM invoices
        WHERE DATE(invoice_date) BETWEEN $1 AND $2
          AND company_id = $3
          AND status NOT IN ('draft','cancelled')
      `, [fyStart, fyEnd, companyId]),

      pool.query(`
        SELECT
          COALESCE(SUM(subtotal), 0) AS taxable_value,
          COALESCE(SUM(cgst), 0) AS cgst,
          COALESCE(SUM(sgst), 0) AS sgst,
          COALESCE(SUM(igst), 0) AS igst,
          COALESCE(SUM(total_amount), 0) AS total_value
        FROM bills
        WHERE DATE(bill_date) BETWEEN $1 AND $2
          AND company_id = $3
          AND status NOT IN ('draft','cancelled')
      `, [fyStart, fyEnd, companyId]),

      pool.query(`
        SELECT
          COALESCE(SUM(jl.debit - jl.credit), 0) AS itc_claimed
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        JOIN chart_of_accounts coa ON coa.id = jl.account_id
        WHERE coa.code IN ('1020','1021','1022')
          AND je.status = 'posted'
          AND DATE(je.entry_date) BETWEEN $1 AND $2
          AND jl.company_id = $3
      `, [fyStart, fyEnd, companyId]),
    ]);

    res.json({
      financial_year: `${fyYear}-${parseInt(fyYear) + 1}`,
      period: { from: fyStart, to: fyEnd },
      outward_supplies: salesRow.rows[0],
      inward_supplies: purchaseRow.rows[0],
      itc_claimed: parseFloat(itcRow.rows[0]?.itc_claimed ?? 0),
      note: 'GSTR-9 summary view. For official filing, verify with GSTN portal and your CA.',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /gst/itc-ledger — ITC (Input Tax Credit) Ledger ──────────────────────
router.get('/itc-ledger', requirePermission('finance', 'view'), async (req, res) => {
  const { from_date, to_date } = req.query;
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  const now = new Date();
  const fyStart = from_date || `${now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1}-04-01`;
  const fyEnd   = to_date   || now.toISOString().split('T')[0];

  try {
    const { rows } = await pool.query(`
      SELECT
        DATE(je.entry_date)        AS date,
        je.entry_number,
        je.description,
        coa.code                   AS account_code,
        coa.name                   AS account_name,
        CASE coa.code
          WHEN '1020' THEN 'CGST ITC'
          WHEN '1021' THEN 'SGST ITC'
          WHEN '1022' THEN 'IGST ITC'
        END AS itc_type,
        jl.debit                   AS itc_claimed,
        jl.credit                  AS itc_utilized,
        je.reference_type,
        je.reference_id
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      WHERE coa.code IN ('1020','1021','1022')
        AND je.status = 'posted'
        AND DATE(je.entry_date) BETWEEN $1 AND $2
        AND jl.company_id = $3
      ORDER BY je.entry_date, je.entry_number
    `, [fyStart, fyEnd, companyId]);

    const totalClaimed  = rows.reduce((s, r) => s + parseFloat(r.itc_claimed || 0), 0);
    const totalUtilized = rows.reduce((s, r) => s + parseFloat(r.itc_utilized || 0), 0);

    res.json({
      period: { from: fyStart, to: fyEnd },
      summary: { total_claimed: totalClaimed, total_utilized: totalUtilized, balance: totalClaimed - totalUtilized },
      ledger: rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Portal route without GSP credentials (27 Nov 26) ─────────────────────────
// Until a GSP is configured, Finance downloads the validated payload from
// /e-invoice/generate (irp_payload), uploads it on the IRP portal (Bulk
// Generation), and records here what the portal returns. Same for the e-way bill.
const IRN_RE = /^[0-9a-f]{64}$/i;
router.post('/e-invoice/record', requirePermission('finance', 'edit'), async (req, res) => {
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  const { invoice_id, irn, ack_no, ack_date } = req.body || {};
  if (!IRN_RE.test(String(irn || '').trim())) return res.status(422).json({ error: 'The IRN is the 64-character code the portal shows.' });
  if (!String(ack_no || '').trim()) return res.status(422).json({ error: 'Acknowledgement number is required.' });
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(ack_date || '')) return res.status(422).json({ error: 'Acknowledgement date is required.' });
  try {
    const { rows: [saved] } = await pool.query(
      `UPDATE invoices SET irn = $2, irn_ack_no = $3, irn_ack_date = $4::timestamptz, irn_status = 'active'
        WHERE id = $1 AND irn IS NULL AND ($5::int IS NULL OR company_id = $5::int)
        RETURNING id, invoice_number, irn, irn_ack_no, irn_ack_date`,
      [invoice_id, String(irn).trim().toLowerCase(), String(ack_no).trim(), ack_date, companyId]);
    if (!saved) return res.status(409).json({ error: 'Invoice not found, or it already has an IRN.' });
    res.json(saved);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/e-way-bill/record', requirePermission('finance', 'edit'), async (req, res) => {
  const companyId = companyOf(req) ?? req.scope?.company_id ?? null;
  const { invoice_id, ewb_no, ewb_date, valid_until } = req.body || {};
  if (!/^[0-9]{12}$/.test(String(ewb_no || '').trim())) return res.status(422).json({ error: 'The e-way bill number has 12 digits.' });
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(ewb_date || '') || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(valid_until || '')) {
    return res.status(422).json({ error: 'E-way bill date and valid-until date are required.' });
  }
  try {
    const { rows: [saved] } = await pool.query(
      `UPDATE invoices SET ewb_no = $2, ewb_date = $3::timestamptz, ewb_valid_until = $4::timestamptz
        WHERE id = $1 AND ewb_no IS NULL AND ($5::int IS NULL OR company_id = $5::int)
        RETURNING id, invoice_number, ewb_no, ewb_date, ewb_valid_until`,
      [invoice_id, String(ewb_no).trim(), ewb_date, valid_until, companyId]);
    if (!saved) return res.status(409).json({ error: 'Invoice not found, or it already has an e-way bill.' });
    res.json(saved);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /gst/gstr2b/reconcile — GSTR-2B vs purchase bills (27 Nov 26) ────────
// Body: { period: 'YYYY-MM', rows: [{ gstin, invoice_number, invoice_date,
// taxable, igst, cgst, sgst }] } — the 2B the GST portal published for the
// month (the page parses the portal JSON or a CSV). Read-only: nothing is
// stored or posted. Matching key = supplier GSTIN + invoice number (case and
// punctuation ignored); amounts agree within ₹1.
const invKey = (g, n) => `${String(g || '').toUpperCase().trim()}|${String(n || '').toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
router.post('/gstr2b/reconcile', async (req, res) => {
  try {
    const companyId = companyOf(req);
    const { period, rows } = req.body || {};
    if (!/^[0-9]{4}-[0-9]{2}$/.test(period || '')) return res.status(422).json({ error: 'period must look like 2026-10.' });
    if (!Array.isArray(rows)) return res.status(422).json({ error: 'rows must be a list.' });
    const from = `${period}-01`;
    const { rows: bills } = await pool.query(`
      SELECT b.id, b.bill_number, b.bill_date, COALESCE(p.name, b.party_name) AS supplier, p.gstin,
             COALESCE(b.subtotal, 0)::float AS taxable, COALESCE(b.igst, 0)::float AS igst,
             COALESCE(b.cgst, 0)::float AS cgst, COALESCE(b.sgst, 0)::float AS sgst
        FROM bills b
        LEFT JOIN parties p ON p.id = b.supplier_id
       WHERE b.deleted_at IS NULL AND LOWER(COALESCE(b.status, '')) NOT IN ('draft','cancelled','rejected')
         AND b.bill_date >= $2::date AND b.bill_date < ($2::date + INTERVAL '1 month')
         AND ($1::int IS NULL OR b.company_id = $1::int)`, [companyId, from]);
    const book = new Map(bills.map(b => [invKey(b.gstin, b.bill_number), b]));
    const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const matched = [], mismatched = [], notInBooks = [];
    const seen = new Set();
    for (const r of rows) {
      const k = invKey(r.gstin, r.invoice_number);
      const b = book.get(k);
      const portal = { gstin: r.gstin, invoice_number: r.invoice_number, invoice_date: r.invoice_date || null,
        taxable: num(r.taxable), igst: num(r.igst), cgst: num(r.cgst), sgst: num(r.sgst) };
      if (!b) { notInBooks.push(portal); continue; }
      seen.add(k);
      const diffs = ['taxable', 'igst', 'cgst', 'sgst'].filter(f => Math.abs(num(b[f]) - portal[f]) > 1)
        .map(f => ({ field: f, books: num(b[f]), portal: portal[f] }));
      const row = { ...portal, bill_id: b.id, bill_number: b.bill_number, supplier: b.supplier };
      (diffs.length ? mismatched : matched).push(diffs.length ? { ...row, diffs } : row);
    }
    const notIn2b = bills.filter(b => !seen.has(invKey(b.gstin, b.bill_number))).map(b => ({
      bill_id: b.id, bill_number: b.bill_number, supplier: b.supplier, gstin: b.gstin, bill_date: b.bill_date,
      taxable: num(b.taxable), igst: b.igst, cgst: b.cgst, sgst: b.sgst, itc_at_risk: num(b.igst + b.cgst + b.sgst),
      reason: b.gstin ? 'Supplier has not filed this invoice yet' : 'Supplier has no GSTIN in Pulse',
    }));
    const tax = (list) => num(list.reduce((t, x) => t + (x.igst || 0) + (x.cgst || 0) + (x.sgst || 0), 0));
    res.json({ period, summary: {
      matched: matched.length, mismatched: mismatched.length, not_in_books: notInBooks.length, not_in_2b: notIn2b.length,
      itc_in_2b: tax(rows.map(r => ({ igst: num(r.igst), cgst: num(r.cgst), sgst: num(r.sgst) }))),
      itc_in_books: tax(bills), itc_at_risk: tax(notIn2b),
    }, matched, mismatched, not_in_books: notInBooks, not_in_2b: notIn2b });
  } catch (e) {
    console.error('[POST /gst/gstr2b/reconcile]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GST payments (2 Dec 26) ───────────────────────────────────────────────────
// What each ended month owes (GSTR-3B split: liability, input credit set off,
// cash), and the payment recorded against it. Paying the cash part needs a
// super-admin-approved Daily Payment Request line for the period. Rules in
// services/gstPayment.service.js.
const gstFail = (res, e) => (e.status && e.status < 500
  ? res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
  : res.status(500).json({ error: e.message }));
const uidOf = (req) => req.user?.userId ?? req.user?.id ?? null;

router.get('/payments', async (req, res) => {
  try { res.json(await gstPeriods(companyOf(req), { months: Math.min(24, Math.max(1, Number(req.query.months) || 12)) })); }
  catch (e) { gstFail(res, e); }
});

router.get('/payments/due/:period', async (req, res) => {
  try { res.json(await gstDue(pool, companyOf(req), req.params.period)); }
  catch (e) { gstFail(res, e); }
});

router.post('/payments', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const row = await payGst(companyOf(req), req.body || {}, uidOf(req));
    logAudit({ userId: uidOf(req), module: 'finance', recordId: row.id, recordType: 'gst_payment', action: 'create', newData: row, req });
    res.status(201).json(row);
  } catch (e) { gstFail(res, e); }
});

router.post('/payments/:id/cancel', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const row = await cancelGst(companyOf(req), req.params.id, req.body?.reason, uidOf(req));
    logAudit({ userId: uidOf(req), module: 'finance', recordId: row.id, recordType: 'gst_payment', action: 'cancel', newData: row, req });
    res.json(row);
  } catch (e) { gstFail(res, e); }
});

export default router;
