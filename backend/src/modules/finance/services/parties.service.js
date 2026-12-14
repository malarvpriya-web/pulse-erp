/**
 * parties.service.js — Finance → Customers & Suppliers (rebuilt 2 Dec 26).
 *
 * ONE place for what a party is and what it owes:
 *
 *   · validation   GSTIN / PAN / IFSC / e-mail / PIN / terms, and the GSTIN's
 *                  state and PAN must agree with the fields beside it;
 *   · duplicates   one GSTIN per company (hard), one normalised name per company
 *                  (crm_norm_name — the function CRM and Procurement already
 *                  match on), overridable only by an explicit confirmation;
 *   · balances     receivable = the Receivables rule (reports.service
 *                  getCustomerOutstanding: invoice balance, not paid/cancelled,
 *                  dated on or before today); payable = the Payables rule
 *                  (getSupplierOutstanding: APPROVED bills, net of issued debit
 *                  notes not yet taken off a bill). The page used to show the
 *                  invoice balance for every party, so every supplier — and the
 *                  Total AP card — read ₹0 while ₹1,68,700 of bills were open.
 *   · ledger       invoices, receipts, credit notes, bills, payments and debit
 *                  notes with a running balance (Dr = they owe us);
 *   · ageing       receivable and payable buckets on the same rules;
 *   · delete       only a party nothing refers to; otherwise deactivate.
 */
import pool from '../db.js';
import { getStateFromGSTIN } from '../../../utils/gst.js';

export const PARTY_TYPES = ['Customer', 'Supplier', 'Both'];
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE   = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_RE  = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE   = /^[1-9][0-9]{5}$/;

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

// The fields a caller may set. Everything else on the row (code, company,
// balances, timestamps) belongs to the server.
export const EDITABLE = [
  'party_type', 'name', 'contact_person', 'designation', 'email', 'phone', 'mobile', 'website',
  'address', 'city', 'state', 'pincode', 'country',
  'gstin', 'pan', 'msme_number', 'industry',
  'credit_limit', 'payment_terms', 'currency',
  'bank_name', 'bank_account', 'ifsc', 'notes', 'is_active',
];

const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const normState = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');

/**
 * Clean and check a party body. `partial` (an edit) only checks what was sent,
 * but cross-field rules run against the merged row so an edit cannot leave the
 * GSTIN and the state disagreeing.
 */
export function cleanParty(body, { partial = false, current = null } = {}) {
  const out = {};
  for (const k of EDITABLE) {
    if (!(k in (body || {}))) continue;
    let v = body[k];
    if (typeof v === 'string') v = v.trim();
    if (['gstin', 'pan', 'ifsc'].includes(k) && typeof v === 'string') v = v.toUpperCase();
    if (typeof v === 'string' && v === '' ) v = null;
    out[k] = v;
  }
  const errors = [];
  const merged = { ...(current || {}), ...out };

  if (!partial || 'name' in out) {
    if (blank(merged.name)) errors.push({ field: 'name', message: 'Party name is required' });
    else if (String(merged.name).length > 255) errors.push({ field: 'name', message: 'Party name is too long (255 characters at most)' });
  }
  if (!partial || 'party_type' in out) {
    const t = PARTY_TYPES.find(x => x.toLowerCase() === String(merged.party_type || '').toLowerCase());
    if (!t) errors.push({ field: 'party_type', message: 'Party type must be Customer, Supplier or Both' });
    else out.party_type = t;
  }
  if (out.gstin && !GSTIN_RE.test(out.gstin)) errors.push({ field: 'gstin', message: 'GSTIN is not valid (15 characters, e.g. 29AABCA1234C1Z5)' });
  if (out.pan && !PAN_RE.test(out.pan)) errors.push({ field: 'pan', message: 'PAN is not valid (e.g. AABCA1234C)' });
  if (out.ifsc && !IFSC_RE.test(out.ifsc)) errors.push({ field: 'ifsc', message: 'IFSC is not valid (e.g. HDFC0001234)' });
  if (out.email && !EMAIL_RE.test(out.email)) errors.push({ field: 'email', message: 'E-mail address is not valid' });
  const india = blank(merged.country) || String(merged.country).toLowerCase() === 'india';
  if (out.pincode && india && !PIN_RE.test(String(out.pincode))) errors.push({ field: 'pincode', message: 'PIN code must be 6 digits' });
  if ('payment_terms' in out && out.payment_terms !== null) {
    const n = Number(out.payment_terms);
    if (!Number.isInteger(n) || n < 0 || n > 365) errors.push({ field: 'payment_terms', message: 'Payment terms must be a whole number of days between 0 and 365' });
    else out.payment_terms = n;
  }
  if ('credit_limit' in out) {
    // NULL = no limit, 0 = cash only (2 Dec 26 — the one credit limit; see partyCredit.service).
    const n = out.credit_limit === null ? null : Number(out.credit_limit);
    if (n !== null && (!Number.isFinite(n) || n < 0)) errors.push({ field: 'credit_limit', message: 'Credit limit cannot be negative' });
    else out.credit_limit = n;
  }
  if ('is_active' in out) out.is_active = out.is_active !== false && out.is_active !== 'false';

  // Cross-field: the GSTIN carries the state code and the PAN.
  if (merged.gstin && GSTIN_RE.test(merged.gstin)) {
    if (merged.pan && PAN_RE.test(merged.pan) && merged.gstin.slice(2, 12) !== merged.pan) {
      errors.push({ field: 'pan', message: `PAN does not match the GSTIN (the GSTIN's PAN is ${merged.gstin.slice(2, 12)})` });
    }
    const gstState = getStateFromGSTIN(merged.gstin);
    if (gstState && merged.state && normState(gstState) !== normState(merged.state)) {
      errors.push({ field: 'state', message: `The GSTIN is registered in ${gstState}, but the state is ${merged.state}` });
    }
  }
  if (errors.length) throw fail(422, 'VALIDATION_ERROR', errors[0].message, { errors });
  return out;
}

/**
 * The party in this company that already has this GSTIN or (normalised) name.
 * GSTIN → hard refusal; name → refusal the caller may confirm past.
 */
export async function findDuplicate(db, { companyId, name, gstin, excludeId = null }) {
  if (gstin) {
    const { rows } = await db.query(
      `SELECT id, party_code, name, party_type, is_active FROM parties
        WHERE deleted_at IS NULL AND gstin = $1
          AND COALESCE(company_id, 0) = COALESCE($2::int, 0)
          AND ($3::uuid IS NULL OR id <> $3::uuid)
        LIMIT 1`, [gstin, companyId, excludeId]);
    if (rows[0]) return { on: 'gstin', party: rows[0] };
  }
  if (name) {
    const { rows } = await db.query(
      `SELECT id, party_code, name, party_type, is_active FROM parties
        WHERE deleted_at IS NULL AND crm_norm_name(name) = crm_norm_name($1)
          AND (company_id IS NOT DISTINCT FROM $2::int OR company_id IS NULL)
          AND ($3::uuid IS NULL OR id <> $3::uuid)
        ORDER BY is_active DESC NULLS LAST, created_at
        LIMIT 1`, [name, companyId, excludeId]);
    if (rows[0]) return { on: 'name', party: rows[0] };
  }
  return null;
}

/** Throws the 409 the screen understands, unless a name match was confirmed. */
export async function assertNotDuplicate(db, { companyId, name, gstin, excludeId = null, confirmName = false }) {
  const dup = await findDuplicate(db, { companyId, name, gstin, excludeId });
  if (!dup) return;
  if (dup.on === 'name' && confirmName) return;
  const p = dup.party;
  const msg = dup.on === 'gstin'
    ? `GSTIN ${gstin} already belongs to ${p.name} (${p.party_code}). One GSTIN is one party — open it instead${p.party_type !== 'Both' ? ', or make it "Both" if they are also a ' + (p.party_type === 'Customer' ? 'supplier' : 'customer') : ''}.`
    : `${p.name} (${p.party_code}, ${p.party_type}${p.is_active === false ? ', inactive' : ''}) already exists with this name.`;
  throw fail(409, dup.on === 'gstin' ? 'DUPLICATE_GSTIN' : 'DUPLICATE_NAME', msg, { existing: p });
}

/* ───────────────────────────── balances ───────────────────────────── */

// The two rules, spelled once. Keep them identical to reports.service
// getCustomerOutstanding / getSupplierOutstanding — the integration suite
// checks that the totals here equal those reports.
export const AR_OPEN = `inv.deleted_at IS NULL AND inv.status NOT IN ('Paid','Cancelled','paid','cancelled')
                 AND inv.invoice_date <= CURRENT_DATE AND inv.balance > 0`;
const AP_OPEN = `LOWER(b.status) NOT IN ('draft','pending','rejected','paid','cancelled','void')
                 AND b.deleted_at IS NULL AND b.bill_date <= CURRENT_DATE AND b.balance > 0`;
const AP_POSTED = `LOWER(b.status) NOT IN ('draft','pending','rejected','cancelled','void') AND b.deleted_at IS NULL`;

const BALANCE_COLUMNS = `
  COALESCE(ar.receivable, 0)::numeric           AS receivable,
  COALESCE(ar.receivable_overdue, 0)::numeric   AS receivable_overdue,
  COALESCE(ar.open_invoices, 0)::int            AS open_invoices,
  COALESCE(inv_all.total_invoiced, 0)::numeric  AS total_invoiced,
  COALESCE(rc.total_received, 0)::numeric       AS total_received,
  -- As getSupplierOutstanding: unapplied debit-note credit nets against open bills.
  CASE WHEN ap.bill_balance IS NULL THEN 0 ELSE ap.bill_balance - COALESCE(dn.credit, 0) END::numeric AS payable,
  COALESCE(dn.credit, 0)::numeric               AS unapplied_debit_notes,
  COALESCE(ap.payable_overdue, 0)::numeric      AS payable_overdue,
  COALESCE(ap.open_bills, 0)::int               AS open_bills,
  COALESCE(bl_all.total_billed, 0)::numeric     AS total_billed,
  COALESCE(py.total_paid_out, 0)::numeric       AS total_paid_out,
  GREATEST(inv_all.last_invoice, rc.last_receipt, bl_all.last_bill, py.last_payment) AS last_activity,
  COALESCE(so.open_orders, 0)::numeric AS open_orders,
  v.id AS vendor_id, a.id AS account_id`;

const BALANCE_JOINS = `
  LEFT JOIN LATERAL (
    SELECT SUM(inv.balance) AS receivable,
           SUM(inv.balance) FILTER (WHERE inv.due_date < CURRENT_DATE) AS receivable_overdue,
           COUNT(*) AS open_invoices
      FROM invoices inv WHERE inv.customer_id = p.id AND ${AR_OPEN}
  ) ar ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(inv.total_amount) AS total_invoiced, MAX(inv.invoice_date) AS last_invoice
      FROM invoices inv
     WHERE inv.customer_id = p.id AND inv.deleted_at IS NULL AND LOWER(inv.status) NOT IN ('cancelled','void')
  ) inv_all ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(r.amount) AS total_received, MAX(r.receipt_date) AS last_receipt
      FROM receipts r WHERE r.customer_id = p.id AND r.deleted_at IS NULL
  ) rc ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(b.balance) AS bill_balance,
           SUM(b.balance) FILTER (WHERE b.due_date < CURRENT_DATE) AS payable_overdue,
           COUNT(*) AS open_bills
      FROM bills b WHERE b.supplier_id = p.id AND ${AP_OPEN}
  ) ap ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(dn.total_amount - COALESCE(dn.bill_adjusted, 0)) AS credit
      FROM debit_notes dn
     WHERE dn.party_id = p.id AND dn.status = 'issued' AND dn.deleted_at IS NULL
       AND dn.debit_note_date <= CURRENT_DATE
    HAVING SUM(dn.total_amount - COALESCE(dn.bill_adjusted, 0)) > 0
  ) dn ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(COALESCE(b.net_payable, b.total_amount)) AS total_billed, MAX(b.bill_date) AS last_bill
      FROM bills b WHERE b.supplier_id = p.id AND ${AP_POSTED}
  ) bl_all ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(pm.amount) AS total_paid_out, MAX(pm.payment_date) AS last_payment
      FROM payments pm WHERE pm.party_id = p.id AND pm.deleted_at IS NULL
  ) py ON TRUE
  LEFT JOIN LATERAL (
    SELECT SUM(s.total_amount) AS open_orders FROM sales_orders s
     WHERE s.customer_id = p.id AND s.deleted_at IS NULL
       AND LOWER(COALESCE(s.order_status, '')) NOT IN ('draft','cancelled','invoiced','completed','closed')
  ) so ON TRUE
  LEFT JOIN LATERAL (SELECT id FROM vendors WHERE party_id = p.id AND deleted_at IS NULL ORDER BY id LIMIT 1) v ON TRUE
  LEFT JOIN LATERAL (SELECT id FROM accounts WHERE party_id = p.id AND deleted_at IS NULL ORDER BY id LIMIT 1) a ON TRUE`;

// Every table that points at a party. A party any of them uses is history and
// can only be deactivated; one nothing uses (a typo, a duplicate) may be deleted.
const REFERENCES = [
  ['invoices', 'customer_id'], ['receipts', 'customer_id'], ['quotations', 'customer_id'],
  ['sales_orders', 'customer_id'], ['bills', 'supplier_id'], ['payments', 'party_id'],
  ['debit_notes', 'party_id'], ['fixed_assets', 'supplier_id'], ['pdc_register', 'party_id'],
  ['vendors', 'party_id'], ['accounts', 'party_id'], ['nps_responses', 'customer_id'],
  // credit_limits / customer_credit_settings are retired (credit lives on the party).
];
const IN_USE = REFERENCES.map(([t, c]) => `EXISTS (SELECT 1 FROM ${t} x WHERE x.${c} = p.id)`).join(' OR ');

/** Cast a pg numeric row to numbers the screen can add up. */
function shape(r) {
  const n = (k) => (r[k] == null ? 0 : Number(r[k]));
  const out = { ...r };
  for (const k of ['receivable', 'receivable_overdue', 'total_invoiced', 'total_received', 'payable',
    'payable_overdue', 'total_billed', 'total_paid_out', 'opening_balance',
    'unapplied_debit_notes', 'open_orders']) out[k] = n(k);
  // NULL = no limit; 0 is a real cash-only limit, so it is not folded into 0.
  out.credit_limit = r.credit_limit == null ? null : Number(r.credit_limit);
  out.credit_hold = r.credit_hold === true;
  out.credit_exposure = out.receivable + out.open_orders;
  // Kept for the callers that read one figure (Quotations, Sales, Customer 360):
  // what this party owes us, or for a pure supplier what we owe them.
  out.outstanding_balance = r.party_type === 'Supplier' ? out.payable : out.receivable;
  // Same measure as Credit Control: receivable + open orders against the limit.
  out.credit_used_pct = out.credit_limit == null ? null
    : out.credit_limit === 0 ? (out.credit_exposure > 0 ? 100 : 0)
    : Math.round((out.credit_exposure / out.credit_limit) * 100);
  out.credit_status = out.credit_limit == null ? 'no_limit' : out.credit_exposure > out.credit_limit ? 'exceeded' : 'ok';
  return out;
}

export async function listParties({ companyId, partyType, isActive } = {}) {
  const params = [companyId];
  let where = `p.deleted_at IS NULL AND (p.company_id IS NOT DISTINCT FROM $1::int OR p.company_id IS NULL OR $1::int IS NULL)`;
  if (partyType) {
    params.push(partyType);
    where += ` AND (LOWER(p.party_type) = LOWER($${params.length}) OR p.party_type = 'Both')`;
  }
  if (isActive !== undefined && isActive !== '') {
    params.push(isActive === true || isActive === 'true');
    where += ` AND COALESCE(p.is_active, true) = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT p.*, ${BALANCE_COLUMNS}, (${IN_USE}) AS in_use
       FROM parties p ${BALANCE_JOINS}
      WHERE ${where}
      ORDER BY p.name`, params);
  return rows.map(shape);
}

/** One party in the caller's company (or a global one), with its balances. */
export async function getParty(id, companyId, db = pool) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { rows } = await db.query(
    `SELECT p.*, ${BALANCE_COLUMNS}, (${IN_USE}) AS in_use
       FROM parties p ${BALANCE_JOINS}
      WHERE p.id = $1 AND p.deleted_at IS NULL
        AND ($2::int IS NULL OR p.company_id = $2 OR p.company_id IS NULL)`, [id, companyId]);
  return rows[0] ? shape(rows[0]) : null;
}

/**
 * Which sides of the business a party is used on. A type change may widen
 * (Customer → Both) freely, but may not drop a side that has documents.
 */
export async function usage(db, partyId) {
  const { rows: [u] } = await db.query(
    `SELECT (EXISTS (SELECT 1 FROM invoices WHERE customer_id = $1)
          OR EXISTS (SELECT 1 FROM receipts WHERE customer_id = $1)
          OR EXISTS (SELECT 1 FROM quotations WHERE customer_id = $1)
          OR EXISTS (SELECT 1 FROM sales_orders WHERE customer_id = $1)) AS as_customer,
            (EXISTS (SELECT 1 FROM bills WHERE supplier_id = $1)
          OR EXISTS (SELECT 1 FROM payments WHERE party_id = $1)
          OR EXISTS (SELECT 1 FROM debit_notes WHERE party_id = $1)
          OR EXISTS (SELECT 1 FROM vendors WHERE party_id = $1)) AS as_supplier`, [partyId]);
  return u;
}

export async function assertTypeChangeAllowed(db, party, nextType) {
  if (!nextType || nextType === party.party_type) return;
  const u = await usage(db, party.id);
  if (nextType === 'Supplier' && u.as_customer) {
    throw fail(409, 'TYPE_IN_USE', `${party.name} has customer documents (invoices, receipts, quotations or orders), so it cannot become supplier-only. Choose "Both".`);
  }
  if (nextType === 'Customer' && u.as_supplier) {
    throw fail(409, 'TYPE_IN_USE', `${party.name} has supplier documents (bills, payments, debit notes) or a vendor record, so it cannot become customer-only. Choose "Both".`);
  }
}

export async function assertDeletable(db, partyId) {
  const checks = await Promise.all(REFERENCES.map(([t, c]) =>
    db.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE ${c} = $1`, [partyId]).then(r => [t, r.rows[0].n])));
  const used = checks.filter(([, n]) => n > 0);
  if (used.length) {
    const what = used.map(([t, n]) => `${n} ${t.replace(/_/g, ' ')}`).join(', ');
    throw fail(409, 'PARTY_IN_USE', `This party is used by ${what}. Deactivate it instead — its history must stay.`);
  }
}

/* ───────────────────────────── ledger & ageing ───────────────────────────── */

/**
 * The party's account: every document on either side with a running balance.
 * Dr = the party owes us (invoice, payment/advance to them, debit note);
 * Cr = we owe the party or they paid us (receipt, credit note, bill).
 * `open_items` is the same position from the invoice / bill balances, so a
 * difference (e.g. an invoice marked paid with no receipt on file, or an
 * advance not yet applied) shows instead of hiding.
 */
export async function partyLedger(party, companyId, { from, to } = {}) {
  const today = new Date().toLocaleDateString('en-CA');
  const toDate = to || today;
  const fromDate = from || null;
  const { rows } = await pool.query(
    `WITH lines AS (
       SELECT inv.invoice_date AS date, 'Invoice' AS doc_type, inv.invoice_number AS reference, inv.id::text AS doc_id,
              inv.total_amount::numeric AS debit, 0::numeric AS credit, inv.status, inv.due_date
         FROM invoices inv
        WHERE inv.customer_id = $1 AND inv.deleted_at IS NULL AND LOWER(inv.status) NOT IN ('cancelled','void')
          AND ($2::int IS NULL OR inv.company_id = $2)
       UNION ALL
       SELECT r.receipt_date, 'Receipt', r.receipt_number, r.id::text, 0, r.amount, COALESCE(r.payment_method, 'received'), NULL
         FROM receipts r WHERE r.customer_id = $1 AND r.deleted_at IS NULL AND ($2::int IS NULL OR r.company_id = $2)
       UNION ALL
       SELECT cn.credit_note_date, 'Credit Note', cn.credit_note_number, cn.id::text, 0, cn.total_amount, cn.status, NULL
         FROM credit_notes cn JOIN invoices ci ON ci.id = cn.original_invoice_id
        WHERE ci.customer_id = $1 AND cn.deleted_at IS NULL AND LOWER(cn.status) NOT IN ('draft','cancelled')
          AND ($2::int IS NULL OR cn.company_id = $2)
       UNION ALL
       SELECT b.bill_date, 'Bill', b.bill_number, b.id::text, 0, COALESCE(b.net_payable, b.total_amount), b.status, b.due_date
         FROM bills b WHERE b.supplier_id = $1 AND ${AP_POSTED} AND ($2::int IS NULL OR b.company_id = $2)
       UNION ALL
       SELECT pm.payment_date, CASE WHEN LOWER(pm.payment_type) = 'advance' THEN 'Advance Paid' ELSE 'Payment' END,
              pm.payment_number, pm.id::text, pm.amount, 0, COALESCE(pm.payment_method, 'paid'), NULL
         FROM payments pm WHERE pm.party_id = $1 AND pm.deleted_at IS NULL AND ($2::int IS NULL OR pm.company_id = $2)
       UNION ALL
       SELECT dn.debit_note_date, 'Debit Note', dn.debit_note_number, dn.id::text, dn.total_amount, 0, dn.status, NULL
         FROM debit_notes dn WHERE dn.party_id = $1 AND dn.status = 'issued' AND dn.deleted_at IS NULL
          AND ($2::int IS NULL OR dn.company_id = $2)
     )
     SELECT date::text AS date, doc_type, reference, doc_id, debit::float AS debit, credit::float AS credit, status, due_date::text AS due_date
       FROM lines WHERE date <= $3::date
      ORDER BY date, doc_type, reference`, [party.id, companyId, toDate]);

  let opening = 0;
  let running = 0;
  const lines = [];
  for (const l of rows) {
    if (fromDate && l.date < fromDate) { opening += l.debit - l.credit; continue; }
    if (!lines.length) running = opening;
    running += l.debit - l.credit;
    lines.push({ ...l, balance: Math.round(running * 100) / 100 });
  }
  const closing = lines.length ? running : opening;
  const totals = lines.reduce((s, l) => ({ debit: s.debit + l.debit, credit: s.credit + l.credit }), { debit: 0, credit: 0 });
  const openItems = Number(party.receivable || 0) - Number(party.payable || 0);
  return {
    party: { id: party.id, name: party.name, party_code: party.party_code, party_type: party.party_type, gstin: party.gstin },
    period: { from: fromDate, to: toDate },
    opening: Math.round(opening * 100) / 100,
    lines,
    totals,
    closing: Math.round(closing * 100) / 100,
    open_items: Math.round(openItems * 100) / 100,
    difference: toDate === today ? Math.round((closing - openItems) * 100) / 100 : null,
  };
}

const BUCKET_SQL = (dateExpr) => `
  CASE WHEN ${dateExpr} IS NULL OR ${dateExpr} >= CURRENT_DATE THEN 'current'
       WHEN CURRENT_DATE - ${dateExpr} <= 30 THEN '1_30'
       WHEN CURRENT_DATE - ${dateExpr} <= 60 THEN '31_60'
       WHEN CURRENT_DATE - ${dateExpr} <= 90 THEN '61_90'
       ELSE 'over_90' END`;

export async function partyAgeing(partyId, companyId) {
  const empty = () => ({ current: 0, '1_30': 0, '31_60': 0, '61_90': 0, over_90: 0, total: 0 });
  const receivable = empty();
  const payable = empty();
  const [{ rows: ar }, { rows: ap }] = await Promise.all([
    pool.query(
      `SELECT ${BUCKET_SQL('inv.due_date')} AS bucket, SUM(inv.balance)::float AS amount
         FROM invoices inv WHERE inv.customer_id = $1 AND ${AR_OPEN} AND ($2::int IS NULL OR inv.company_id = $2)
        GROUP BY 1`, [partyId, companyId]),
    pool.query(
      `SELECT ${BUCKET_SQL('b.due_date')} AS bucket, SUM(b.balance)::float AS amount
         FROM bills b WHERE b.supplier_id = $1 AND ${AP_OPEN} AND ($2::int IS NULL OR b.company_id = $2)
        GROUP BY 1`, [partyId, companyId]),
  ]);
  for (const r of ar) { receivable[r.bucket] = r.amount; receivable.total += r.amount; }
  for (const r of ap) { payable[r.bucket] = r.amount; payable.total += r.amount; }
  return { receivable, payable };
}

export default {
  PARTY_TYPES, EDITABLE, cleanParty, findDuplicate, assertNotDuplicate, listParties, getParty,
  usage, assertTypeChangeAllowed, assertDeletable, partyLedger, partyAgeing,
};
