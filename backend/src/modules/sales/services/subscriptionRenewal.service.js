/**
 * Subscription renewal — ONE rule for the Renew button and the daily job
 * (9 Dec 26).
 *
 * Renewing raises the invoice for the next cycle and moves next_billing_date on
 * by one billing cycle. The invoice now carries GST at Sales Settings → default
 * tax rate (it was raised with tax 0); the invoice service splits it into
 * CGST + SGST or IGST from the customer's GSTIN / state.
 *
 * "Auto-renew" used to do nothing but send reminders. The daily job now renews
 * a subscription by itself when ALL of these hold:
 *   - auto-renew is on and the subscription is active;
 *   - it has a customer (an invoice needs one);
 *   - the amount is within the renewal approval limit (above it, Finance /
 *     admin must renew it — shared/renewalApproval.js);
 *   - it fell due today or in the last AUTO_RENEW_GRACE_DAYS days. Anything
 *     older is left to a person: a subscription months overdue needs a look
 *     before invoices are raised for it, not a batch of back-dated bills.
 * Everything else keeps the reminder.
 */
import pool from '../../../config/db.js';
import invoiceService from '../../finance/services/invoice.service.js';
import { requiresRenewalApproval } from '../../../shared/renewalApproval.js';

export const AUTO_RENEW_GRACE_DAYS = 7;

export function nextBillingDate(sub) {
  const base = sub.next_billing_date ? new Date(sub.next_billing_date) : new Date();
  if (sub.billing_cycle === 'quarterly')   base.setMonth(base.getMonth() + 3);
  else if (sub.billing_cycle === 'annual') base.setFullYear(base.getFullYear() + 1);
  else                                     base.setMonth(base.getMonth() + 1);
  const y = base.getFullYear();
  const m = String(base.getMonth() + 1).padStart(2, '0');
  const d = String(base.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function taxRate(companyId) {
  const { rows: [st] } = await pool.query(
    `SELECT default_tax_rate FROM sales_settings WHERE company_id = $1`, [companyId]);
  const r = st?.default_tax_rate != null ? Number(st.default_tax_rate) : 18;
  return Number.isFinite(r) && r >= 0 ? r : 18;
}

/**
 * Renew one subscription: invoice (when it has a customer) then advance the date.
 * An invoice failure stops the renewal — never mark it renewed without the bill.
 * @returns {{ subscription, invoice_id }}
 */
export async function renewSubscription(sub, companyId, actorEmployeeId = null) {
  const newNext = nextBillingDate(sub);
  let invoiceId = null;
  if (sub.customer_id) {
    const amount = Number(sub.amount) || 0;
    const rate = await taxRate(companyId);
    const tax = Math.round(amount * rate) / 100;
    const today = new Date().toISOString().split('T')[0];
    const invoice = await invoiceService.createInvoice({
      customer_id: sub.customer_id,
      invoice_date: today,
      due_date: newNext,
      subtotal: amount,
      tax_amount: tax,
      total_amount: Math.round((amount + tax) * 100) / 100,
      company_id: companyId,
      notes: `Subscription ${sub.plan_name} — ${sub.billing_cycle} cycle from ${String(sub.next_billing_date || today).slice(0, 10)}`,
      items: [{
        description: `Subscription renewal — ${sub.plan_name}`,
        quantity: 1, unit_price: amount, tax_rate: rate, amount,
      }],
    }, actorEmployeeId);
    invoiceId = invoice.id;
  }
  const { rows: [updated] } = await pool.query(
    `UPDATE subscriptions SET status = 'active', next_billing_date = $1 WHERE id = $2 AND company_id = $3 RETURNING *`,
    [newNext, sub.id, companyId]);
  return { subscription: updated, invoice_id: invoiceId };
}

/** The daily job's automatic renewals. Returns what it did, per subscription. */
export async function autoRenewDue() {
  const { rows } = await pool.query(
    `SELECT * FROM subscriptions
      WHERE status = 'active' AND auto_renew = TRUE AND customer_id IS NOT NULL
        AND next_billing_date IS NOT NULL
        AND next_billing_date <= CURRENT_DATE
        AND next_billing_date >= CURRENT_DATE - $1::int`, [AUTO_RENEW_GRACE_DAYS]);
  const done = [];
  for (const sub of rows) {
    if (requiresRenewalApproval(sub.amount)) { done.push({ id: sub.id, skipped: 'needs approval' }); continue; }
    try {
      const r = await renewSubscription(sub, sub.company_id, null);
      done.push({ id: sub.id, invoice_id: r.invoice_id, next_billing_date: r.subscription?.next_billing_date });
    } catch (e) {
      console.error(`[subscription auto-renew] ${sub.id}: ${e.message}`);
      done.push({ id: sub.id, error: e.message });
    }
  }
  return done;
}
