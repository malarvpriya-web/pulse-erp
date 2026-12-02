/**
 * gatewaySettlement.js — settle one Razorpay payment against its invoice, once
 * (01 Dec 26). Shared by POST /payments/verify (checkout) and the Razorpay
 * webhook (checkout and payment links), so both apply the same rule:
 *
 *   · the gateway row is locked; a payment already settled (same Razorpay
 *     payment id, or the row already 'paid') writes nothing again;
 *   · the invoice gets the amount actually collected added — never set to its
 *     total — and turns 'paid' only when nothing is left;
 *   · a payment_transactions row and its journal (Dr Cash & Bank / Cr
 *     Accounts Receivable, company on the entry) are written in the same
 *     transaction as the status change.
 *
 * Before, the webhook flipped the invoice to fully paid whatever was received,
 * posted no journal, swallowed every error, and could record the same payment a
 * second time after /verify had.
 */
import { postInvoicePaymentJournal } from '../finance/services/invoicePaymentJournal.service.js';

/**
 * @param client  a pg client inside a transaction
 * @param where   { orderId } or { linkId } — how the gateway row is found
 * @param payment { id, amount (rupees, optional — defaults to the row's amount), mode }
 * @param companyId when the caller is a logged-in user: the row must be theirs
 * @returns {{ status: 'settled'|'already'|'not_found', invoice_id?, company_id? }}
 */
export async function settleGatewayPayment(client, where, payment, companyId = null) {
  const col = where.orderId ? 'razorpay_order_id' : 'payment_link_id';
  const key = where.orderId || where.linkId;
  if (!key) return { status: 'not_found' };

  const { rows: [pgo] } = await client.query(
    `SELECT id, invoice_id, company_id, amount, status, payment_link_id
       FROM payment_gateway_orders
      WHERE ${col} = $1 AND ($2::int IS NULL OR company_id = $2)
      FOR UPDATE`, [key, companyId]);
  if (!pgo) return { status: 'not_found' };

  if (pgo.status === 'paid') return { status: 'already', invoice_id: pgo.invoice_id, company_id: pgo.company_id };
  if (payment.id) {
    const { rows: [dup] } = await client.query(
      `SELECT 1 FROM payment_transactions WHERE razorpay_payment_id = $1 LIMIT 1`, [payment.id]);
    if (dup) return { status: 'already', invoice_id: pgo.invoice_id, company_id: pgo.company_id };
  }

  const amount = Math.round((payment.amount != null ? parseFloat(payment.amount) : parseFloat(pgo.amount)) * 100) / 100;

  await client.query(
    `UPDATE payment_gateway_orders
        SET razorpay_payment_id = $1, status = 'paid', paid_at = NOW(),
            payment_link_status = CASE WHEN payment_link_id IS NOT NULL THEN 'paid' ELSE payment_link_status END,
            gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $2::jsonb,
            updated_at = NOW()
      WHERE id = $3`,
    [payment.id || null, JSON.stringify({ payment_id: payment.id || null, settled_by: payment.mode }), pgo.id]);

  if (!pgo.invoice_id || !(amount > 0)) return { status: 'settled', invoice_id: pgo.invoice_id, company_id: pgo.company_id };

  const { rows: [inv] } = await client.query(
    `UPDATE invoices
        SET paid_amount = COALESCE(paid_amount, 0) + $2,
            balance     = total_amount - (COALESCE(paid_amount, 0) + $2),
            status      = CASE WHEN total_amount - (COALESCE(paid_amount, 0) + $2) <= 0.005 THEN 'paid' ELSE status END,
            updated_at  = NOW()
      WHERE id = $1 AND company_id IS NOT DISTINCT FROM $3
      RETURNING invoice_number`,
    [pgo.invoice_id, amount, pgo.company_id]);

  const { rows: [tx] } = await client.query(
    `INSERT INTO payment_transactions
       (invoice_id, company_id, pgo_id, amount, payment_mode, transaction_id, razorpay_payment_id, paid_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $6, NOW(), 'captured') RETURNING id`,
    [pgo.invoice_id, pgo.company_id, pgo.id, amount, payment.mode || 'razorpay', payment.id || null]);

  await postInvoicePaymentJournal(client, {
    paymentTransactionId: tx.id,
    invoiceId: pgo.invoice_id,
    invoiceNumber: inv?.invoice_number,
    amount,
    paymentMode: payment.mode || 'razorpay',
    companyId: pgo.company_id,
  });

  return { status: 'settled', invoice_id: pgo.invoice_id, company_id: pgo.company_id };
}
