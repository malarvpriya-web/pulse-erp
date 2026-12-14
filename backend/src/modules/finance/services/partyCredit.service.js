/**
 * partyCredit.service.js — the ONE customer credit check (2 Dec 26).
 *
 * The limit, the payment terms and the credit hold live on the party
 * (parties.credit_limit / payment_terms / credit_hold) — the figure on Finance →
 * Customers & Suppliers. Before, three stores disagreed and each gate read a
 * different one (see migration 20261202000012). Everything that asks "may this
 * customer take more credit?" now asks here:
 *
 *   invoice.service checkCreditLimit       — an invoice (limit only; a hold
 *                                            does not stop billing goods already
 *                                            supplied)
 *   sales: quotation → order (3 routes),
 *          POST /orders, /credit-check      — order exposure, and a hold blocks
 *   sales: Credit Control, /credit-limits   — the position shown and edited
 *   finance: /credit-limits                 — the same position, read-only
 *
 * Limit: NULL = no limit, 0 = cash only (anything owed exceeds it).
 * Receivable = the Receivables rule (parties.service AR_OPEN), so "credit used"
 * here, on Customers & Suppliers and on Credit Control is one number.
 * Open orders = sales orders past draft and not yet invoiced, completed or cancelled.
 */
import pool from '../db.js';
import { AR_OPEN } from './parties.service.js';

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const POSITION_SQL = (where) => `
  SELECT p.id AS party_id, p.name, p.party_code, p.party_type, p.company_id,
         p.credit_limit::float AS credit_limit, p.payment_terms,
         p.credit_hold, p.credit_hold_reason, p.credit_hold_at, p.credit_hold_by,
         COALESCE(ar.receivable, 0)::float  AS receivable,
         COALESCE(so.open_orders, 0)::float AS open_orders
    FROM parties p
    LEFT JOIN LATERAL (
      SELECT SUM(inv.balance) AS receivable FROM invoices inv
       WHERE inv.customer_id = p.id AND ${AR_OPEN}
    ) ar ON TRUE
    LEFT JOIN LATERAL (
      SELECT SUM(s.total_amount) AS open_orders FROM sales_orders s
       WHERE s.customer_id = p.id AND s.deleted_at IS NULL
         AND LOWER(COALESCE(s.order_status, '')) NOT IN ('draft','cancelled','invoiced','completed','closed')
    ) so ON TRUE
   WHERE p.deleted_at IS NULL AND ${where}`;

const r2 = (n) => Math.round(n * 100) / 100;

function shape(r) {
  const exposure = r2(r.receivable + r.open_orders);
  const limit = r.credit_limit;                       // null = no limit
  return {
    ...r,
    exposure,
    available_credit: limit == null ? null : r2(limit - exposure),
    utilization_pct: limit == null ? null : limit === 0 ? (exposure > 0 ? 100 : 0) : Math.round((exposure / limit) * 1000) / 10,
    credit_status: limit == null ? 'no_limit' : exposure > limit ? 'exceeded' : 'ok',
  };
}

/** One customer's credit position, in the caller's company (or a global party). */
export async function creditPosition(partyId, companyId, db = pool) {
  if (!/^[0-9a-f-]{36}$/i.test(String(partyId || ''))) return null;
  const { rows } = await db.query(
    POSITION_SQL(`p.id = $1 AND ($2::int IS NULL OR p.company_id = $2 OR p.company_id IS NULL)`), [partyId, companyId ?? null]);
  return rows[0] ? shape(rows[0]) : null;
}

/** Every customer-side party (Customer and Both) in the company, trouble first. */
export async function creditPositions(companyId, db = pool) {
  const { rows } = await db.query(
    POSITION_SQL(`LOWER(p.party_type) IN ('customer','both')
       AND COALESCE(p.is_active, true)
       AND ($1::int IS NULL OR p.company_id = $1 OR p.company_id IS NULL)`), [companyId ?? null]);
  const rank = (r) => (r.credit_hold ? 0 : r.credit_status === 'exceeded' ? 1 : r.credit_status === 'ok' ? 2 : 3);
  return rows.map(shape).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/**
 * What a new document would do to the customer's credit.
 *   kind 'invoice' — receivable + this invoice against the limit; a hold does not block.
 *   kind 'order'   — receivable + open orders + this order against the limit; a hold blocks.
 * Returns { status: 'approved'|'warning'|'blocked', message, position }.
 */
export async function evaluateCredit({ partyId, companyId, amount, kind = 'order' }, db = pool) {
  const pos = await creditPosition(partyId, companyId, db);
  if (!pos) return { status: 'approved', message: 'Customer not found — no credit rule applied.', position: null };
  const amt = Number(amount) || 0;
  if (kind === 'order' && pos.credit_hold) {
    return { status: 'blocked', code: 'CREDIT_HOLD', position: pos,
      message: `${pos.name} is on credit hold${pos.credit_hold_reason ? `: ${pos.credit_hold_reason}` : ''}. Release the hold on Customers & Suppliers or Credit Control first.` };
  }
  if (pos.credit_limit == null) return { status: 'approved', message: 'No credit limit set.', position: pos };
  const used = kind === 'invoice' ? pos.receivable : pos.exposure;
  const projected = used + amt;
  const available = pos.credit_limit - used;
  if (projected > pos.credit_limit) {
    return { status: 'blocked', code: 'CREDIT_LIMIT_EXCEEDED', position: pos, projected, available,
      message: `Credit limit exceeded for ${pos.name}. Limit ${inr(pos.credit_limit)}, already used ${inr(used)}${kind === 'order' && pos.open_orders ? ` (incl. ${inr(pos.open_orders)} open orders)` : ''}, this ${kind} ${inr(amt)} — available ${inr(Math.max(available, 0))}.` };
  }
  if (pos.credit_limit > 0 && projected / pos.credit_limit > 0.8) {
    return { status: 'warning', position: pos, projected, available,
      message: `This ${kind} takes ${pos.name} to ${((projected / pos.credit_limit) * 100).toFixed(1)}% of the credit limit.` };
  }
  return { status: 'approved', message: 'Within credit limit.', position: pos, projected, available };
}

/** Throws when the document is not allowed (409 for orders, 422 for invoices — as the screens expect). */
export async function assertCredit(args, db = pool) {
  const r = await evaluateCredit(args, db);
  if (r.status !== 'blocked') return r;
  const status = args.kind === 'invoice' ? 422 : 409;
  throw fail(status, r.code, r.message, {
    credit_limit: r.position?.credit_limit ?? null,
    outstanding: r.position?.receivable ?? 0,
    open_orders: r.position?.open_orders ?? 0,
    this_amount: Number(args.amount) || 0,
    projected_total: r.projected ?? null,
    available_credit: r.available ?? null,
  });
}

/**
 * Change a customer's limit / terms / hold — the one writer (Credit Control and
 * Customers & Suppliers both land here). A genuine PATCH: an omitted field keeps
 * its value. `credit_limit: null` clears the limit.
 */
export async function setCredit(partyId, companyId, body, actorId, db = pool) {
  const pos = await creditPosition(partyId, companyId, db);
  if (!pos) throw fail(404, 'NOT_FOUND', 'Customer not found.');
  const sets = []; const vals = [];
  const add = (sql, v) => { vals.push(v); sets.push(sql.replace('?', `$${vals.length}`)); };
  if ('credit_limit' in body) {
    const v = body.credit_limit === '' || body.credit_limit == null ? null : Number(body.credit_limit);
    if (v !== null && (!Number.isFinite(v) || v < 0)) throw fail(400, 'VALIDATION_ERROR', 'Credit limit must be zero or more (leave it blank for no limit).');
    add('credit_limit = ?', v);
  }
  const terms = body.payment_terms ?? body.credit_terms_days;
  if (terms !== undefined && terms !== null && terms !== '') {
    const t = Number(terms);
    if (!Number.isInteger(t) || t < 0 || t > 365) throw fail(400, 'VALIDATION_ERROR', 'Payment terms must be a whole number of days between 0 and 365.');
    add('payment_terms = ?', t);
  }
  const hold = body.credit_hold ?? body.is_blocked;
  if (hold !== undefined && hold !== null) {
    const on = hold === true || hold === 'true';
    const reason = String(body.credit_hold_reason ?? body.block_reason ?? '').trim();
    if (on && !reason) throw fail(400, 'VALIDATION_ERROR', 'Give a reason for the credit hold.');
    add('credit_hold = ?', on);
    add('credit_hold_reason = ?', on ? reason : null);
    add('credit_hold_at = ?', on ? new Date() : null);
    add('credit_hold_by = ?', on ? actorId ?? null : null);
  }
  if (!sets.length) return { before: pos, after: pos };
  vals.push(pos.party_id);
  await db.query(`UPDATE parties SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`, vals);
  return { before: pos, after: await creditPosition(partyId, companyId, db) };
}

export default { creditPosition, creditPositions, evaluateCredit, assertCredit, setCredit };
