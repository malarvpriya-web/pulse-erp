import pool from '../db.js';
import { receiptRepository } from '../repositories/payment.repository.js';
import invoiceRepo from '../repositories/invoice.repository.js';
import { resolveCashLedger, postTwoLine, recordBankLine, AR_CODE } from './cashLedger.service.js';

const httpErr = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * Customer receipts (Receivables → Customer Outstanding "Record Payment", PDC
 * clearing). Rebuilt 01 Dec 26 — the old version could not post:
 *   · allocations were read as `allocation.amount`, the screen sends
 *     `allocated_amount`, so every allocation was NaN;
 *   · the journal's Dr line used `data.bank_account_id` as a CHART id and the
 *     Cr line `data.accounts_receivable_id` — neither ever sent — so the lines
 *     had no account;
 *   · nothing checked that the invoices were this company's and this
 *     customer's, or that an allocation fitted the invoice's balance.
 * Now: Dr the bank account's ledger (approved payment mapping, else 1001) /
 * Cr 1002 Accounts Receivable, a reconciliation book line on the bank account,
 * everything in one transaction (the caller's, when it passes one).
 */
class ReceiptService {
  async createReceipt(data, userId, extClient = null) {
    const client = extClient || await pool.connect();
    const own = !extClient;
    try {
      if (own) await client.query('BEGIN');
      const companyId = data.company_id ?? null;

      const amount = Math.round((parseFloat(data.amount) || 0) * 100) / 100;
      if (!(amount > 0)) throw httpErr(422, 'Amount must be greater than zero');
      const date = String(data.receipt_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpErr(422, 'Receipt date is required (YYYY-MM-DD)');
      if (!data.customer_id) throw httpErr(422, 'Customer is required');

      const allocations = (Array.isArray(data.allocations) ? data.allocations : [])
        .map(a => ({ invoice_id: a.invoice_id, amount: Math.round((parseFloat(a.allocated_amount ?? a.amount) || 0) * 100) / 100 }))
        .filter(a => a.amount > 0);
      const allocTotal = allocations.reduce((s, a) => s + a.amount, 0);
      if (allocTotal > amount + 0.005) throw httpErr(422, 'The allocations add up to more than the amount received');

      // Each invoice: this company's, this customer's, open, and the allocation fits its balance.
      for (const a of allocations) {
        if (!/^\d+$/.test(String(a.invoice_id ?? ''))) throw httpErr(422, 'Unknown invoice in the allocations');
        const { rows: [inv] } = await client.query(
          `SELECT id, invoice_number, customer_id, total_amount - COALESCE(paid_amount, 0) AS due, status
             FROM invoices WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL FOR UPDATE`,
          [a.invoice_id, companyId]);
        if (!inv) throw httpErr(422, `Invoice ${a.invoice_id} is not an invoice of this company`);
        if (String(inv.customer_id) !== String(data.customer_id)) throw httpErr(422, `${inv.invoice_number} belongs to another customer`);
        if (['paid', 'cancelled', 'void'].includes(String(inv.status || '').toLowerCase())) throw httpErr(422, `${inv.invoice_number} is ${inv.status}`);
        if (a.amount > parseFloat(inv.due) + 0.005) throw httpErr(422, `${inv.invoice_number} has only ₹${parseFloat(inv.due).toFixed(2)} due`);
      }

      const bankLedger = await resolveCashLedger(client, companyId, data.bank_account_id || null);

      const receiptNumber = await receiptRepository.getNextNumber(client);
      const receipt = await receiptRepository.create(client, {
        ...data,
        amount,
        receipt_date: date,
        receipt_number: receiptNumber,
        created_by: userId,
      });
      if (data.bank_account_id) {
        await client.query(`UPDATE receipts SET bank_account_id = $1 WHERE id = $2`, [data.bank_account_id, receipt.id]);
        receipt.bank_account_id = Number(data.bank_account_id);
      }

      for (const a of allocations) {
        await receiptRepository.createAllocation(client, { receipt_id: receipt.id, invoice_id: a.invoice_id, allocated_amount: a.amount });
        await invoiceRepo.updatePayment(client, a.invoice_id, a.amount);
      }

      const posted = await postTwoLine(client, {
        companyId,
        date,
        entryType: 'Receipt',
        referenceType: 'receipt',
        referenceId: receipt.id,
        description: `Receipt ${receiptNumber}${data.reference_number ? ` — ${data.reference_number}` : ''}`,
        debit: bankLedger,
        credit: AR_CODE,
        amount,
        userId,
      });
      if (posted.journal_entry_id) await receiptRepository.linkJournalEntry(client, receipt.id, posted.journal_entry_id);

      await recordBankLine(client, {
        bankAccountId: data.bank_account_id || null, date, direction: 'Credit', amount,
        reference: data.reference_number || receiptNumber, description: `Receipt ${receiptNumber}`,
        journalEntryId: posted.journal_entry_id,
      });

      if (own) await client.query('COMMIT');
      return { ...receipt, journal_entry_id: posted.journal_entry_id ?? null };
    } catch (error) {
      if (own) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (own) client.release();
    }
  }

  async getReceipts(filters) {
    return await receiptRepository.findAll(filters);
  }
}

export default new ReceiptService();
