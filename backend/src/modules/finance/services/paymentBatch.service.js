import pool from '../db.js';
import paymentBatchRepo from '../repositories/paymentBatch.repository.js';
import { paymentRepository } from '../repositories/payment.repository.js';
import billRepo from '../repositories/bill.repository.js';
import bankAccountRepo from '../repositories/bankAccount.repository.js';
import journalRepo from '../repositories/journal.repository.js';
import { getPaymentGlMapping } from './paymentGlMapping.service.js';
import { consumeApproval, assertApproved, getSettings as dprSettings } from './dailyPaymentRequest.service.js';
import { vendorPartyId } from '../../procurement/services/vendorIdentity.service.js';
import { BANK_FILE_FORMATS, renderBankFile, sha256Of, toPaise, fromPaise } from './bankFileFormat.js';

/**
 * Lock one batch inside the caller's company for a status transition.
 * Every transition used to read the batch through the pool with no company
 * predicate and no lock: a finance user in another company could approve,
 * reject or PROCESS (i.e. pay) a batch by id; reject and submit had no state
 * check at all (a processed batch could be rejected, or pushed back to
 * pending_approval and processed — paid — a second time); and two concurrent
 * process calls both read 'approved' and both paid. A batch in another company
 * is reported exactly like a missing one.
 */
async function lockBatch(client, batchId, companyId) {
  if (!/^\d+$/.test(String(batchId))) throw httpErr(404, 'Batch not found');
  const { rows } = await client.query(
    `SELECT * FROM payment_batches
      WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)
      FOR UPDATE`,
    [batchId, companyId ?? null]
  );
  if (!rows.length) throw httpErr(404, 'Batch not found');
  return rows[0];
}
const httpErr = (status, message) => Object.assign(new Error(message), { status });

// Active logins in the batch's company, other than its creator, holding
// finance:approve (user-level grant first, else any role grant — the order
// permissionFor() uses). For the self-approval message only.
async function countIndependentApprovers(client, batch) {
  const { rows: [r] } = await client.query(
    `SELECT COUNT(DISTINCT u.id)::int AS n
       FROM users u LEFT JOIN employees e ON e.id = u.employee_id
      WHERE u.is_active = TRUE AND u.id <> $2
        AND COALESCE(e.company_id, u.company_id) = $1
        AND (EXISTS (SELECT 1 FROM permissions p WHERE p.user_id = u.id AND p.module = 'finance' AND p.can_approve)
             OR (NOT EXISTS (SELECT 1 FROM permissions p WHERE p.user_id = u.id AND p.module = 'finance')
                 AND EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
                              WHERE ur.user_id = u.id AND rp.module = 'finance' AND rp.can_approve)))`,
    [batch.company_id, batch.created_by]
  );
  return r?.n ?? 0;
}

const coded = (status, code, message, extra = {}) => Object.assign(httpErr(status, message), { code, ...extra });

// The paying bank account: the batch's company's, active, not deleted — held for
// the transaction so it cannot be deleted or re-assigned meanwhile.
async function assertPayingBank(client, batch) {
  if (batch.company_id == null) {
    throw coded(422, 'BATCH_COMPANY_REQUIRED', 'This batch has no company, so its accounts cannot be resolved');
  }
  if (!batch.bank_account_id) {
    throw coded(422, 'BANK_ACCOUNT_REQUIRED', 'Choose the bank account this batch is paid from before processing');
  }
  const { rows: [bank] } = await client.query(
    `SELECT id FROM bank_accounts WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL AND is_active = true FOR UPDATE`,
    [batch.bank_account_id, batch.company_id]);
  if (!bank) throw coded(422, 'BANK_ACCOUNT_INVALID', 'The batch\'s bank account is not an active bank account of this company');
}

const ACCOUNT_RE = /^\d{9,18}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const VENDOR_BLOCKED = new Set(['inactive', 'blocked', 'blacklisted', 'suspended', 'rejected']);

/**
 * The bank detail a vendor is paid to, from its Finance-verified records in the
 * batch's company (B4-1). The vendor's primary account when it has one: a new
 * unverified primary refuses the line instead of silently paying the older
 * account. With no primary, the single verified account; several is ambiguous.
 * Returns { detail } or { reason }. The reasons never carry an account number.
 */
function chooseVerifiedDetail(details) {
  const verified = details.filter(d => d.finance_verified === true);
  const primaries = details.filter(d => d.is_primary === true);
  if (!verified.length) return { reason: 'No Finance-verified bank detail in this company' };
  if (primaries.length > 1) return { reason: 'More than one primary bank detail' };
  if (primaries.length === 1) {
    return primaries[0].finance_verified === true
      ? { detail: primaries[0] }
      : { reason: 'The primary bank detail is not Finance-verified' };
  }
  if (verified.length > 1) return { reason: 'Several verified bank details and none is primary' };
  return { detail: verified[0] };
}

/**
 * Validate every line against the batch company's vendor and verified bank
 * records and build the beneficiary snapshot. The vendor rows and bank details
 * are held FOR SHARE so verification cannot change under the release.
 */
async function buildBeneficiarySnapshot(client, batch, items) {
  const problems = [];
  const lines = [];
  for (const item of items) {
    const label = item.supplier || item.supplier_name || `Line ${item.id}`;
    const refuse = (reason) => problems.push({ item_id: item.id, supplier: label, reason });
    const paise = toPaise(item.amount);
    if (!paise) { refuse('The amount must be greater than zero, to two decimals'); continue; }
    if (item.payment_id) { refuse('The line already carries a payment'); continue; }
    if (item.company_id != null && Number(item.company_id) !== Number(batch.company_id)) { refuse('The line belongs to another company'); continue; }
    if (!item.supplier_id) { refuse('The line has no supplier'); continue; }
    const { rows: [vendor] } = await client.query(
      `SELECT * FROM vendors WHERE id = $1 AND company_id = $2 AND deleted_at IS NULL FOR SHARE`,
      [item.supplier_id, batch.company_id]);
    if (!vendor) { refuse('The supplier is not a vendor of this company'); continue; }
    if ([vendor.status, vendor.classification].some(s => VENDOR_BLOCKED.has(String(s ?? '').toLowerCase()))) {
      refuse('The vendor is inactive or blocked'); continue;
    }
    const { rows: details } = await client.query(
      `SELECT * FROM vendor_bank_details WHERE vendor_id = $1 AND company_id = $2 ORDER BY id FOR SHARE`,
      [vendor.id, batch.company_id]);
    const { detail, reason } = chooseVerifiedDetail(details);
    if (!detail) { refuse(reason); continue; }
    const account = String(detail.account_number ?? '').trim();
    const ifsc = String(detail.ifsc ?? '').trim().toUpperCase();
    if (!ACCOUNT_RE.test(account)) { refuse('The verified account number is not 9 to 18 digits'); continue; }
    if (!IFSC_RE.test(ifsc)) { refuse('The verified IFSC is not valid'); continue; }
    lines.push({
      item_id: item.id,
      supplier_id: vendor.id,
      beneficiary_name: vendor.vendor_name || vendor.name,
      vendor_bank_detail_id: detail.id,
      finance_verified_by: detail.finance_verified_by ?? null,
      finance_verified_at: detail.finance_verified_at ?? null,
      bank_name: detail.bank_name ?? null,
      account_number: account,
      ifsc,
      amount: fromPaise(paise),
      payment_method: item.payment_method || null,
      bill_id: item.bill_id ?? null,
      bill_ref: item.bill_ref ?? null,
    });
  }
  return { problems, lines };
}

const fileMeta = (f) => ({
  format: f.format, file_name: f.file_name, sha256: f.sha256, line_count: f.line_count,
  total_amount: f.total_amount, released_at: f.released_at, released_by: f.released_by,
});

// Written on the caller's transaction, so the event and what it records stand or
// fall together. Metadata only: never an account number.
async function auditBankFile(client, action, batch, file, ctx) {
  await client.query(
    `INSERT INTO audit_logs (user_id, module_name, action_type, reference_id, reference_type, new_data_json, ip_address, user_agent, company_id)
     VALUES ($1, 'finance', $2, $3, 'payment_batch', $4, $5, $6, $7)`,
    [ctx.userId, action, String(batch.id),
     JSON.stringify({ batch_number: batch.batch_number, format: file.format, file_name: file.file_name, sha256: file.sha256, line_count: file.line_count, total_amount: file.total_amount }),
     ctx.ip ?? null, ctx.userAgent ?? null, batch.company_id]);
}

/**
 * Processing pays what was released, exactly (B4-4): the stored bytes match their
 * hash and their snapshot, and the snapshot's lines are this batch's lines, id
 * for id and amount for amount, with the batch's count and total.
 */
async function assertReleasedFileMatches(client, batch, items) {
  const { rows: [file] } = await client.query(`SELECT * FROM payment_batch_files WHERE batch_id = $1`, [batch.id]);
  if (!file) throw coded(422, 'FILE_NOT_RELEASED', 'Release the bank file before processing this batch');
  const problems = [];
  if (Number(file.company_id) !== Number(batch.company_id)) problems.push('The file belongs to another company');
  if (sha256Of(file.content) !== file.sha256) problems.push('The stored file does not match its SHA-256');
  const lines = Array.isArray(file.beneficiaries) ? file.beneficiaries : [];
  if (renderBankFile(batch.batch_number, file.format, lines) !== file.content) problems.push('The stored file does not match its beneficiary snapshot');
  if (file.line_count !== items.length || lines.length !== items.length) {
    problems.push(`The file has ${file.line_count} line(s); the batch has ${items.length}`);
  }
  const lineTotal = items.reduce((s, i) => s + (toPaise(i.amount) ?? NaN), 0);
  if (toPaise(file.total_amount) !== lineTotal || toPaise(batch.total_amount) !== lineTotal) {
    problems.push(`The file total ${file.total_amount} and batch total ${batch.total_amount} must equal the batch lines`);
  }
  const byId = new Map(lines.map(l => [Number(l.item_id), l]));
  for (const item of items) {
    const l = byId.get(Number(item.id));
    if (!l) problems.push(`Batch line ${item.id} is not in the released file`);
    else if (toPaise(l.amount) !== toPaise(item.amount) || Number(l.supplier_id) !== Number(item.supplier_id)) {
      problems.push(`Batch line ${item.id} differs from the released file`);
    }
  }
  if (problems.length) {
    throw coded(409, 'FILE_BATCH_MISMATCH', `Processing refused: the released bank file does not match this batch (${problems.join('; ')})`, { problems });
  }
}

// Statuses in which a batch still holds its lines open against their bills.
const OPEN_BATCH = ['draft', 'pending_approval', 'approved'];
const METHODS = new Set(['neft', 'rtgs', 'imps', 'upi', 'cheque', 'cash']);

/**
 * The payees a batch can pay: this company's vendors (payment_batch_items.
 * supplier_id is a vendors.id — the release looks up vendor_bank_details by it
 * and processing maps it to a party through vendors.party_id). The screen used
 * to offer /finance/parties, whose ids are uuids, so every line failed to save
 * ("invalid input syntax for type integer") and no batch could be created.
 * Each row says whether the vendor has a Finance-verified bank detail (needed
 * to release the bank file) and what it is owed on open bills.
 */
export async function listPayees(companyId) {
  const { rows } = await pool.query(
    `SELECT v.id, v.vendor_name AS name, v.status, v.party_id,
            EXISTS (SELECT 1 FROM vendor_bank_details d
                     WHERE d.vendor_id = v.id AND d.company_id = v.company_id
                       AND d.finance_verified = true) AS bank_verified,
            COALESCE((SELECT SUM(COALESCE(b.balance, b.total_amount - COALESCE(b.paid_amount, 0)))
                        FROM bills b
                       WHERE b.supplier_id = v.party_id AND b.company_id = v.company_id
                         AND b.deleted_at IS NULL
                         AND lower(COALESCE(b.status, '')) NOT IN ('paid', 'cancelled', 'void', 'draft', 'pending', 'rejected')), 0) AS outstanding
       FROM vendors v
      WHERE v.deleted_at IS NULL AND ($1::int IS NULL OR v.company_id = $1)
        AND lower(COALESCE(v.status, 'active')) NOT IN ('inactive', 'blocked', 'blacklisted', 'suspended', 'rejected')
      ORDER BY v.vendor_name`,
    [companyId ?? null]);
  return rows.map(r => ({ ...r, outstanding: parseFloat(r.outstanding) }));
}

/**
 * A vendor's open bills, each with what is still free to put in a batch: the
 * bill balance less what other open batches already hold against it.
 * `exceptBatchId` leaves out the batch being edited.
 */
export async function listPayeeBills(companyId, vendorId, exceptBatchId = null, executor = pool) {
  if (!/^\d+$/.test(String(vendorId ?? ''))) return [];
  const { rows } = await executor.query(
    `SELECT b.id, b.bill_number, b.bill_date, b.due_date, b.total_amount,
            COALESCE(b.balance, b.total_amount - COALESCE(b.paid_amount, 0)) AS balance,
            COALESCE((SELECT SUM(i.amount) FROM payment_batch_items i
                        JOIN payment_batches pb ON pb.id = i.batch_id
                       WHERE i.bill_id = b.id AND i.payment_id IS NULL
                         AND pb.status = ANY($3::text[])
                         AND ($4::int IS NULL OR pb.id <> $4)), 0) AS in_other_batches
       FROM bills b
       JOIN vendors v ON v.party_id = b.supplier_id AND v.company_id = b.company_id
      WHERE v.id = $2 AND ($1::int IS NULL OR b.company_id = $1) AND b.deleted_at IS NULL
        AND lower(COALESCE(b.status, '')) NOT IN ('paid', 'cancelled', 'void', 'draft', 'pending', 'rejected')
      ORDER BY b.due_date NULLS LAST, b.bill_number`,
    [companyId ?? null, vendorId, OPEN_BATCH, exceptBatchId]);
  return rows.map(r => {
    const balance = parseFloat(r.balance) || 0;
    const held = parseFloat(r.in_other_batches) || 0;
    return { ...r, balance, in_other_batches: held, available: Math.max(0, +(balance - held).toFixed(2)) };
  });
}

/**
 * Validate a batch before it is written (01 Dec 26). Nothing was checked: the
 * bank account could be another company's or inactive, a line could name any
 * id, an amount could exceed the bill, and the same bill could sit in two
 * batches — both then paid it. Returns the cleaned lines with names resolved
 * from the vendor master. Throws 422 with every problem listed.
 */
async function validateBatchInput(client, data, companyId, exceptBatchId = null) {
  const problems = [];
  const bankId = data.bank_account_id;
  if (!/^\d+$/.test(String(bankId ?? ''))) problems.push('Choose the bank account this batch is paid from');
  else {
    const { rows: [bank] } = await client.query(
      `SELECT id FROM bank_accounts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)
          AND deleted_at IS NULL AND is_active = true`, [bankId, companyId ?? null]);
    if (!bank) problems.push('The bank account is not an active bank account of this company');
  }
  if (data.batch_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(data.batch_date))) problems.push('Payment date must be YYYY-MM-DD');

  const items = Array.isArray(data.items) ? data.items : [];
  // An empty batch is allowed: it moves no money (processing marks it
  // processed and posts nothing). The screen always sends at least one line.
  const lines = [];
  const billUse = new Map();
  // Daily Payment Request: a batch pays only bills the super admin approved.
  const approvalRequired = companyId == null || (await dprSettings(companyId, client)).required;
  for (const [n, item] of items.entries()) {
    const at = `Line ${n + 1}`;
    const amount = Math.round(parseFloat(item.amount) * 100) / 100;
    if (!(amount > 0)) { problems.push(`${at}: the amount must be greater than zero`); continue; }
    const method = String(item.method || item.payment_method || data.payment_method_default || 'neft').toLowerCase();
    if (!METHODS.has(method)) { problems.push(`${at}: unknown payment method "${method}"`); continue; }
    if (method === 'rtgs' && amount < 200000) problems.push(`${at}: RTGS needs at least ₹2,00,000`);
    if (method === 'imps' && amount > 500000) problems.push(`${at}: IMPS allows at most ₹5,00,000`);

    const vendorId = item.supplier_id;
    if (!/^\d+$/.test(String(vendorId ?? ''))) { problems.push(`${at}: choose a supplier from the vendor list`); continue; }
    const { rows: [vendor] } = await client.query(
      `SELECT id, vendor_name FROM vendors WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`,
      [vendorId, companyId ?? null]);
    if (!vendor) { problems.push(`${at}: the supplier is not a vendor of this company`); continue; }

    let billRef = null;
    const billId = item.bill_id ? String(item.bill_id) : null;
    if (!billId && approvalRequired) {
      problems.push(`${at}: choose the bill being paid — only bills approved on the daily payment request can be paid`);
      continue;
    }
    if (billId) {
      const bills = await listPayeeBills(companyId, vendor.id, exceptBatchId, client);
      const bill = bills.find(b => String(b.id) === billId);
      if (!bill) { problems.push(`${at}: bill is not an open bill of ${vendor.vendor_name}`); continue; }
      const used = (billUse.get(billId) || 0) + amount;
      billUse.set(billId, used);
      if (used > bill.available + 0.005) {
        problems.push(`${at}: ${bill.bill_number} has ₹${bill.available.toFixed(2)} left to pay` +
          (bill.in_other_batches > 0 ? ` (₹${bill.in_other_batches.toFixed(2)} is already in another open batch)` : ''));
        continue;
      }
      billRef = bill.bill_number;
      if (approvalRequired) {
        try {
          await assertApproved(client, { companyId, type: 'supplier_bill', sourceId: billId, amount: used, label: `${at}: ${bill.bill_number}` });
        } catch (e) {
          if (e.code && String(e.code).startsWith('PAYMENT_')) { problems.push(e.message); continue; }
          throw e;
        }
      }
    }
    lines.push({
      supplier_id: vendor.id, supplier_name: vendor.vendor_name,
      bill_id: billId ? Number(billId) : null, bill_ref: billRef,
      amount, payment_method: method,
      reference_number: (item.reference || item.reference_number || '').toString().trim() || null,
      notes: (item.notes || '').toString().trim() || null,
    });
  }
  if (problems.length) {
    throw Object.assign(httpErr(422, `The batch cannot be saved: ${problems.join('; ')}`), { code: 'BATCH_INVALID', problems });
  }
  return lines;
}

async function writeLines(client, batchId, companyId, lines) {
  for (const line of lines) {
    await paymentBatchRepo.addItem(client, { batch_id: batchId, company_id: companyId ?? null, ...line });
  }
}

class PaymentBatchService {
  async createBatch(data, userId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lines = await validateBatchInput(client, data, data.company_id);

      // The number is always assigned here (the screen's "Batch Reference" is a preview).
      const batchNumber = await paymentBatchRepo.getNextBatchNumber(client);
      const batch = await paymentBatchRepo.create({
        ...data,
        batch_number: batchNumber,
        created_by: userId,
        // addItem() counts and totals each line; the header starts at zero
        // (create() would otherwise pre-count items.length and double it).
        items: undefined,
        payment_count: 0,
        status: 'draft',
      }, client);
      await writeLines(client, batch.id, data.company_id, lines);

      // If submitted directly (not draft), update status
      if (data.status === 'pending_approval') {
        await client.query(
          `UPDATE payment_batches SET status = 'pending_approval', updated_at = NOW() WHERE id = $1`,
          [batch.id]
        );
      }

      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batch.id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Edit a draft or rejected batch: header and every line are replaced (01 Dec
   * 26 — a saved draft could not be changed at all, and a rejected batch could
   * only be resubmitted exactly as it was). Only the maker's statuses: once
   * submitted the batch is frozen for the checker. `submit` sends it on.
   */
  async updateBatch(batchId, data, companyId, { submit = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await lockBatch(client, batchId, companyId);
      if (!['draft', 'rejected'].includes(batch.status)) {
        throw httpErr(409, `Batch is ${batch.status.replace('_', ' ')}; only a draft or rejected batch can be edited`);
      }
      const lines = await validateBatchInput(client, data, batch.company_id, batch.id);
      await client.query(`DELETE FROM payment_batch_items WHERE batch_id = $1`, [batch.id]);
      await client.query(
        `UPDATE payment_batches
            SET batch_date = COALESCE($2::date, batch_date), bank_account_id = $3::int,
                payment_mode = $4::varchar, notes = $5::text, total_amount = 0, payment_count = 0,
                status = $6::varchar,
                rejection_reason = CASE WHEN $6::varchar = 'pending_approval' THEN NULL ELSE rejection_reason END,
                updated_at = NOW()
          WHERE id = $1`,
        [batch.id, data.batch_date || null, data.bank_account_id,
         String(data.payment_method_default || batch.payment_mode || 'neft').toLowerCase(),
         (data.notes || '').toString().trim() || null,
         submit ? 'pending_approval' : batch.status]);
      await writeLines(client, batch.id, batch.company_id, lines);
      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batch.id);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // Delete a draft or rejected batch. Nothing has been paid or released for
  // either (release needs 'approved'), so the rows simply go.
  async deleteBatch(batchId, companyId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await lockBatch(client, batchId, companyId);
      if (!['draft', 'rejected'].includes(batch.status)) {
        throw httpErr(409, `Batch is ${batch.status.replace('_', ' ')}; only a draft or rejected batch can be deleted`);
      }
      await client.query(`DELETE FROM payment_batch_items WHERE batch_id = $1`, [batch.id]);
      await client.query(`DELETE FROM payment_batches WHERE id = $1`, [batch.id]);
      await client.query('COMMIT');
      return { deleted: true, id: batch.id, batch_number: batch.batch_number };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async submitForApproval(batchId, companyId = null) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await lockBatch(client, batchId, companyId);
      // A draft, or a rejected batch being resubmitted. Never an approved or
      // processed one — that re-opened a paid batch for payment.
      if (!['draft', 'rejected'].includes(batch.status)) {
        throw httpErr(409, `Batch is ${batch.status}; only draft or rejected batches can be submitted`);
      }
      await paymentBatchRepo.updateStatus(client, batchId, 'pending_approval');
      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batchId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async approveBatch(batchId, userId, companyId = null) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const batch = await lockBatch(client, batchId, companyId);
      if (batch.status !== 'pending_approval') {
        throw httpErr(409, 'Batch is not awaiting approval');
      }
      // Policy (2026-10-20): maker ≠ checker. created_by and the actor are both
      // users.id taken from the database row and the authenticated session.
      // Thrown before any write, so the batch stays pending_approval, nothing
      // is paid and no approval is recorded.
      if (batch.created_by != null && String(batch.created_by) === String(userId)) {
        const others = await countIndependentApprovers(client, batch);
        throw Object.assign(httpErr(403, others > 0
          ? `You created this batch, so you cannot approve it. It stays pending for another finance approver (${others} eligible in your company).`
          : 'You created this batch, so you cannot approve it, and no other user in your company holds finance approval. '
            + 'It stays pending until an administrator grants finance:approve to a second user.'),
        { code: 'SELF_APPROVAL_BLOCKED', eligible_alternates: others });
      }

      await paymentBatchRepo.updateStatus(client, batchId, 'approved', userId);
      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batchId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectBatch(batchId, userId, reason = '', companyId = null) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await lockBatch(client, batchId, companyId);
      if (batch.status !== 'pending_approval') {
        throw httpErr(409, 'Batch is not awaiting approval');
      }
      await paymentBatchRepo.updateStatus(client, batchId, 'rejected', userId);
      if (reason) {
        await client.query(
          `UPDATE payment_batches SET rejection_reason = $1 WHERE id = $2`,
          [reason, batchId]
        );
      }
      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batchId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Process (pay) an approved batch — PC-02b-0 B-02 (04 Nov 26).
   *
   * ONE transaction holds every write: the payments, the bill allocations and
   * bill balances, a balanced Dr Accounts Payable / Cr Bank journal per payment
   * (through journalRepo.postEntry, so the posting guards apply: balanced lines,
   * usable accounts, lock date, open period), the bank transaction (linked to
   * its journal, and referenced by the payment number) and the processed status. Any refusal or error rolls all of it
   * back and the batch stays approved.
   *
   * The accounts are NEVER taken from the request (they used to be: the Payments
   * screen sent none, so processing wrote payments and bank debits with no
   * journal at all). They come from the company's Finance-approved payment
   * mapping (paymentGlMapping.service.js) for the batch's own bank account,
   * which must belong to the batch's company and be active.
   *
   * Idempotent: the batch row is locked; a second or concurrent call finds it
   * processed (409) and writes nothing; a line already carrying a payment is
   * refused rather than paid again.
   */
  async processBatch(batchId, companyId = null) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Locked: a second concurrent call waits here, then sees 'processed'.
      const batch = await lockBatch(client, batchId, companyId);
      if (batch.status !== 'approved') {
        throw httpErr(409, 'Batch must be approved before processing');
      }
      await assertPayingBank(client, batch);
      const mapping = await getPaymentGlMapping(batch.company_id, client);
      const bankLedger = mapping.bankLedgers?.[String(batch.bank_account_id)];
      if (mapping.status !== 'approved' || !mapping.payable || !bankLedger) {
        const problems = mapping.status === 'approved'
          ? ['The batch\'s bank account has no approved ledger account in the payment mapping']
          : mapping.problems;
        throw Object.assign(httpErr(422, `Processing refused: Finance has not approved the accounts for this payment (${problems.join('; ')})`),
          { code: 'PAYMENT_GL_MAPPING_REQUIRED', problems });
      }

      // An empty batch moves no money and posts nothing; it is marked processed as before.
      const items = await paymentBatchRepo.getItems(batchId, client);
      for (const item of items) {
        if (item.payment_id) {
          throw Object.assign(httpErr(409, 'A line of this batch already carries a payment; it is not paid again'), { code: 'LINE_ALREADY_PAID' });
        }
        if (!(parseFloat(item.amount) > 0)) {
          throw Object.assign(httpErr(422, 'Every payment line needs an amount greater than zero'), { code: 'LINE_AMOUNT_INVALID' });
        }
      }

      await assertReleasedFileMatches(client, batch, items);

      const paymentDate = batch.batch_date || new Date().toISOString().split('T')[0];
      // Daily Payment Request: every line uses its bill's approval (checked
      // again here — an approval may have been revoked or used since saving).
      const approvalRequired = batch.company_id == null || (await dprSettings(batch.company_id, client)).required;
      for (const item of items) {
        if (!item.bill_id) {
          if (approvalRequired) {
            throw Object.assign(httpErr(409, `Processing refused: a line to ${item.supplier_name || 'a supplier'} names no bill — only bills approved on the daily payment request can be paid`), { code: 'PAYMENT_NOT_APPROVED' });
          }
          continue;
        }
        await consumeApproval(client, { companyId: batch.company_id, type: 'supplier_bill', sourceId: item.bill_id, amount: item.amount,
          reference: batch.batch_number, userId: batch.approved_by ?? null, label: `${item.bill_ref || 'Bill'} (${item.supplier_name || 'supplier'})` });
      }
      for (const item of items) {
        const paymentNumber = await paymentRepository.getNextNumber(client);
        // payment_batch_items.supplier_id is a vendors.id integer; payments.party_id
        // is a parties.id uuid. The bridge is vendors.party_id — the deterministic
        // key, resolved and bound by procurement's vendorIdentity service. (The
        // name-match fallback this replaced had no company predicate, on the path
        // that MOVES MONEY.)
        let resolvedPartyId = null;
        if (item.supplier_id) {
          resolvedPartyId = await vendorPartyId(client, item.supplier_id);
        }
        const payment = await paymentRepository.create(client, {
          payment_number: paymentNumber,
          payment_date: paymentDate,
          payment_type: 'Supplier',
          party_id: resolvedPartyId,
          amount: item.amount,
          payment_method: item.payment_method || item.method,
          reference_number: item.reference_number,
          notes: item.notes,
          company_id: batch.company_id,
          created_by: batch.created_by,
        });

        if (item.bill_id) {
          await paymentRepository.createAllocation(client, {
            payment_id: payment.id,
            bill_id: item.bill_id,
            allocated_amount: item.amount,
          });
          await billRepo.updatePayment(client, item.bill_id, item.amount);
        }

        // Dr Accounts Payable / Cr Bank — the mapping's accounts, posted through
        // the posting guards; a refusal (locked or closed period, unusable
        // account) rolls the whole batch back.
        let journalEntry;
        try {
          journalEntry = await journalRepo.createEntry(client, {
            entry_number: await journalRepo.getNextEntryNumber(client),
            entry_date: paymentDate,
            entry_type: 'Payment',
            reference_type: 'payment',
            reference_id: payment.id,
            description: `Payment Batch ${batch.batch_number} — ${item.supplier || item.supplier_name || ''}`,
            company_id: batch.company_id,
            created_by: batch.created_by,
          });
          await journalRepo.createLine(client, {
            journal_entry_id: journalEntry.id, account_id: mapping.payable.id,
            description: `Payment ${paymentNumber}`, debit: item.amount, credit: 0, company_id: batch.company_id,
          });
          await journalRepo.createLine(client, {
            journal_entry_id: journalEntry.id, account_id: bankLedger.id,
            description: `Payment ${paymentNumber}`, debit: 0, credit: item.amount, company_id: batch.company_id,
          });
          await journalRepo.postEntry(client, journalEntry.id);
        } catch (jeErr) {
          if (jeErr.status && jeErr.status < 500) {
            throw Object.assign(httpErr(422, `Processing refused: the payment journal could not be posted — ${jeErr.message}`),
              { code: 'PAYMENT_JOURNAL_REFUSED', journal_code: jeErr.code });
          }
          throw jeErr;
        }
        await paymentRepository.linkJournalEntry(client, payment.id, journalEntry.id);

        await bankAccountRepo.createTransaction(client, {
          bank_account_id: batch.bank_account_id,
          transaction_date: paymentDate,
          transaction_type: 'Debit',
          amount: item.amount,
          reference_number: paymentNumber,
          description: `Payment to ${item.supplier || item.supplier_name || ''}`,
          // A uuid FK to journal_entries since migration 20261104000004 (B-03).
          journal_entry_id: journalEntry.id,
        });

        await paymentBatchRepo.linkPayment(client, item.id, payment.id);
      }

      await paymentBatchRepo.updateStatus(client, batchId, 'processed');
      await client.query('COMMIT');
      return await paymentBatchRepo.findById(batchId);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getBatches(filters) {
    return paymentBatchRepo.findAll(filters);
  }

  async getBatchById(id, companyId = null) {
    const batch = await paymentBatchRepo.findById(id, companyId);
    if (batch) {
      batch.items = await paymentBatchRepo.getItems(id);
    }
    return batch;
  }

  /**
   * Release the bank file of an approved batch — PC-02b-0 B-04 (04 Nov 26).
   *
   * ONE transaction holds the beneficiary snapshot, the rendered content, its
   * SHA-256, the file row and the audit event: any refusal or error leaves no
   * file and no event. Every line must resolve to a Finance-verified bank detail
   * of the batch's company, or the whole release is refused with every problem
   * listed. A batch releases once; the batch row lock makes a concurrent second
   * call wait and then find the file (409). Void / re-release is B-05.
   */
  async releaseBankFile(batchId, format, companyId, ctx) {
    if (!BANK_FILE_FORMATS.includes(format)) {
      throw coded(400, 'FORMAT_INVALID', `Bank file format must be one of: ${BANK_FILE_FORMATS.join(', ')}`);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await lockBatch(client, batchId, companyId);
      if (batch.status !== 'approved') throw coded(409, 'BATCH_NOT_APPROVED', 'Only an approved batch can release its bank file');
      await assertPayingBank(client, batch);
      const { rows: [existing] } = await client.query(`SELECT id FROM payment_batch_files WHERE batch_id = $1`, [batch.id]);
      if (existing) throw coded(409, 'FILE_ALREADY_RELEASED', 'This batch has already released its bank file; a released file cannot be replaced');

      const items = await paymentBatchRepo.getItems(batch.id, client);
      const { problems, lines } = await buildBeneficiarySnapshot(client, batch, items);
      if (problems.length) {
        throw coded(422, 'BENEFICIARY_INVALID', `Release refused: ${problems.length} line(s) cannot be paid from verified bank details`, { problems });
      }
      const total = lines.reduce((s, l) => s + toPaise(l.amount), 0);
      if (toPaise(batch.total_amount) !== total) {
        throw coded(422, 'BATCH_TOTAL_MISMATCH', `Release refused: the batch total ${batch.total_amount} does not equal its lines (${fromPaise(total)})`);
      }

      const content = renderBankFile(batch.batch_number, format, lines);
      const { rows: [file] } = await client.query(
        `INSERT INTO payment_batch_files
           (batch_id, company_id, format, file_name, content, sha256, line_count, total_amount, beneficiaries, released_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING *`,
        [batch.id, batch.company_id, format, `batch-${batch.batch_number}-${format}.csv`.replace(/[^\w.-]/g, '_'),
         content, sha256Of(content), lines.length, fromPaise(total), JSON.stringify(lines), ctx.userId]);
      await auditBankFile(client, 'BANK_FILE_RELEASED', batch, file, ctx);
      await client.query('COMMIT');
      return fileMeta(file);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * The stored bytes of a released file, after their hash is verified: nothing is
   * ever regenerated. The audit event commits before the bytes are handed over,
   * so a download that cannot be recorded does not happen. A hash failure is
   * itself recorded and serves nothing.
   */
  async downloadBankFile(batchId, format, companyId, ctx) {
    if (!/^\d+$/.test(String(batchId))) throw httpErr(404, 'Batch not found');
    const batch = await paymentBatchRepo.findById(batchId, companyId);
    if (!batch) throw httpErr(404, 'Batch not found');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [file] } = await client.query(
        `SELECT * FROM payment_batch_files WHERE batch_id = $1 AND company_id = $2`, [batch.id, batch.company_id]);
      if (!file) throw coded(409, 'FILE_NOT_RELEASED', 'This batch has no released bank file');
      if (format && format !== file.format) {
        throw coded(409, 'FILE_FORMAT_FIXED', `This batch's bank file was released in the ${file.format} format`);
      }
      if (sha256Of(file.content) !== file.sha256) {
        await auditBankFile(client, 'BANK_FILE_INTEGRITY_FAILED', batch, file, ctx);
        await client.query('COMMIT');
        throw coded(409, 'FILE_INTEGRITY_FAILED', 'The stored bank file does not match its SHA-256, so it was not served');
      }
      await auditBankFile(client, 'BANK_FILE_DOWNLOADED', batch, file, ctx);
      await client.query('COMMIT');
      return { file_name: file.file_name, sha256: file.sha256, bytes: Buffer.from(file.content, 'utf8') };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

export default new PaymentBatchService();
