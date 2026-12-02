/**
 * dailyPaymentRequest.service.js — Daily Payment Request (2 Dec 26).
 *
 * Owner's rule: Finance lists, every day, everything it wants to pay — with
 * the payee, the amount and a reason — and the super admin (the only
 * management) approves it line by line. ONLY an approved line can be paid.
 *
 * This file is the ONE place that knows:
 *   • what can be put on a request (TYPES + dueItems(): the records that are
 *     ready to be paid, by type),
 *   • the request / line life (draft → pending → approved | rejected → paid |
 *     cancelled),
 *   • the gate every pay endpoint calls — consumeApproval() — which refuses a
 *     payment with no approved line (409 PAYMENT_NOT_APPROVED) or above the
 *     approved amount (409 PAYMENT_OVER_APPROVED), and marks the line paid.
 *
 * Pay endpoints wired to the gate (source_type → endpoint):
 *   supplier_bill     POST /finance/payments (Supplier Bills "Record payment"),
 *                     POST /finance/payment-batches/:id/process, issued PDCs
 *   expense_claim     PUT  /reimbursement/claims/:id/pay
 *   travel_advance    PUT  /travel/advances/:id/disburse
 *   employee_loan     POST /payroll/loan-advances/:id/payout
 *   salary            POST /payroll/:employeeId/mark-paid   (source_id 'YYYY-MM')
 *   fnf               POST /exit/fnf/:id/pay
 *   intern_stipend    POST /intern-stipends/:id/pay
 *   tds / tcs         POST /tds|/tcs/transactions/:id/mark-deposited
 *   payroll_statutory POST /payroll/remittances           (source_id 'pf:YYYY-MM')
 *   gst               POST /gst/payments                    (source_id = period MMYYYY)
 *   other             a manual payment voucher (journal) that credits a bank or
 *                     cash ledger names the line (journal_entries.payment_request_line_id);
 *                     an issued cheque with no bill names it too.
 *
 * The gate is ON unless the super admin turns it off
 * (company_settings module 'daily_payment_approval', { required: false }).
 */
import pool from '../../../config/db.js';
import { getPaymentGlMapping } from './paymentGlMapping.service.js';

export const TYPES = {
  supplier_bill:     { label: 'Supplier bill' },
  expense_claim:     { label: 'Expense claim' },
  travel_advance:    { label: 'Travel advance' },
  employee_loan:     { label: 'Employee loan / salary advance' },
  salary:            { label: 'Salary' },
  fnf:               { label: 'Full & final settlement' },
  intern_stipend:    { label: 'Intern stipend' },
  tds:               { label: 'TDS deposit' },
  tcs:               { label: 'TCS deposit' },
  payroll_statutory: { label: 'PF / ESI / PT / LWF' },
  gst:               { label: 'GST payment' },
  other:             { label: 'Other payment', manual: true },
};
export const MANUAL_TYPES = Object.keys(TYPES).filter(t => TYPES[t].manual);
const LIVE = ['draft', 'pending', 'approved'];
const SETTINGS_MODULE = 'daily_payment_approval';
const STATUTORY_PAYEE = { pf: 'EPFO (Provident Fund)', esi: 'ESIC', pt: 'Professional Tax (State)', lwf: 'Labour Welfare Fund' };
const BANK_CODES = ['1001', '1110', '1120'];

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const inr = (n) => `₹${r2(n).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const httpErr = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, ...(code ? { code } : {}), ...extra });
const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const todayLocal = () => localDate();
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// ── Setting ─────────────────────────────────────────────────────────────────

export async function getSettings(companyId, db = pool) {
  if (companyId == null) return { required: true };
  const { rows: [r] } = await db.query(
    `SELECT settings FROM company_settings WHERE company_id = $1 AND module = $2 LIMIT 1`, [companyId ?? 0, SETTINGS_MODULE]);
  return { required: r?.settings?.required !== false };
}

export async function saveSettings(companyId, { required }) {
  const settings = { required: required !== false };
  const { rowCount } = await pool.query(
    `UPDATE company_settings SET settings = $3::jsonb, updated_at = NOW() WHERE company_id = $1 AND module = $2`,
    [companyId, SETTINGS_MODULE, JSON.stringify(settings)]);
  if (!rowCount) {
    await pool.query(`INSERT INTO company_settings (company_id, module, settings, updated_at) VALUES ($1, $2, $3::jsonb, NOW())`,
      [companyId, SETTINGS_MODULE, JSON.stringify(settings)]);
  }
  return settings;
}

// ── What can be paid (due lists) ─────────────────────────────────────────────

const notListed = (type, idExpr) => `NOT EXISTS (
  SELECT 1 FROM daily_payment_request_lines l
   WHERE l.company_id = $1 AND l.source_type = '${type}' AND l.source_id = (${idExpr})::text
     AND l.status = ANY(ARRAY['draft','pending','approved']))`;
const empName = (a) => `NULLIF(TRIM(CONCAT(${a}.first_name, ' ', COALESCE(${a}.last_name, ''))), '')`;

const DUE_SQL = {
  supplier_bill: `
    SELECT b.id::text AS source_id, COALESCE(NULLIF(b.party_name, ''), 'Supplier') AS payee_name,
           b.bill_number AS reference, b.due_date, b.balance AS amount,
           CONCAT('Bill total ', b.total_amount, ', paid ', COALESCE(b.paid_amount, 0)) AS detail
      FROM bills b
     WHERE b.company_id = $1 AND b.deleted_at IS NULL AND b.balance > 0
       AND LOWER(COALESCE(b.status, '')) <> ALL(ARRAY['draft','pending','rejected','paid','cancelled','void'])
       AND ${notListed('supplier_bill', 'b.id')}
     ORDER BY b.due_date NULLS LAST, b.id`,
  expense_claim: `
    SELECT * FROM (
      SELECT c.id::text AS source_id, COALESCE(NULLIF(c.employee_name, ''), ${empName('e')}, 'Employee') AS payee_name,
             c.claim_number AS reference, NULL::date AS due_date,
             GREATEST(c.total_amount - COALESCE((
               SELECT SUM(a.amount - COALESCE(a.settled_amount, 0)) FROM travel_advances a
                WHERE c.travel_request_id IS NOT NULL AND a.travel_request_id = c.travel_request_id
                  AND a.status IN ('Disbursed', 'Partially Settled')), 0), 0) AS amount,
             COALESCE(c.description, c.expense_category, c.category) AS detail
        FROM expense_claims c LEFT JOIN employees e ON e.id = c.employee_id
       WHERE c.company_id = $1 AND c.deleted_at IS NULL AND c.status = 'Mgmt Approved'
         AND COALESCE(c.borne_by, 'company') <> 'personal'
         AND ${notListed('expense_claim', 'c.id')}) x
     WHERE x.amount > 0 ORDER BY x.source_id`,
  travel_advance: `
    SELECT a.id::text AS source_id, COALESCE(${empName('e')}, 'Employee') AS payee_name,
           CONCAT('Advance #', a.id) AS reference, a.required_by AS due_date, a.amount, a.purpose AS detail
      FROM travel_advances a LEFT JOIN employees e ON e.id = a.employee_id
     WHERE a.company_id = $1 AND a.status = 'Approved' AND a.amount > 0
       AND ${notListed('travel_advance', 'a.id')}
     ORDER BY a.required_by NULLS LAST, a.id`,
  employee_loan: `
    SELECT l.id::text AS source_id, COALESCE(${empName('e')}, 'Employee') AS payee_name,
           CONCAT(INITCAP(COALESCE(l.loan_type, 'loan')), ' #', l.id) AS reference, l.start_date AS due_date,
           l.principal_amount AS amount, l.reason AS detail
      FROM payroll_loans l JOIN employees e ON e.id = l.employee_id
     WHERE e.company_id = $1 AND COALESCE(l.is_test, false) = false AND l.disbursement_journal_id IS NULL
       AND l.status = 'active' AND l.principal_amount > 0
       AND ${notListed('employee_loan', 'l.id')}
     ORDER BY l.start_date, l.id`,
  salary: `
    SELECT * FROM (
      SELECT CONCAT(pr.year, '-', LPAD(pr.month::text, 2, '0')) AS source_id,
             CONCAT('Employees (', COUNT(*), ')') AS payee_name,
             CONCAT('Salary ', TO_CHAR(make_date(pr.year, pr.month, 1), 'Mon YYYY')) AS reference,
             NULL::date AS due_date, SUM(pr.net_pay) AS amount,
             CONCAT(COUNT(*), ' approved payslip(s) not yet paid') AS detail
        FROM payroll_runs pr JOIN employees e ON e.id = pr.employee_id
       WHERE e.company_id = $1 AND pr.status = 'approved' AND pr.is_test = false
       GROUP BY pr.year, pr.month) x
     WHERE x.amount > 0 AND ${notListed('salary', 'x.source_id')}
     ORDER BY x.source_id`,
  fnf: `
    SELECT er.id::text AS source_id, COALESCE(${empName('e')}, 'Employee') AS payee_name,
           CONCAT('F&F settlement v', s.version) AS reference, er.last_working_date AS due_date,
           s.net_payable AS amount, CONCAT('Exit request #', er.id) AS detail
      FROM exit_requests er
      JOIN employees e ON e.id = er.employee_id
      JOIN LATERAL (SELECT * FROM fnf_settlements x WHERE x.exit_request_id = er.id ORDER BY x.version DESC LIMIT 1) s ON true
     WHERE e.company_id = $1 AND s.net_payable > 0
       AND EXISTS (SELECT 1 FROM fnf_settlement_events ev WHERE ev.settlement_id = s.id AND ev.action = 'approve')
       AND NOT EXISTS (SELECT 1 FROM fnf_settlement_events ev WHERE ev.settlement_id = s.id AND ev.action = 'pay')
       AND ${notListed('fnf', 'er.id')}
     ORDER BY er.last_working_date NULLS LAST`,
  intern_stipend: `
    SELECT p.id::text AS source_id, TRIM(CONCAT(i.first_name, ' ', COALESCE(i.last_name, ''))) AS payee_name,
           CONCAT(COALESCE(i.intern_code, 'Intern'), ' · ', TO_CHAR(p.period_month, 'Mon YYYY')) AS reference,
           NULL::date AS due_date, p.amount, p.basis AS detail
      FROM intern_stipend_payments p JOIN interns i ON i.id = p.intern_id
     WHERE p.company_id = $1 AND p.status = 'due' AND p.amount > 0
       AND ${notListed('intern_stipend', 'p.id')}
     ORDER BY p.period_month, p.id`,
  tds: `
    SELECT t.id::text AS source_id, 'Income Tax Department (TDS)' AS payee_name,
           CONCAT('TDS ', COALESCE(t.section, ''), ' · ', COALESCE(t.quarter, ''), ' ', COALESCE(t.financial_year, '')) AS reference,
           (date_trunc('month', t.payment_date) + interval '1 month' + interval '6 days')::date AS due_date,
           COALESCE(NULLIF(t.total_tds, 0), t.tds_amount) AS amount,
           CONCAT('Deducted on payment of ', t.payment_amount, ' dated ', TO_CHAR(t.payment_date, 'DD Mon YY')) AS detail
      FROM tds_transactions t
     WHERE t.company_id = $1 AND COALESCE(t.deposited, false) = false
       AND COALESCE(NULLIF(t.total_tds, 0), t.tds_amount, 0) > 0
       AND ${notListed('tds', 't.id')}
     ORDER BY t.payment_date, t.id`,
  tcs: `
    SELECT t.id::text AS source_id, 'Income Tax Department (TCS)' AS payee_name,
           CONCAT('TCS ', COALESCE(t.section, ''), ' · ', COALESCE(t.quarter, ''), ' ', COALESCE(t.financial_year, '')) AS reference,
           (date_trunc('month', t.receipt_date) + interval '1 month' + interval '6 days')::date AS due_date,
           COALESCE(NULLIF(t.total_tcs, 0), t.tcs_amount) AS amount,
           CONCAT('Collected on receipt of ', t.receipt_amount, ' dated ', TO_CHAR(t.receipt_date, 'DD Mon YY')) AS detail
      FROM tcs_transactions t
     WHERE t.company_id = $1 AND COALESCE(t.deposited, false) = false
       AND COALESCE(NULLIF(t.total_tcs, 0), t.tcs_amount, 0) > 0
       AND ${notListed('tcs', 't.id')}
     ORDER BY t.receipt_date, t.id`,
};

/** Drop records already on a live line (for due lists built outside SQL). */
async function withoutListed(db, companyId, type, rows) {
  if (!rows.length) return rows;
  const { rows: listed } = await db.query(
    `SELECT source_id FROM daily_payment_request_lines
      WHERE company_id = $1 AND source_type = $2 AND source_id = ANY($3) AND status = ANY($4)`,
    [companyId, type, rows.map(o => String(o.source_id)), LIVE]);
  const taken = new Set(listed.map(r => r.source_id));
  return rows.filter(o => !taken.has(String(o.source_id)));
}

/** PF / ESI / PT / LWF due for the last three payroll months, not yet paid or listed. */
async function statutoryDueItems(companyId, db) {
  // Loaded here, not at the top: payroll imports this file for its gate.
  const { statutoryDues } = await import('../../payroll/payrollCompliance.service.js');
  const now = new Date();
  const out = [];
  for (let back = 0; back < 3; back++) {
    const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const m = d.getMonth() + 1, y = d.getFullYear();
    let dues;
    try { dues = await statutoryDues({ company_id: companyId, month: m, year: y }); }
    catch { continue; }
    for (const it of dues.items) {
      if (it.kind === 'tds' || !(it.amount > 0) || it.remittance) continue;
      out.push({
        source_id: `${it.kind}:${y}-${String(m).padStart(2, '0')}`,
        payee_name: STATUTORY_PAYEE[it.kind] || it.kind.toUpperCase(),
        reference: `${it.kind.toUpperCase()} ${dues.period}`,
        due_date: it.due_date, amount: r2(it.amount), detail: it.due_basis,
      });
    }
  }
  if (!out.length) return out;
  const { rows: listed } = await db.query(
    `SELECT source_id FROM daily_payment_request_lines
      WHERE company_id = $1 AND source_type = 'payroll_statutory' AND source_id = ANY($2) AND status = ANY($3)`,
    [companyId, out.map(o => o.source_id), LIVE]);
  const taken = new Set(listed.map(r => r.source_id));
  return out.filter(o => !taken.has(o.source_id));
}

/** Records of one type that are ready to be paid and not already on a live line. */
export async function dueItems(companyId, type, db = pool) {
  if (!TYPES[type]) throw httpErr(422, 'Unknown payment type', 'TYPE_INVALID');
  if (TYPES[type].manual) return [];
  let rows;
  if (type === 'payroll_statutory') rows = await statutoryDueItems(companyId, db);
  else if (type === 'gst') {
    // Loaded here: gstPayment.service imports this file for its gate.
    const { gstDueForRequest } = await import('./gstPayment.service.js');
    rows = await withoutListed(db, companyId, 'gst', await gstDueForRequest(companyId));
  } else {
    try { ({ rows } = await db.query(DUE_SQL[type], [companyId])); }
    catch (e) { if (e.code === '42P01' || e.code === '42703') return []; throw e; }
  }
  return rows.map(r => ({ ...r, source_type: type, amount: r2(r.amount),
    due_date: r.due_date instanceof Date ? localDate(r.due_date) : r.due_date ?? null }));
}

/** Count and total of everything due, by type — the "what is waiting" strip. */
export async function dueSummary(companyId) {
  const out = [];
  for (const type of Object.keys(TYPES)) {
    if (TYPES[type].manual) continue;
    const items = await dueItems(companyId, type);
    out.push({ type, label: TYPES[type].label, count: items.length, total: r2(items.reduce((s, i) => s + i.amount, 0)) });
  }
  return out;
}

// ── Requests ────────────────────────────────────────────────────────────────

const LINE_SELECT = `
  SELECT l.*, cu.name AS created_by_name, du.name AS decided_by_name, pu.name AS paid_by_name,
         GREATEST(COALESCE(l.approved_amount, 0) - l.paid_amount, 0) AS remaining
    FROM daily_payment_request_lines l
    LEFT JOIN users cu ON cu.id = l.created_by
    LEFT JOIN users du ON du.id = l.decided_by
    LEFT JOIN users pu ON pu.id = l.paid_by`;

const shapeLine = (l) => ({
  ...l,
  type_label: TYPES[l.source_type]?.label || l.source_type,
  amount: r2(l.amount), approved_amount: l.approved_amount == null ? null : r2(l.approved_amount),
  paid_amount: r2(l.paid_amount), remaining: r2(l.remaining),
  due_date: l.due_date instanceof Date ? localDate(l.due_date) : l.due_date,
});

function totalsOf(lines) {
  const sum = (f) => r2(lines.filter(f).reduce((s, l) => s + Number(l.amount), 0));
  return {
    lines: lines.length,
    requested: sum(l => l.status !== 'cancelled'),
    draft: sum(l => l.status === 'draft'),
    pending: sum(l => l.status === 'pending'),
    approved: r2(lines.filter(l => ['approved', 'paid'].includes(l.status)).reduce((s, l) => s + Number(l.approved_amount ?? l.amount), 0)),
    rejected: sum(l => l.status === 'rejected'),
    paid: r2(lines.reduce((s, l) => s + Number(l.paid_amount || 0), 0)),
    pending_count: lines.filter(l => l.status === 'pending').length,
    draft_count: lines.filter(l => l.status === 'draft').length,
  };
}

export async function listRequests(companyId, { from, to, status } = {}) {
  const params = [companyId];
  let where = 'r.company_id = $1';
  if (isDate(from)) { params.push(from); where += ` AND r.request_date >= $${params.length}`; }
  if (isDate(to))   { params.push(to);   where += ` AND r.request_date <= $${params.length}`; }
  if (['draft', 'submitted', 'decided'].includes(status)) { params.push(status); where += ` AND r.status = $${params.length}`; }
  const { rows } = await pool.query(`
    SELECT r.*, cu.name AS created_by_name, du.name AS decided_by_name,
           COUNT(l.id)::int AS line_count,
           COALESCE(SUM(l.amount) FILTER (WHERE l.status <> 'cancelled'), 0) AS requested,
           COALESCE(SUM(l.amount) FILTER (WHERE l.status = 'pending'), 0) AS pending,
           COUNT(l.id) FILTER (WHERE l.status = 'pending')::int AS pending_count,
           COUNT(l.id) FILTER (WHERE l.status = 'draft')::int AS draft_count,
           COALESCE(SUM(COALESCE(l.approved_amount, l.amount)) FILTER (WHERE l.status IN ('approved', 'paid')), 0) AS approved,
           COALESCE(SUM(l.amount) FILTER (WHERE l.status = 'rejected'), 0) AS rejected,
           COALESCE(SUM(l.paid_amount), 0) AS paid
      FROM daily_payment_requests r
      LEFT JOIN daily_payment_request_lines l ON l.request_id = r.id
      LEFT JOIN users cu ON cu.id = r.created_by
      LEFT JOIN users du ON du.id = r.decided_by
     WHERE ${where}
     GROUP BY r.id, cu.name, du.name
     ORDER BY r.request_date DESC
     LIMIT 400`, params);
  return rows.map(r => ({ ...r, request_date: r.request_date instanceof Date ? localDate(r.request_date) : r.request_date,
    requested: r2(r.requested), pending: r2(r.pending), approved: r2(r.approved), rejected: r2(r.rejected), paid: r2(r.paid) }));
}

export async function getRequest(companyId, id, db = pool) {
  if (!/^\d+$/.test(String(id))) return null;
  const { rows: [r] } = await db.query(`
    SELECT r.*, cu.name AS created_by_name, su.name AS submitted_by_name, du.name AS decided_by_name
      FROM daily_payment_requests r
      LEFT JOIN users cu ON cu.id = r.created_by
      LEFT JOIN users su ON su.id = r.submitted_by
      LEFT JOIN users du ON du.id = r.decided_by
     WHERE r.id = $1 AND r.company_id = $2`, [id, companyId]);
  if (!r) return null;
  const { rows: lines } = await db.query(`${LINE_SELECT} WHERE l.request_id = $1 ORDER BY l.id`, [r.id]);
  const shaped = lines.map(shapeLine);
  return { ...r, request_date: r.request_date instanceof Date ? localDate(r.request_date) : r.request_date,
    lines: shaped, totals: totalsOf(shaped) };
}

export async function requestForDate(companyId, date) {
  const { rows: [r] } = await pool.query(
    `SELECT id FROM daily_payment_requests WHERE company_id = $1 AND request_date = $2`, [companyId, date]);
  return r ? getRequest(companyId, r.id) : null;
}

export async function createRequest(companyId, { request_date, notes } = {}, userId) {
  const date = request_date || todayLocal();
  if (!isDate(date)) throw httpErr(422, 'Payment date must be YYYY-MM-DD', 'DATE_INVALID');
  if (date < todayLocal()) throw httpErr(422, 'A payment request is for today or a later day, not a past day.', 'DATE_PAST');
  const { rows: [dup] } = await pool.query(
    `SELECT id FROM daily_payment_requests WHERE company_id = $1 AND request_date = $2`, [companyId, date]);
  if (dup) throw httpErr(409, 'There is already a payment request for this day — add the payments to it.', 'REQUEST_EXISTS', { id: dup.id });
  try {
    const { rows: [r] } = await pool.query(`
      INSERT INTO daily_payment_requests (company_id, request_number, request_date, notes, created_by)
      VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [companyId, `DPR-${date.replace(/-/g, '')}`, date, String(notes || '').trim() || null, userId]);
    return getRequest(companyId, r.id);
  } catch (e) {
    if (e.code === '23505') throw httpErr(409, 'There is already a payment request for this day.', 'REQUEST_EXISTS');
    throw e;
  }
}

export async function updateRequestNotes(companyId, id, notes) {
  const { rowCount } = await pool.query(
    `UPDATE daily_payment_requests SET notes = $3, updated_at = NOW() WHERE id = $1 AND company_id = $2`,
    [id, companyId, String(notes || '').trim() || null]);
  if (!rowCount) throw httpErr(404, 'Payment request not found');
  return getRequest(companyId, id);
}

async function lockRequest(client, companyId, id) {
  if (!/^\d+$/.test(String(id))) throw httpErr(404, 'Payment request not found');
  const { rows: [r] } = await client.query(
    `SELECT * FROM daily_payment_requests WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId]);
  if (!r) throw httpErr(404, 'Payment request not found');
  return r;
}

/** The request's status follows its lines: pending lines → submitted; none, after a submit → decided. */
async function refreshStatus(client, requestId) {
  await client.query(`
    UPDATE daily_payment_requests r
       SET status = CASE
             WHEN EXISTS (SELECT 1 FROM daily_payment_request_lines l WHERE l.request_id = r.id AND l.status = 'pending') THEN 'submitted'
             WHEN r.submitted_at IS NULL THEN 'draft'
             ELSE 'decided' END,
           updated_at = NOW()
     WHERE r.id = $1`, [requestId]);
}

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505' && String(e.constraint || '').includes('dprl_one_live_line')) {
      throw httpErr(409, 'This item is already on a payment request that is still open.', 'ALREADY_LISTED');
    }
    throw e;
  } finally { client.release(); }
}

/** Validate one line against what is really due. Returns the values to store. */
async function resolveLine(client, companyId, body) {
  const type = String(body.source_type || '');
  if (!TYPES[type]) throw httpErr(422, 'Choose what kind of payment this is.', 'TYPE_INVALID');
  const reason = String(body.reason || '').trim();
  if (reason.length < 3) throw httpErr(422, 'Give the reason for this payment.', 'REASON_REQUIRED');
  const amount = r2(body.amount);
  if (!(amount > 0)) throw httpErr(422, 'Enter the amount to pay.', 'AMOUNT_REQUIRED');
  const due_date = isDate(body.due_date) ? body.due_date : null;
  if (TYPES[type].manual) {
    const payee = String(body.payee_name || '').trim();
    if (!payee) throw httpErr(422, 'Enter who is being paid.', 'PAYEE_REQUIRED');
    return { source_type: type, source_id: null, payee_name: payee.slice(0, 200),
      reference: String(body.reference || '').trim().slice(0, 200) || null, due_date, amount, reason };
  }
  const sid = String(body.source_id || '').trim();
  if (!sid) throw httpErr(422, 'Choose the record being paid.', 'SOURCE_REQUIRED');
  const item = (await dueItems(companyId, type, client)).find(i => String(i.source_id) === sid);
  if (!item) throw httpErr(422, `That ${TYPES[type].label.toLowerCase()} is not ready to be paid, is not this company's, or is already on an open payment request.`, 'NOT_DUE');
  if (amount > item.amount + 0.005) throw httpErr(422, `Only ${inr(item.amount)} is due on ${item.reference || 'this item'}.`, 'OVER_DUE');
  if (type !== 'supplier_bill' && Math.abs(amount - item.amount) > 0.005) {
    throw httpErr(422, `${TYPES[type].label} is paid in full: ${inr(item.amount)}. Only supplier bills can be paid in part.`, 'PART_NOT_ALLOWED');
  }
  return { source_type: type, source_id: sid, payee_name: String(item.payee_name || '').slice(0, 200) || 'Payee',
    reference: item.reference || null, due_date: due_date || item.due_date || null, amount, reason };
}

export async function addLines(companyId, requestId, lines, userId) {
  if (!Array.isArray(lines) || !lines.length) throw httpErr(422, 'Add at least one payment.', 'LINES_REQUIRED');
  return withTx(async (client) => {
    const req = await lockRequest(client, companyId, requestId);
    const errors = [];
    const resolved = [];
    for (let i = 0; i < lines.length; i++) {
      try { resolved.push(await resolveLine(client, companyId, lines[i])); }
      catch (e) { if (e.status && e.status < 500) errors.push({ index: i, error: e.message, code: e.code }); else throw e; }
    }
    if (errors.length) throw httpErr(422, errors.length === 1 ? errors[0].error : `${errors.length} payments could not be added`, 'LINES_INVALID', { problems: errors });
    const seen = new Set();
    for (const l of resolved) {
      if (!l.source_id) continue;
      const k = `${l.source_type}:${l.source_id}`;
      if (seen.has(k)) throw httpErr(422, `${l.reference || 'An item'} is listed twice.`, 'DUPLICATE_LINE');
      seen.add(k);
    }
    for (const l of resolved) {
      await client.query(`
        INSERT INTO daily_payment_request_lines
          (request_id, company_id, source_type, source_id, payee_name, reference, due_date, amount, reason, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [req.id, companyId, l.source_type, l.source_id, l.payee_name, l.reference, l.due_date, l.amount, l.reason, userId]);
    }
    await refreshStatus(client, req.id);
    return getRequest(companyId, req.id, client);
  });
}

async function lockLine(client, companyId, requestId, lineId) {
  if (!/^\d+$/.test(String(lineId))) throw httpErr(404, 'Payment line not found');
  const { rows: [l] } = await client.query(
    `SELECT * FROM daily_payment_request_lines WHERE id = $1 AND request_id = $2 AND company_id = $3 FOR UPDATE`,
    [lineId, requestId, companyId]);
  if (!l) throw httpErr(404, 'Payment line not found');
  return l;
}

/** Edit a line not yet sent (draft): amount, reason, due date, payee/reference for manual lines. */
export async function updateLine(companyId, requestId, lineId, body) {
  return withTx(async (client) => {
    await lockRequest(client, companyId, requestId);
    const l = await lockLine(client, companyId, requestId, lineId);
    if (l.status !== 'draft') throw httpErr(409, 'Only a payment not yet sent for approval can be edited. Withdraw it and add it again.', 'NOT_EDITABLE');
    // Free the record first, so re-validating it does not find this same line.
    await client.query(`UPDATE daily_payment_request_lines SET status = 'cancelled' WHERE id = $1`, [l.id]);
    const v = await resolveLine(client, companyId, {
      source_type: l.source_type, source_id: l.source_id,
      payee_name: body.payee_name ?? l.payee_name, reference: body.reference ?? l.reference,
      amount: body.amount ?? l.amount, reason: body.reason ?? l.reason, due_date: body.due_date ?? l.due_date,
    });
    await client.query(`
      UPDATE daily_payment_request_lines
         SET status = 'draft', payee_name = $2, reference = $3, due_date = $4, amount = $5, reason = $6, updated_at = NOW()
       WHERE id = $1`, [l.id, v.payee_name, v.reference, v.due_date, v.amount, v.reason]);
    return getRequest(companyId, requestId, client);
  });
}

/**
 * Remove a line: a draft is deleted; a pending or an approved-but-unpaid line
 * is withdrawn (cancelled, kept for the record). A part-paid line is closed at
 * what was paid.
 */
export async function withdrawLine(companyId, requestId, lineId, reason, userId) {
  return withTx(async (client) => {
    await lockRequest(client, companyId, requestId);
    const l = await lockLine(client, companyId, requestId, lineId);
    if (l.status === 'draft') {
      await client.query(`DELETE FROM daily_payment_request_lines WHERE id = $1`, [l.id]);
    } else if (['pending', 'approved'].includes(l.status)) {
      if (Number(l.paid_amount) > 0) {
        await client.query(`UPDATE daily_payment_request_lines SET status = 'paid', approved_amount = paid_amount,
            cancel_reason = $2, updated_at = NOW() WHERE id = $1`, [l.id, String(reason || '').trim() || 'Rest withdrawn']);
      } else {
        await client.query(`UPDATE daily_payment_request_lines SET status = 'cancelled', cancel_reason = $2, updated_at = NOW() WHERE id = $1`,
          [l.id, String(reason || '').trim() || 'Withdrawn by Finance']);
      }
    } else {
      throw httpErr(409, `This payment is ${l.status}; there is nothing to withdraw.`, 'NOT_WITHDRAWABLE');
    }
    await refreshStatus(client, requestId);
    return getRequest(companyId, requestId, client);
  });
}

/** Send every draft line to the super admin. */
export async function submitRequest(companyId, requestId, userId) {
  return withTx(async (client) => {
    const req = await lockRequest(client, companyId, requestId);
    const { rows: drafts } = await client.query(
      `SELECT * FROM daily_payment_request_lines WHERE request_id = $1 AND status = 'draft' FOR UPDATE`, [req.id]);
    if (!drafts.length) throw httpErr(409, 'There is nothing new to send — add the payments first.', 'NOTHING_TO_SUBMIT');
    // Re-check each record is still due (a bill may have been paid or cancelled since it was added).
    const stale = [];
    for (const d of drafts) {
      if (!d.source_id) continue;
      await client.query(`UPDATE daily_payment_request_lines SET status = 'cancelled' WHERE id = $1`, [d.id]);
      const item = (await dueItems(companyId, d.source_type, client)).find(i => String(i.source_id) === String(d.source_id));
      await client.query(`UPDATE daily_payment_request_lines SET status = 'draft' WHERE id = $1`, [d.id]);
      if (!item) stale.push(`${d.reference || d.payee_name}: no longer due`);
      else if (Number(d.amount) > item.amount + 0.005) stale.push(`${d.reference || d.payee_name}: only ${inr(item.amount)} is due now`);
    }
    if (stale.length) throw httpErr(409, `Fix these before sending: ${stale.join('; ')}`, 'LINES_STALE', { problems: stale });
    await client.query(`UPDATE daily_payment_request_lines SET status = 'pending', updated_at = NOW() WHERE request_id = $1 AND status = 'draft'`, [req.id]);
    await client.query(`UPDATE daily_payment_requests SET submitted_by = $2, submitted_at = NOW() WHERE id = $1`, [req.id, userId]);
    await refreshStatus(client, req.id);
    const out = await getRequest(companyId, req.id, client);
    return { request: out, sent: drafts.length, total: r2(drafts.reduce((s, d) => s + Number(d.amount), 0)) };
  });
}

/**
 * Super admin's decisions. `decisions`: [{ line_id, decision: 'approve'|'reject', amount?, note? }].
 * Approve may lower the amount (never raise it); reject needs a note.
 */
export async function decideLines(companyId, requestId, decisions, userId) {
  if (!Array.isArray(decisions) || !decisions.length) throw httpErr(422, 'Choose at least one payment to decide.', 'DECISIONS_REQUIRED');
  return withTx(async (client) => {
    const req = await lockRequest(client, companyId, requestId);
    let approved = 0, rejected = 0;
    for (const d of decisions) {
      const l = await lockLine(client, companyId, req.id, d.line_id);
      if (l.status !== 'pending') throw httpErr(409, `${l.reference || l.payee_name} is ${l.status}, not awaiting approval.`, 'NOT_PENDING');
      const note = String(d.note || '').trim() || null;
      if (d.decision === 'approve') {
        const amt = d.amount == null || d.amount === '' ? Number(l.amount) : r2(d.amount);
        if (!(amt > 0)) throw httpErr(422, `Enter the amount approved for ${l.reference || l.payee_name}.`, 'AMOUNT_REQUIRED');
        if (amt > Number(l.amount) + 0.005) throw httpErr(422, `${l.reference || l.payee_name}: you can approve up to the ${inr(l.amount)} requested, not more.`, 'OVER_REQUESTED');
        if (l.source_type !== 'supplier_bill' && !TYPES[l.source_type]?.manual && Math.abs(amt - Number(l.amount)) > 0.005) {
          throw httpErr(422, `${l.reference || l.payee_name}: ${TYPES[l.source_type].label.toLowerCase()} is paid in full — approve it or reject it.`, 'PART_NOT_ALLOWED');
        }
        await client.query(`
          UPDATE daily_payment_request_lines SET status = 'approved', approved_amount = $2, decision_note = $3,
                 decided_by = $4, decided_at = NOW(), updated_at = NOW() WHERE id = $1`, [l.id, amt, note, userId]);
        approved++;
      } else if (d.decision === 'reject') {
        if (!note) throw httpErr(422, `Give the reason for rejecting ${l.reference || l.payee_name}.`, 'REASON_REQUIRED');
        await client.query(`
          UPDATE daily_payment_request_lines SET status = 'rejected', decision_note = $2,
                 decided_by = $3, decided_at = NOW(), updated_at = NOW() WHERE id = $1`, [l.id, note, userId]);
        rejected++;
      } else {
        throw httpErr(422, 'Each decision is approve or reject.', 'DECISION_INVALID');
      }
    }
    await client.query(`UPDATE daily_payment_requests SET decided_by = $2, decided_at = NOW() WHERE id = $1`, [req.id, userId]);
    await refreshStatus(client, req.id);
    return { request: await getRequest(companyId, req.id, client), approved, rejected };
  });
}

/** Approve or reject every pending line at once (Approval Center buttons). */
export async function decideAll(companyId, requestId, decision, note, userId) {
  const { rows } = await pool.query(
    `SELECT l.id FROM daily_payment_request_lines l JOIN daily_payment_requests r ON r.id = l.request_id
      WHERE l.request_id = $1 AND r.company_id = $2 AND l.status = 'pending'`, [requestId, companyId]);
  if (!rows.length) throw httpErr(409, 'Nothing on this request is awaiting approval.', 'NOT_PENDING');
  return decideLines(companyId, requestId, rows.map(r => ({ line_id: r.id, decision, note })), userId);
}

/** Super admin takes back an approval that has not been used yet. */
export async function revokeLine(companyId, requestId, lineId, reason, userId) {
  const why = String(reason || '').trim();
  if (!why) throw httpErr(422, 'Give the reason for revoking this approval.', 'REASON_REQUIRED');
  return withTx(async (client) => {
    await lockRequest(client, companyId, requestId);
    const l = await lockLine(client, companyId, requestId, lineId);
    if (l.status !== 'approved') throw httpErr(409, `This payment is ${l.status}; only an approved, unpaid payment can be revoked.`, 'NOT_REVOCABLE');
    if (Number(l.paid_amount) > 0) {
      await client.query(`UPDATE daily_payment_request_lines SET status = 'paid', approved_amount = paid_amount, cancel_reason = $2,
          decided_by = $3, updated_at = NOW() WHERE id = $1`, [l.id, `Rest revoked: ${why}`, userId]);
    } else {
      await client.query(`UPDATE daily_payment_request_lines SET status = 'cancelled', cancel_reason = $2,
          decided_by = $3, updated_at = NOW() WHERE id = $1`, [l.id, `Approval revoked: ${why}`, userId]);
    }
    await refreshStatus(client, requestId);
    return getRequest(companyId, requestId, client);
  });
}

/** Approved lines with money still to pay — across all days. */
export async function approvedOpenLines(companyId, { types } = {}) {
  const params = [companyId];
  let extra = '';
  if (Array.isArray(types) && types.length) { params.push(types); extra = ` AND l.source_type = ANY($2)`; }
  const { rows } = await pool.query(`${LINE_SELECT}
     JOIN daily_payment_requests r ON r.id = l.request_id
    WHERE l.company_id = $1 AND l.status = 'approved' ${extra}
    ORDER BY r.request_date, l.id`, params);
  return rows.map(shapeLine);
}

export async function summary(companyId) {
  const today = todayLocal();
  const { rows: [s] } = await pool.query(`
    SELECT COALESCE(SUM(l.amount) FILTER (WHERE l.status = 'pending'), 0) AS pending,
           COUNT(*) FILTER (WHERE l.status = 'pending')::int AS pending_count,
           COALESCE(SUM(COALESCE(l.approved_amount, 0) - l.paid_amount) FILTER (WHERE l.status = 'approved'), 0) AS approved_unpaid,
           COUNT(*) FILTER (WHERE l.status = 'approved')::int AS approved_unpaid_count,
           COALESCE(SUM(l.paid_amount) FILTER (WHERE l.paid_at::date = $2::date), 0) AS paid_today
      FROM daily_payment_request_lines l WHERE l.company_id = $1`, [companyId, today]);
  const todayReq = await requestForDate(companyId, today);
  return { today, today_request: todayReq ? { id: todayReq.id, status: todayReq.status, totals: todayReq.totals } : null,
    pending: r2(s.pending), pending_count: s.pending_count, approved_unpaid: r2(s.approved_unpaid),
    approved_unpaid_count: s.approved_unpaid_count, paid_today: r2(s.paid_today) };
}

// ── The gate ────────────────────────────────────────────────────────────────

/**
 * A payment always belongs to a company — the approval it needs is the
 * company's. A caller with no company (a login with no company scope, a
 * legacy row with NULL company_id) used to skip the gate entirely; now the
 * payment is refused until the record and the user have a company.
 */
export function companyRequiredError() {
  return httpErr(409, 'This payment has no company, so its Daily Payment Request approval cannot be checked. Choose a company (or set the company on the record) and try again.', 'PAYMENT_COMPANY_REQUIRED');
}

/**
 * Called inside the pay endpoint's transaction, before or after its own
 * checks but before COMMIT. Refuses unless an approved line covers `amount`,
 * then records the payment against the line. Returns the line, or null when
 * the super admin has switched the rule off / nothing leaves the bank.
 */
export async function consumeApproval(client, { companyId, type, sourceId, amount = null, reference = null, userId = null, label = null }) {
  if (amount != null && !(Number(amount) > 0.005)) return null;   // nothing leaves the bank
  if (companyId == null) throw companyRequiredError();
  if (!(await getSettings(companyId, client)).required) return null;
  const what = label || `This ${TYPES[type]?.label.toLowerCase() || 'payment'}`;
  const { rows: [l] } = await client.query(`
    SELECT l.* FROM daily_payment_request_lines l
     WHERE l.company_id = $1 AND l.source_type = $2 AND l.source_id = $3 AND l.status = 'approved'
     ORDER BY l.id LIMIT 1 FOR UPDATE`, [companyId, type, String(sourceId)]);
  if (!l) {
    const { rows: [pending] } = await client.query(`
      SELECT status FROM daily_payment_request_lines
       WHERE company_id = $1 AND source_type = $2 AND source_id = $3 AND status IN ('draft', 'pending') LIMIT 1`,
      [companyId, type, String(sourceId)]);
    const msg = pending?.status === 'pending'
      ? `${what} is waiting for the super admin's approval on the daily payment request. It can be paid once approved.`
      : pending?.status === 'draft'
        ? `${what} is on a daily payment request that has not been sent for approval yet. Send it to the super admin first.`
        : `${what} is not on an approved daily payment request. Add it to today's request (Finance → Daily Payment Request) and get the super admin's approval before paying.`;
    throw httpErr(409, msg, 'PAYMENT_NOT_APPROVED');
  }
  return applyPayment(client, l, { amount, reference, userId, what });
}

async function applyPayment(client, l, { amount, reference, userId, what }) {
  const approved = Number(l.approved_amount ?? l.amount);
  const remaining = r2(approved - Number(l.paid_amount));
  const pay = amount == null ? remaining : r2(amount);
  if (pay > remaining + 0.005) {
    throw httpErr(409, `${what}: the super admin approved ${inr(approved)}${Number(l.paid_amount) > 0 ? `, ${inr(l.paid_amount)} is already paid` : ''} — ${inr(pay)} is more than the ${inr(remaining)} left.`,
      'PAYMENT_OVER_APPROVED', { approved, remaining });
  }
  const paidTotal = r2(Number(l.paid_amount) + pay);
  const done = paidTotal >= approved - 0.005;
  const { rows: [u] } = await client.query(`
    UPDATE daily_payment_request_lines
       SET paid_amount = $2, status = $3, paid_at = NOW(), paid_by = $4,
           paid_reference = COALESCE(NULLIF($5, ''), paid_reference), updated_at = NOW()
     WHERE id = $1 RETURNING *`, [l.id, paidTotal, done ? 'paid' : 'approved', userId, String(reference || '').slice(0, 200)]);
  return u;
}

/** Same check without using the approval (e.g. building a payment batch). Returns remaining or throws. */
export async function assertApproved(db, { companyId, type, sourceId, amount = null, label = null }) {
  if (companyId == null) throw companyRequiredError();
  if (!(await getSettings(companyId, db)).required) return null;
  const what = label || `This ${TYPES[type]?.label.toLowerCase() || 'payment'}`;
  const { rows: [l] } = await db.query(`
    SELECT * FROM daily_payment_request_lines
     WHERE company_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'approved' ORDER BY id LIMIT 1`,
    [companyId, type, String(sourceId)]);
  if (!l) throw httpErr(409, `${what} is not on an approved daily payment request — the super admin must approve it first.`, 'PAYMENT_NOT_APPROVED');
  const remaining = r2(Number(l.approved_amount ?? l.amount) - Number(l.paid_amount));
  if (amount != null && r2(amount) > remaining + 0.005) {
    throw httpErr(409, `${what}: only ${inr(remaining)} is approved and unpaid.`, 'PAYMENT_OVER_APPROVED', { remaining });
  }
  return remaining;
}

/** Approved amount left per record, for auto-allocation (supplier payments). Map<sourceId, remaining>. */
export async function approvedRemaining(db, companyId, type, sourceIds) {
  if (companyId == null) return new Map();   // no company → nothing can be approved
  if (!(await getSettings(companyId, db)).required) return null;
  const { rows } = await db.query(`
    SELECT source_id, SUM(COALESCE(approved_amount, amount) - paid_amount) AS remaining
      FROM daily_payment_request_lines
     WHERE company_id = $1 AND source_type = $2 AND source_id = ANY($3) AND status = 'approved'
     GROUP BY source_id`, [companyId, type, sourceIds.map(String)]);
  return new Map(rows.map(r => [r.source_id, r2(r.remaining)]));
}

/** Use an approved GST / other line directly (manual voucher, issued cheque without a bill). */
export async function consumeLineById(client, { companyId, lineId, amount, reference, userId, what = 'This payment' }) {
  if (companyId == null) throw companyRequiredError();
  if (!/^\d+$/.test(String(lineId ?? ''))) throw httpErr(422, 'Choose the approved payment request line this payment is for.', 'PAYMENT_LINE_REQUIRED');
  const { rows: [l] } = await client.query(
    `SELECT * FROM daily_payment_request_lines WHERE id = $1 AND company_id = $2 FOR UPDATE`, [lineId, companyId]);
  if (!l) throw httpErr(422, 'That payment request line is not this company\'s.', 'PAYMENT_LINE_INVALID');
  if (!MANUAL_TYPES.includes(l.source_type)) {
    throw httpErr(422, `That line is a ${TYPES[l.source_type]?.label.toLowerCase()} — pay it from its own screen, not with a voucher.`, 'PAYMENT_LINE_WRONG_TYPE');
  }
  if (l.status !== 'approved') throw httpErr(409, `That payment request line is ${l.status}, not approved and unpaid.`, 'PAYMENT_NOT_APPROVED');
  return applyPayment(client, l, { amount, reference, userId, what });
}

/** Give back a used approval (an issued cheque cancelled / bounced before it was paid). */
export async function releasePayment(client, { companyId, lineId, amount }) {
  if (lineId == null) return;
  const { rows: [l] } = await client.query(
    `SELECT * FROM daily_payment_request_lines WHERE id = $1 AND company_id = $2 FOR UPDATE`, [lineId, companyId]);
  if (!l || !['approved', 'paid'].includes(l.status)) return;
  const paid = r2(Math.max(0, Number(l.paid_amount) - Number(amount)));
  await client.query(`UPDATE daily_payment_request_lines SET paid_amount = $2, status = 'approved', updated_at = NOW() WHERE id = $1`, [l.id, paid]);
}

/** Bank / cash ledger ids of the company: 1001 / 1110 / 1120 and the approved payment mapping's bank ledgers. */
export async function bankLedgerIds(db, companyId) {
  const ids = new Set();
  const { rows } = await db.query(
    `SELECT id FROM chart_of_accounts WHERE code = ANY($1) AND (company_id = $2 OR company_id IS NULL)`, [BANK_CODES, companyId ?? null]);
  rows.forEach(r => ids.add(String(r.id)));
  try {
    const mapping = await getPaymentGlMapping(companyId, db);
    if (mapping.status === 'approved') Object.values(mapping.bankLedgers || {}).forEach(l => l?.id && ids.add(String(l.id)));
  } catch { /* no mapping */ }
  const { rows: banks } = await db.query(
    `SELECT chart_account_id FROM bank_accounts WHERE company_id = $1 AND chart_account_id IS NOT NULL AND deleted_at IS NULL`, [companyId]).catch(() => ({ rows: [] }));
  banks.forEach(b => ids.add(String(b.chart_account_id)));
  return ids;
}

/** Money leaving the bank in a set of journal lines (credits to bank minus debits to bank). */
export async function bankOutflow(db, companyId, lines) {
  const ids = await bankLedgerIds(db, companyId);
  let out = 0;
  for (const l of lines) {
    if (!ids.has(String(l.account_id))) continue;
    out += (Number(l.credit) || 0) - (Number(l.debit) || 0);
  }
  return r2(out);
}
