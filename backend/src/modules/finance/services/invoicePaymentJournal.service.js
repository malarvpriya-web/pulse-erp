/**
 * invoicePaymentJournal.service.js
 *
 * Posts Dr bank / Cr 1002 Accounts Receivable for an invoice payment recorded
 * outside the Receipts screen: Invoices "Mark Paid", the gateway checkout
 * (/payments/verify) and the Razorpay webhook. Idempotent on the
 * payment_transactions row, so a retried webhook or verify posts nothing more.
 *
 * 01 Dec 26: the bank side is resolved by cashLedger.service — the approved
 * payment mapping's ledger for `bankAccountId` when given, else 1001 — and the
 * entry now carries its company (it was created with none, so company ledgers
 * and reports could not see it).
 */
import { resolveCashLedger, postTwoLine, AR_CODE } from './cashLedger.service.js';

export async function postInvoicePaymentJournal(client, {
  paymentTransactionId, invoiceId, invoiceNumber, amount, paymentDate,
  paymentMode = 'payment', companyId = null, userId = null, bankAccountId = null,
}) {
  if (!paymentTransactionId || !invoiceId) {
    throw new Error('paymentTransactionId and invoiceId are required');
  }
  const amt = parseFloat(amount || 0);
  if (amt <= 0) return { skipped: true, reason: 'Payment amount must be greater than zero' };

  const bank = await resolveCashLedger(client, companyId, bankAccountId);
  const label = invoiceNumber || invoiceId;
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const r = await postTwoLine(client, {
    companyId,
    date: paymentDate || today,
    entryType: 'Payment',
    referenceType: 'payment_transaction',
    referenceId: paymentTransactionId,
    description: `Invoice payment (${paymentMode}) — ${label}`,
    debit: bank,
    credit: AR_CODE,
    amount: amt,
    userId,
  });
  return r.skipped ? r : { success: true, ...r };
}
