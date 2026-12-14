import { resolveCampaignId } from '../../marketing/campaignLink.js';
/**
 * bill.service.js — supplier bills and the payments made against them.
 *
 * 2 Dec 26 (Finance → Payables audit). What changed and why:
 *
 *  • createBill trusted the browser and dropped half of what it sent: the
 *    status (Save Draft saved a 'pending' bill), the CGST/SGST/IGST split (so a
 *    manual bill's input credit never reached GSTR-3B and the journal booked it
 *    all as IGST), each line's GST rate (the form sent gst_rate, the insert read
 *    tax_rate), the supplier's own invoice number (replaced by BILL-nnn, so the
 *    duplicate-invoice check had nothing to compare) and the payment terms.
 *    Totals, GST and TDS are now computed HERE from the lines.
 *  • TDS: a vendor `category` silently replaced the TDS the user chose — even
 *    "Not applicable". Removed; the section and rate on the form are what is
 *    deducted, defaulting from the one TDS master (tdsCompute.service).
 *  • balance is what the supplier is owed — net of TDS. It was the gross, so
 *    paying a TDS bill in full never marked it paid.
 *  • approve: any status could be approved (again), posting a second journal;
 *    any company's bill could be approved; the creator could approve their own;
 *    and a failed journal still approved the bill, so AP ≠ the ledger. Now:
 *    pending only, own company, maker ≠ checker, and no journal = no approval.
 *  • reject needed no reason and stored none; it could reject a paid bill.
 *  • Payments: no company check on the bill, no cap at the balance, no bank
 *    account (always 1001), journal with no company, and the Outstanding tab's
 *    "Pay Now" sent supplier_id with no allocations — a payment that reduced no
 *    bill. One path now: payBills() — bill(s) of this company, approved, each
 *    amount ≤ its balance (or FIFO across the supplier's open bills), Dr AP /
 *    Cr the bank account's ledger, a bank book line for reconciliation.
 */
import pool from '../db.js';
import { setDocumentCostCentre, billDepartmentFromPo } from './costCentres.service.js';
import billRepo from '../repositories/bill.repository.js';
import { paymentRepository } from '../repositories/payment.repository.js';
import journalRepo from '../repositories/journal.repository.js';
import { TDS_SECTIONS } from './tdsCompute.service.js';
import { resolveCashLedger, resolvePayable, postTwoLine, recordBankLine } from './cashLedger.service.js';
import { consumeApproval, approvedRemaining } from './dailyPaymentRequest.service.js';

const httpErr = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Statuses before the bill is in the ledger — editable, deletable. */
// Marketing spend (8 Dec 26): a bill may name the campaign it paid for. The
// campaign's spend is its ledger bills (ex-GST) + its typed "other spend" — see
// SPEND_JOIN in marketing.routes.js. Tenant-checked by resolveCampaignId; a
// key the form did not send leaves the bill's campaign as it is.
async function setBillCampaign(client, billId, companyId, data) {
  if (data.campaign_id === undefined) return;
  const campaignId = (data.campaign_id === null || data.campaign_id === '')
    ? null : await resolveCampaignId(client, companyId, { campaign_id: data.campaign_id });
  await client.query(`UPDATE bills SET campaign_id = $1 WHERE id = $2`, [campaignId, billId]);
}

export const PRE_LEDGER = ['draft', 'pending', 'rejected'];
/** Statuses that are NOT an open payable (everything else with a balance is). */
export const NOT_OPEN = ['draft', 'pending', 'rejected', 'paid', 'cancelled', 'void'];

class BillService {
  /**
   * Validate and compute a bill from what the form sent. Nothing the browser
   * computed (totals, GST, TDS, net payable) is trusted.
   */
  async _normalize(client, data, companyId, { excludeBillId = null } = {}) {
    const supplierId = String(data.supplier_id || '').trim();
    if (!UUID.test(supplierId)) throw httpErr(422, 'Select the supplier this bill is from.', 'SUPPLIER_REQUIRED');
    const { rows: [party] } = await client.query(
      `SELECT id, name, gstin FROM parties
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)
          AND LOWER(COALESCE(party_type, '')) IN ('supplier', 'vendor', 'both')`,
      [supplierId, companyId ?? null]);
    if (!party) throw httpErr(422, 'That supplier is not a supplier of this company.', 'SUPPLIER_INVALID');

    if (!isDate(data.bill_date)) throw httpErr(422, 'Enter the bill date.', 'BILL_DATE_REQUIRED');
    const terms = data.payment_terms === '' || data.payment_terms == null ? 30 : parseInt(data.payment_terms, 10);
    if (!Number.isInteger(terms) || terms < 0 || terms > 365) throw httpErr(422, 'Payment terms must be 0–365 days.');
    const dueDate = isDate(data.due_date) ? data.due_date : null;
    if (!dueDate) throw httpErr(422, 'Enter the due date.', 'DUE_DATE_REQUIRED');
    if (dueDate < data.bill_date) throw httpErr(422, 'The due date cannot be before the bill date.', 'DUE_BEFORE_BILL');

    const items = Array.isArray(data.items) ? data.items : [];
    const lines = [];
    for (const [i, it] of items.entries()) {
      const desc = String(it.description || '').trim();
      const qty = Number(it.quantity);
      const price = Number(it.unit_price);
      const rate = Number(it.gst_rate ?? it.tax_rate ?? 0);
      if (!desc && !(qty * price)) continue;              // a blank row the user never filled
      if (!desc) throw httpErr(422, `Line ${i + 1}: enter a description.`);
      if (!(qty > 0)) throw httpErr(422, `Line ${i + 1}: quantity must be more than 0.`);
      if (!(price >= 0)) throw httpErr(422, `Line ${i + 1}: unit price cannot be negative.`);
      if (!(rate >= 0 && rate <= 100)) throw httpErr(422, `Line ${i + 1}: GST rate must be 0–100%.`);
      const taxable = r2(qty * price);
      const gst = r2(taxable * rate / 100);
      lines.push({ description: desc, quantity: qty, unit_price: price, tax_rate: rate, amount: r2(taxable + gst), taxable, gst });
    }
    if (!lines.length) throw httpErr(422, 'Add at least one line item.', 'ITEMS_REQUIRED');

    const subtotal = r2(lines.reduce((s, l) => s + l.taxable, 0));
    const taxAmount = r2(lines.reduce((s, l) => s + l.gst, 0));
    const total = r2(subtotal + taxAmount);
    if (!(total > 0)) throw httpErr(422, 'The bill total must be more than 0.');

    // Intra-state supply → CGST + SGST (half each); inter-state → IGST.
    const gstType = data.gst_type === 'inter' ? 'inter' : 'intra';
    const cgst = gstType === 'intra' ? r2(taxAmount / 2) : 0;
    const sgst = gstType === 'intra' ? r2(taxAmount - cgst) : 0;
    const igst = gstType === 'inter' ? taxAmount : 0;

    let tdsSection = null; let tdsRate = 0; let tdsAmount = 0;
    if (data.tds_applicable === true || data.tds_applicable === 'true') {
      tdsSection = String(data.tds_section || '').toUpperCase().trim();
      if (!TDS_SECTIONS[tdsSection] || tdsSection === '192') throw httpErr(422, 'Choose the TDS section.', 'TDS_SECTION_REQUIRED');
      tdsRate = data.tds_rate === '' || data.tds_rate == null ? TDS_SECTIONS[tdsSection].rate_with_pan : Number(data.tds_rate);
      if (!(tdsRate >= 0 && tdsRate <= 100)) throw httpErr(422, 'TDS rate must be 0–100%.');
      tdsAmount = r2(subtotal * tdsRate / 100);           // TDS is on the value before GST
    }
    const netPayable = r2(total - tdsAmount);

    const currency = String(data.currency || 'INR').toUpperCase().slice(0, 3);
    const exchangeRate = currency === 'INR' ? 1 : Number(data.exchange_rate);
    if (!(exchangeRate > 0)) throw httpErr(422, 'Enter the exchange rate.');

    // The supplier's own invoice number. Same number twice in a company is the
    // classic double-payment — refused (3-way match applies the same rule).
    let billNumber = String(data.bill_number || '').trim().slice(0, 50) || null;
    if (billNumber) {
      const { rows: [dupe] } = await client.query(
        `SELECT id FROM bills WHERE company_id IS NOT DISTINCT FROM $1 AND LOWER(bill_number) = LOWER($2)
            AND deleted_at IS NULL AND ($3::int IS NULL OR id <> $3) LIMIT 1`,
        [companyId ?? null, billNumber, excludeBillId]);
      if (dupe) throw httpErr(409, `Bill ${billNumber} is already recorded in this company — the same supplier invoice cannot be booked twice.`, 'DUPLICATE_BILL');
    }

    let poId = null;
    if (data.po_id != null && data.po_id !== '') {
      poId = Number.parseInt(data.po_id, 10);
      if (!Number.isInteger(poId) || poId < 1) throw httpErr(400, 'po_id must be a purchase order id.');
      const { rows: [po] } = await client.query(
        `SELECT po.id, v.party_id FROM purchase_orders po LEFT JOIN vendors v ON v.id = po.supplier_id
          WHERE po.id = $1 AND po.deleted_at IS NULL AND ($2::int IS NULL OR po.company_id = $2)`,
        [poId, companyId ?? null]);
      if (!po) throw httpErr(404, 'That purchase order does not exist in this company.');
      if (po.party_id && String(po.party_id) !== supplierId) throw httpErr(422, 'That purchase order is for a different supplier.', 'PO_SUPPLIER_MISMATCH');
    }

    return {
      supplier_id: supplierId, party_name: party.name,
      bill_number: billNumber, bill_date: data.bill_date, due_date: dueDate, payment_terms: terms,
      reference: String(data.reference || '').trim().slice(0, 120) || null,
      notes: String(data.notes || '').trim() || null,
      subtotal, tax_amount: taxAmount, cgst, sgst, igst, total_amount: total,
      tds_section: tdsSection, tds_rate: tdsRate, tds_amount: tdsAmount, net_payable: netPayable,
      currency, exchange_rate: exchangeRate, po_id: poId, lines,
    };
  }

  async createBill(data, userId) {
    const companyId = data.company_id ?? null;
    const status = data.status === 'draft' ? 'draft' : 'pending';
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const b = await this._normalize(client, data, companyId);
      const billNumber = b.bill_number || await billRepo.getNextNumber(client);
      const bill = await billRepo.create(client, { ...b, bill_number: billNumber, status, company_id: companyId, created_by: userId });
      for (const l of b.lines) await billRepo.createItem(client, { bill_id: bill.id, ...l });
      await setDocumentCostCentre(client, 'bills', bill.id, companyId, data);   // department (2 Dec 26)
      await setBillCampaign(client, bill.id, companyId, data);   // marketing spend (8 Dec 26)
      await billDepartmentFromPo(client, bill.id, companyId);   // else the PO's department (3 Dec 26)
      await client.query('COMMIT');
      return await this.getBillById(bill.id, companyId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Edit a bill that is not in the ledger yet (draft / pending / rejected). */
  async updateBill(id, data, userId, companyId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await this._lock(client, id, companyId);
      if (!PRE_LEDGER.includes(cur.status)) throw httpErr(409, `A ${cur.status} bill is in the ledger and cannot be edited — raise a debit note to correct it.`, 'NOT_EDITABLE');
      const b = await this._normalize(client, { ...data, bill_number: data.bill_number ?? cur.bill_number }, companyId, { excludeBillId: cur.id });
      const status = data.status === 'draft' ? 'draft' : 'pending';
      await client.query(
        `UPDATE bills SET supplier_id = $1, party_name = $2, bill_number = COALESCE($3, bill_number), bill_date = $4, due_date = $5,
                payment_terms = $6, reference = $7, notes = $8, subtotal = $9, tax_amount = $10, cgst = $11, sgst = $12, igst = $13,
                total_amount = $14, tds_section = $15, tds_rate = $16, tds_amount = $17, net_payable = $18, balance = $18,
                currency = $19, exchange_rate = $20, po_id = $21, status = $22::text,
                approval_status = 'Pending', rejection_reason = CASE WHEN $22::text = 'pending' THEN NULL ELSE rejection_reason END,
                updated_at = NOW()
          WHERE id = $23`,
        [b.supplier_id, b.party_name, b.bill_number, b.bill_date, b.due_date, b.payment_terms, b.reference, b.notes,
         b.subtotal, b.tax_amount, b.cgst, b.sgst, b.igst, b.total_amount, b.tds_section, b.tds_rate, b.tds_amount,
         b.net_payable, b.currency, b.exchange_rate, b.po_id, status, cur.id]);
      await client.query(`DELETE FROM bill_items WHERE bill_id = $1`, [cur.id]);
      for (const l of b.lines) await billRepo.createItem(client, { bill_id: cur.id, ...l });
      await setDocumentCostCentre(client, 'bills', cur.id, companyId, data);
      await setBillCampaign(client, cur.id, companyId, data);
      await billDepartmentFromPo(client, cur.id, companyId);
      await client.query('COMMIT');
      return await this.getBillById(cur.id, companyId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async submitBill(id, companyId) {
    const { rows: [b] } = await pool.query(
      `UPDATE bills SET status = 'pending', approval_status = 'Pending', rejection_reason = NULL, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) AND LOWER(status) IN ('draft', 'rejected')
        RETURNING id`, [id, companyId ?? null]);
    if (!b) throw httpErr(409, 'Only a draft or rejected bill can be submitted for approval.', 'NOT_SUBMITTABLE');
    return this.getBillById(b.id, companyId);
  }

  async deleteBill(id, companyId) {
    const { rows: [b] } = await pool.query(
      `UPDATE bills SET deleted_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) AND LOWER(status) IN ('draft', 'pending', 'rejected')
        RETURNING *`, [id, companyId ?? null]);
    if (!b) throw httpErr(409, 'Only a bill that is not in the ledger yet (draft, pending or rejected) can be deleted.', 'NOT_DELETABLE');
    return b;
  }

  async rejectBill(id, userId, reason, companyId) {
    const why = String(reason || '').trim();
    if (!why) throw httpErr(400, 'Give the reason for rejecting the bill — the person who fixes it needs it.', 'REASON_REQUIRED');
    const { rows: [b] } = await pool.query(
      `UPDATE bills SET status = 'rejected', approval_status = 'Rejected', rejection_reason = $3, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) AND LOWER(status) = 'pending'
        RETURNING id`, [id, companyId ?? null, why.slice(0, 1000)]);
    if (!b) throw httpErr(409, 'Only a bill awaiting approval can be rejected.', 'NOT_PENDING');
    return this.getBillById(b.id, companyId);
  }

  async _lock(client, id, companyId) {
    if (!/^\d+$/.test(String(id))) throw httpErr(404, 'Bill not found');
    const { rows: [b] } = await client.query(
      `SELECT * FROM bills WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [id, companyId ?? null]);
    if (!b) throw httpErr(404, 'Bill not found');
    b.status = String(b.status || '').toLowerCase();
    return b;
  }

  /**
   * Approve a pending bill and post it: Dr expense (or stock for an all-stock
   * PO) + input GST by head / Cr TDS payable / Cr Accounts Payable (net).
   * The posting is part of the approval — if it cannot post, nothing changes.
   */
  async approveBill(id, userId, accountData = {}) {
    const companyId = accountData.companyId ?? null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await this._lock(client, id, companyId);
      if (cur.status !== 'pending') throw httpErr(409, `Only a bill awaiting approval can be approved (this one is ${cur.status}).`, 'NOT_PENDING');
      if (cur.created_by != null && userId != null && String(cur.created_by) === String(userId)) {
        throw httpErr(403, 'You recorded this bill, so another finance approver must approve it.', 'SELF_APPROVAL_BLOCKED');
      }
      const bill = await billRepo.approve(client, cur.id, userId);
      const je = await this._postBill(client, bill, userId, accountData);
      await billRepo.linkJournalEntry(client, bill.id, je.id);
      await client.query('COMMIT');
      return await this.getBillById(bill.id, companyId);
    } catch (error) {
      await client.query('ROLLBACK');
      if (!error.status && /chart of accounts|period|locked|balanced|account/i.test(error.message)) error.status = 422;
      throw error;
    } finally {
      client.release();
    }
  }

  async _postBill(client, bill, userId, accountData) {
    const cid = bill.company_id;
    const stockBill = !accountData.expense_account_id && bill.po_id != null && await this._poIsStock(client, bill.po_id);
    const expId = accountData.expense_account_id
      || (stockBill
        ? await this._findDefaultAccount(client, cid, ['1030', '1003'])   // Raw Material Inventory
        : await this._findDefaultAccount(client, cid, ['5100', '5023'])); // Operating Expenses
    const ap = accountData.accounts_payable_id ? { id: accountData.accounts_payable_id } : await resolvePayable(client, cid);
    if (!expId) throw httpErr(422, 'The expense account (5100 / 5023) is missing from the chart of accounts.');

    const taxAmount = r2(bill.tax_amount);
    const heads = [['cgst', '1020', 'Input CGST'], ['sgst', '1021', 'Input SGST'], ['igst', '1022', 'Input IGST']]
      .map(([col, code, label]) => ({ amount: r2(bill[col]), code, label })).filter(h => h.amount > 0);
    const headTotal = r2(heads.reduce((s, h) => s + h.amount, 0));
    const taxLines = [];
    if (taxAmount > 0) {
      if (accountData.tax_account_id) taxLines.push({ id: accountData.tax_account_id, amount: taxAmount, label: 'Input GST' });
      else if (headTotal > 0 && Math.abs(headTotal - taxAmount) < 0.01) {
        for (const h of heads) taxLines.push({ id: await this._findDefaultAccount(client, cid, [h.code]), amount: h.amount, label: h.label });
      } else {
        // Heads not split (old / 3-way-match bills): book it as IGST credit rather than drop it.
        taxLines.push({ id: await this._findDefaultAccount(client, cid, ['1022']), amount: taxAmount, label: 'Input GST' });
      }
      if (!taxLines.every(t => t.id)) throw httpErr(422, 'Input GST accounts (1020/1021/1022) are missing from the chart of accounts.');
    }

    const tdsAmount = r2(bill.tds_amount);
    let tdsId = null;
    if (tdsAmount > 0) {
      const bySection = { '194C': '2020', '194J': '2021', '194I': '2022', '194Q': '2023' };
      const sec = String(bill.tds_section || '').toUpperCase().replace(/\s.*/, '');
      tdsId = await this._findDefaultAccount(client, cid, [bySection[sec], '2024', '2003'].filter(Boolean));
      if (!tdsId) throw httpErr(422, 'A TDS payable account (2020–2024 / 2003) is missing from the chart of accounts.');
    }
    const net = r2(bill.total_amount) - tdsAmount;

    const entry = await journalRepo.createEntry(client, {
      entry_number: await journalRepo.getNextEntryNumber(client),
      entry_date: bill.bill_date, entry_type: 'Bill', reference_type: 'bill', reference_id: bill.id,
      description: `Bill ${bill.bill_number}${bill.party_name ? ` — ${bill.party_name}` : ''}`,
      created_by: userId, company_id: cid,
    });
    const line = (account_id, debit, credit, description) =>
      journalRepo.createLine(client, { journal_entry_id: entry.id, account_id, description, debit, credit, company_id: cid });
    await line(expId, r2(bill.subtotal), 0, `Bill ${bill.bill_number}`);
    for (const t of taxLines) await line(t.id, t.amount, 0, `${t.label} on Bill ${bill.bill_number}`);
    if (tdsAmount > 0) await line(tdsId, 0, tdsAmount, `TDS ${bill.tds_section || ''} on Bill ${bill.bill_number}`);
    await line(ap.id, 0, r2(net), `Bill ${bill.bill_number}`);
    const posted = await journalRepo.postEntry(client, entry.id);
    if (tdsAmount > 0) await this._recordTds(client, bill, tdsAmount);
    return posted;
  }

  /** The deduction goes to the TDS register (quarterly return / Form 16A). */
  async _recordTds(client, bill, tdsAmount) {
    // tds_transactions.party_id is INTEGER — the deductee is matched on the
    // supplier's vendor, then PAN, else created (1 Dec 26 fix kept).
    const billDate = bill.bill_date instanceof Date ? bill.bill_date.toLocaleDateString('en-CA') : String(bill.bill_date).slice(0, 10);
    const section = String(bill.tds_section || '194C').toUpperCase();
    const { rows: [vendor] } = await client.query(
      `SELECT id, COALESCE(vendor_name, name) AS name, pan FROM vendors WHERE party_id = $1 AND company_id = $2 LIMIT 1`,
      [bill.supplier_id, bill.company_id]);
    let { rows: [deductee] } = await client.query(
      `SELECT id FROM tds_deductees
        WHERE company_id = $1 AND deleted_at IS NULL AND section = $2
          AND (($3::int IS NOT NULL AND vendor_id = $3) OR ($4::text IS NOT NULL AND pan = $4))
        ORDER BY is_active DESC, id LIMIT 1`,
      [bill.company_id, section, vendor?.id ?? null, vendor?.pan || null]);
    if (!deductee) {
      ({ rows: [deductee] } = await client.query(
        `INSERT INTO tds_deductees (company_id, vendor_id, party_name, pan, deductee_type, section, threshold_limit, rate_with_pan, rate_without_pan)
         VALUES ($1, $2, $3, $4, 'company', $5, 0, $6, 20) RETURNING id`,
        [bill.company_id, vendor?.id ?? null, vendor?.name || bill.party_name || 'Supplier', vendor?.pan || null, section, Number(bill.tds_rate) || 0]));
    }
    const m = Number(billDate.slice(5, 7)); const y = Number(billDate.slice(0, 4));
    const fyStart = m >= 4 ? y : y - 1;
    await client.query(
      `INSERT INTO tds_transactions
         (company_id, bill_id, deductee_id, section, tds_rate, payment_amount, tds_amount,
          surcharge, education_cess, total_tds, payment_date, quarter, financial_year, deposited)
       SELECT $1, $2, $3, $4, $5, $6, $7, 0, 0, $7, $8, $9, $10, false
        WHERE NOT EXISTS (SELECT 1 FROM tds_transactions WHERE bill_id = $2 AND company_id = $1)`,
      [bill.company_id, bill.id, deductee.id, section, Number(bill.tds_rate) || 0,
       Number(bill.subtotal) || Number(bill.total_amount) || 0, tdsAmount, billDate,
       m <= 3 ? 'Q4' : m <= 6 ? 'Q1' : m <= 9 ? 'Q2' : 'Q3', `${fyStart}-${fyStart + 1}`]);
  }

  async getBills(filters) {
    return await billRepo.findAll(filters);
  }

  /** One bill with its lines, payments and debit notes — own company only. */
  async getBillById(id, companyId = null) {
    if (!/^\d+$/.test(String(id))) return null;
    const bill = await billRepo.findById(id, companyId);
    if (!bill) return null;
    bill.items = await billRepo.getItems(id);
    const { rows: payments } = await pool.query(
      `SELECT p.id, p.payment_number, p.payment_date, p.payment_method, p.reference_number, a.allocated_amount
         FROM payment_allocations a JOIN payments p ON p.id = a.payment_id
        WHERE a.bill_id = $1 AND p.deleted_at IS NULL ORDER BY p.payment_date, p.id`, [id]);
    const { rows: debitNotes } = await pool.query(
      `SELECT id, debit_note_number, debit_note_date, status, total_amount, bill_adjusted
         FROM debit_notes WHERE original_bill_id = $1 AND deleted_at IS NULL ORDER BY debit_note_date, id`, [id]);
    bill.payments = payments;
    bill.debit_notes = debitNotes;
    return bill;
  }

  async getDueSoonBills(days = 7, companyId = null) {
    return await billRepo.getDueSoon(days, companyId);
  }

  // `codes` is a PREFERENCE list: the first code that exists wins.
  async _findDefaultAccount(client, companyId, codes) {
    const { rows } = await client.query(
      `SELECT id FROM chart_of_accounts
       WHERE code = ANY($1::text[])
         AND (company_id = $2 OR company_id IS NULL)
         AND is_active = true
       ORDER BY array_position($1::text[], code::text), company_id DESC NULLS LAST LIMIT 1`,
      [codes, companyId ?? null]
    );
    return rows[0]?.id ?? null;
  }

  // A PO is a stock purchase when every line is an inventory item.
  async _poIsStock(client, poId) {
    const { rows: [r] } = await client.query(
      `SELECT COUNT(*)::int AS n, COUNT(ii.id)::int AS stock
         FROM purchase_order_items poi
         LEFT JOIN inventory_items ii ON ii.id = poi.item_id
        WHERE poi.po_id = $1`, [poId]);
    return r.n > 0 && r.n === r.stock;
  }
}

const METHODS = { 'bank transfer': 'Bank Transfer', bank_transfer: 'Bank Transfer', neft: 'NEFT', rtgs: 'RTGS', imps: 'IMPS', cheque: 'Cheque', upi: 'UPI', cash: 'Cash' };

class PaymentService {
  /**
   * Pay a supplier. Either `allocations` [{ bill_id, amount }] or, with only a
   * `supplier_id`, the amount is applied to that supplier's open approved bills
   * oldest-due first. Every bill must be this company's, approved and open;
   * no bill can be paid more than its balance.
   */
  async createPayment(data, userId) {
    const companyId = data.company_id ?? null;
    const amount = r2(data.amount);
    if (!(amount > 0)) throw httpErr(422, 'Enter the amount paid.', 'AMOUNT_REQUIRED');
    if (!isDate(data.payment_date)) throw httpErr(422, 'Enter the payment date.', 'DATE_REQUIRED');
    const today = new Date().toLocaleDateString('en-CA');
    if (data.payment_date > today) throw httpErr(422, 'A payment cannot be dated in the future — use a post-dated cheque (Payments → PDC) instead.', 'FUTURE_DATE');
    const method = METHODS[String(data.payment_method || '').toLowerCase()] || null;
    if (!method) throw httpErr(422, 'Choose how the supplier was paid.', 'METHOD_REQUIRED');
    if (method !== 'Cash' && !data.bank_account_id) throw httpErr(422, 'Choose the bank account the payment was made from.', 'BANK_REQUIRED');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const requested = Array.isArray(data.allocations) ? data.allocations.filter(a => a && a.bill_id) : [];
      const supplierId = data.supplier_id || data.party_id || null;
      let plan = [];

      if (requested.length) {
        for (const a of requested) {
          const bill = await this._openBill(client, a.bill_id, companyId);
          const amt = r2(a.amount ?? a.allocated_amount);
          if (!(amt > 0)) throw httpErr(422, `Enter the amount for ${bill.bill_number}.`);
          if (amt > r2(bill.balance) + 0.005) throw httpErr(422, `${bill.bill_number} has only ₹${r2(bill.balance).toLocaleString('en-IN')} left to pay.`, 'OVER_BALANCE');
          plan.push({ bill, amount: amt });
        }
        const suppliers = new Set(plan.map(p => String(p.bill.supplier_id)));
        if (suppliers.size > 1) throw httpErr(422, 'One payment can only pay bills of one supplier.');
        if (Math.abs(plan.reduce((s, p) => s + p.amount, 0) - amount) > 0.005) throw httpErr(422, 'The payment amount must equal what is allocated to the bills.');
      } else {
        if (!supplierId) throw httpErr(422, 'Choose the bill or the supplier being paid.');
        const { rows: open } = await client.query(
          `SELECT * FROM bills WHERE supplier_id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)
              AND LOWER(status) <> ALL($3::text[]) AND balance > 0
            ORDER BY due_date NULLS LAST, bill_date, id FOR UPDATE`,
          [supplierId, companyId ?? null, NOT_OPEN]);
        const due = r2(open.reduce((s, b) => s + Number(b.balance), 0));
        if (!open.length) throw httpErr(422, 'This supplier has no approved bill with a balance to pay.', 'NOTHING_DUE');
        if (amount > due + 0.005) throw httpErr(422, `This supplier is owed ₹${due.toLocaleString('en-IN')} on approved bills — the payment cannot be more.`, 'OVER_BALANCE');
        // Daily Payment Request: only what the super admin approved can be paid,
        // so the oldest-first spread runs over approved amounts only.
        const allowed = await approvedRemaining(client, companyId, 'supplier_bill', open.map(b => b.id));
        const cap = (b) => (allowed ? Math.min(Number(b.balance), allowed.get(String(b.id)) || 0) : Number(b.balance));
        const approvedDue = r2(open.reduce((s, b) => s + cap(b), 0));
        if (allowed && amount > approvedDue + 0.005) {
          throw httpErr(409, approvedDue > 0
            ? `Only ₹${approvedDue.toLocaleString('en-IN')} of this supplier's bills is approved for payment on the daily payment request.`
            : "None of this supplier's bills is approved for payment. Add them to today's payment request (Finance → Daily Payment Request) and get the super admin's approval first.",
            'PAYMENT_NOT_APPROVED');
        }
        let left = amount;
        for (const b of open) {
          if (left <= 0.005) break;
          if (!(cap(b) > 0)) continue;
          const take = r2(Math.min(left, cap(b)));
          plan.push({ bill: b, amount: take });
          left = r2(left - take);
        }
      }

      for (const p of plan) {
        await consumeApproval(client, { companyId, type: 'supplier_bill', sourceId: p.bill.id, amount: p.amount,
          reference: data.reference_number, userId, label: `Bill ${p.bill.bill_number}` });
      }
      const partyId = plan[0].bill.supplier_id;
      const payment = await paymentRepository.create(client, {
        payment_number: await paymentRepository.getNextNumber(client),
        payment_date: data.payment_date, payment_type: 'Supplier', party_id: partyId,
        amount, payment_method: method, reference_number: String(data.reference_number || '').trim() || null,
        notes: String(data.notes || '').trim() || null, created_by: userId, company_id: companyId,
        bank_account_id: data.bank_account_id || null,
      });
      for (const p of plan) {
        await paymentRepository.createAllocation(client, { payment_id: payment.id, bill_id: p.bill.id, allocated_amount: p.amount });
        await billRepo.updatePayment(client, p.bill.id, p.amount);
      }

      const bankLedger = await resolveCashLedger(client, companyId, method === 'Cash' ? null : data.bank_account_id);
      const payable = await resolvePayable(client, companyId);
      const names = plan.map(p => p.bill.bill_number).join(', ');
      const posted = await postTwoLine(client, {
        companyId, date: data.payment_date, entryType: 'Payment', referenceType: 'payment', referenceId: payment.id,
        description: `Payment ${payment.payment_number} — ${plan[0].bill.party_name || 'supplier'} (${names})`,
        debit: payable, credit: bankLedger, amount, userId,
      });
      await paymentRepository.linkJournalEntry(client, payment.id, posted.journal_entry_id);
      if (method !== 'Cash') {
        await recordBankLine(client, {
          bankAccountId: data.bank_account_id, date: data.payment_date, direction: 'Debit', amount,
          reference: payment.reference_number || payment.payment_number, description: `Supplier payment ${payment.payment_number}`,
          journalEntryId: posted.journal_entry_id,
        });
      }
      await client.query('COMMIT');
      return { ...payment, journal_entry_id: posted.journal_entry_id, allocations: plan.map(p => ({ bill_id: p.bill.id, bill_number: p.bill.bill_number, amount: p.amount })) };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async _openBill(client, billId, companyId) {
    if (!/^\d+$/.test(String(billId))) throw httpErr(422, 'Bill not found');
    const { rows: [b] } = await client.query(
      `SELECT * FROM bills WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2) FOR UPDATE`,
      [billId, companyId ?? null]);
    if (!b) throw httpErr(422, 'That bill is not a bill of this company.');
    const st = String(b.status || '').toLowerCase();
    if (['draft', 'pending', 'rejected'].includes(st)) throw httpErr(422, `${b.bill_number} is not approved yet — approve it before paying.`, 'NOT_APPROVED');
    if (NOT_OPEN.includes(st) || !(Number(b.balance) > 0)) throw httpErr(422, `${b.bill_number} has nothing left to pay.`, 'NOTHING_DUE');
    return b;
  }

  async getPayments(filters) {
    return await paymentRepository.findAll(filters);
  }
}

export const billService = new BillService();
export const paymentService = new PaymentService();
