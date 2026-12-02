/**
 * debitNotes.routes.js — debit notes to suppliers (purchase returns, short
 * supply, quality rejection, price revision). Mounted at /api/v1/finance/debit-notes.
 *
 * 2 Dec 26 (Finance → Payables audit). What was wrong:
 *  • Issue could never work: the entry number came from MAX(id) on
 *    journal_entries, whose id is a UUID — the query threw and the issue
 *    rolled back, every time. Its journal_entry_id column was INTEGER besides.
 *    Posting now goes through journalRepo (balanced, open period, lock date,
 *    company on every line).
 *  • An issued note never touched the bill it corrects, so the bill still
 *    showed the full balance and could be paid in full — AP sub-ledger and the
 *    ledger disagreed by the note. Issuing takes it off the original bill's
 *    balance (up to that balance; any rest is a credit against the supplier,
 *    see reports.service getSupplierOutstanding).
 *  • Cancelling an issued note left its journal in place. It now posts the
 *    reversal and puts the bill's balance back.
 *  • Issue / edit / cancel / delete took any company's note by id.
 *  • The supplier was free text (party_id INTEGER pointing at nothing) and the
 *    total was typed — 125,000 on a 1,800 + GST note was accepted. The
 *    supplier is now a party, and the total is taxable + GST, computed here.
 *  • Accounts were looked up with no company and without the bill's own
 *    expense account; the credit now goes back to the account the bill debited.
 */

import { Router } from 'express';
import pool from './db.js';
import { requirePermission } from '../../middlewares/auth.middleware.js';
import { logAudit } from '../../services/AuditService.js';
import { validateGstSplit } from '../../utils/gst.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import { companyOf } from '../../shared/scope.js';
import journalRepo from './repositories/journal.repository.js';
import { accountByCode, resolvePayable } from './services/cashLedger.service.js';

const router = Router();
const uid = req => req.user?.userId ?? req.user?.id ?? null;
const cid = req => companyOf(req);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = ['purchase_return', 'price_revision', 'short_supply', 'quality_rejection', 'other'];
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

const safe = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    const status = e.status && e.status < 500 ? e.status : 500;
    res.status(status).json({ success: false, error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
};

/* ── number: DN-YYYY-nnnn, unique across the table (the constraint is global) ── */
async function nextDebitNoteNumber(client, dateStr) {
  const year = String(dateStr || new Date().toLocaleDateString('en-CA')).slice(0, 4);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('debit_note_number'))`);
  const { rows: [r] } = await client.query(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(debit_note_number, '^DN-\\d{4}-', ''), '')::int), 0) AS n
       FROM debit_notes WHERE debit_note_number ~ ('^DN-' || $1 || '-\\d+$')`, [year]);
  return `DN-${year}-${String(Number(r.n) + 1).padStart(4, '0')}`;
}

async function loadNote(db, id, companyId, lock = false) {
  if (!/^\d+$/.test(String(id))) throw httpErr(404, 'Debit note not found');
  const { rows: [dn] } = await db.query(
    `SELECT * FROM debit_notes WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)${lock ? ' FOR UPDATE' : ''}`,
    [id, companyId ?? null]);
  if (!dn) throw httpErr(404, 'Debit note not found');
  return dn;
}

/** Validate the form; computes the total. */
async function normalize(db, body, companyId) {
  const partyId = String(body.party_id || '').trim();
  if (!UUID.test(partyId)) throw httpErr(422, 'Select the supplier.', 'SUPPLIER_REQUIRED');
  const { rows: [party] } = await db.query(
    `SELECT id, name, gstin FROM parties WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)
        AND LOWER(COALESCE(party_type, '')) IN ('supplier', 'vendor', 'both')`, [partyId, companyId ?? null]);
  if (!party) throw httpErr(422, 'That supplier is not a supplier of this company.', 'SUPPLIER_INVALID');

  if (!REASONS.includes(body.reason)) throw httpErr(422, 'Choose the reason for the debit note.', 'REASON_REQUIRED');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.debit_note_date || '')) ? body.debit_note_date : null;
  if (!date) throw httpErr(422, 'Enter the debit note date.');
  if (date > new Date().toLocaleDateString('en-CA')) throw httpErr(422, 'A debit note cannot be dated in the future.');

  const taxable = r2(body.taxable_value);
  const cgst = r2(body.cgst); const sgst = r2(body.sgst); const igst = r2(body.igst); const cess = r2(body.cess);
  if (!(taxable > 0)) throw httpErr(422, 'Enter the taxable value.', 'TAXABLE_REQUIRED');
  if ([cgst, sgst, igst, cess].some(v => v < 0)) throw httpErr(422, 'GST amounts cannot be negative.');
  const gstCheck = validateGstSplit({ cgst, sgst, igst });
  if (!gstCheck.valid) throw httpErr(422, gstCheck.error);
  const total = r2(taxable + cgst + sgst + igst + cess);

  let billId = null;
  if (body.original_bill_id != null && body.original_bill_id !== '') {
    if (!/^\d+$/.test(String(body.original_bill_id))) throw httpErr(422, 'Bill not found');
    const { rows: [bill] } = await db.query(
      `SELECT id, supplier_id, bill_number, status, total_amount FROM bills
        WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2)`, [body.original_bill_id, companyId ?? null]);
    if (!bill) throw httpErr(422, 'That bill is not a bill of this company.');
    if (String(bill.supplier_id) !== partyId) throw httpErr(422, `${bill.bill_number} is from a different supplier.`, 'BILL_SUPPLIER_MISMATCH');
    if (['draft', 'pending', 'rejected', 'cancelled', 'void'].includes(String(bill.status).toLowerCase())) {
      throw httpErr(422, `${bill.bill_number} is not approved — correct or reject the bill itself instead of raising a debit note.`, 'BILL_NOT_POSTED');
    }
    if (total > r2(bill.total_amount) + 0.005) throw httpErr(422, `The debit note (₹${total}) is more than ${bill.bill_number} itself (₹${r2(bill.total_amount)}).`);
    billId = bill.id;
  }

  return {
    party_id: party.id, party_name: party.name,
    party_gstin: String(body.party_gstin || party.gstin || '').trim().toUpperCase() || null,
    original_bill_id: billId, debit_note_date: date, reason: body.reason,
    taxable_value: taxable, cgst, sgst, igst, cess, total_amount: total,
    itc_reversal: body.itc_reversal === false || body.itc_reversal === 'false' ? false : true,
    notes: String(body.notes || '').trim() || null,
  };
}

/* ══ KPIs ══ */
router.get('/kpis', requirePermission('finance', 'view'), safe(async (req, res) => {
  const { rows: [kpi] } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status != 'cancelled')                  AS total_count,
       COUNT(*) FILTER (WHERE status = 'draft')                       AS draft_count,
       COUNT(*) FILTER (WHERE status = 'issued')                      AS issued_count,
       COALESCE(SUM(total_amount) FILTER (WHERE status = 'issued'), 0) AS issued_amount,
       COALESCE(SUM(total_amount) FILTER (WHERE status = 'draft'), 0)  AS draft_amount,
       COALESCE(SUM(total_amount) FILTER (WHERE status != 'cancelled'), 0) AS total_value,
       COALESCE(SUM(cgst + sgst + igst) FILTER (WHERE status = 'issued' AND COALESCE(itc_reversal, true)), 0) AS itc_reversed
     FROM debit_notes WHERE deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1)`,
    [cid(req)]);
  res.json({ success: true, data: kpi });
}));

/* ══ LIST ══ */
router.get('/', requirePermission('finance', 'view'), safe(async (req, res) => {
  const { status, party_id, party_name, from, to, bill_id, limit = 200, offset = 0 } = req.query;
  const params = [cid(req)];
  let where = 'WHERE dn.deleted_at IS NULL AND ($1::int IS NULL OR dn.company_id = $1)';
  const add = (sql, v) => { params.push(v); where += sql.replace('?', `$${params.length}`); };
  if (status)     add(' AND dn.status = ?', status);
  if (party_id && UUID.test(party_id)) add(' AND dn.party_id = ?', party_id);
  if (party_name) add(' AND (dn.party_name ILIKE ? OR dn.debit_note_number ILIKE $' + (params.length + 1) + ')', `%${party_name}%`);
  if (from)       add(' AND dn.debit_note_date >= ?', from);
  if (to)         add(' AND dn.debit_note_date <= ?', to);
  if (bill_id && /^\d+$/.test(String(bill_id))) add(' AND dn.original_bill_id = ?', bill_id);

  const countParams = [...params];
  params.push(Math.min(parseInt(limit) || 200, 1000), parseInt(offset) || 0);
  const { rows } = await pool.query(
    `SELECT dn.id, dn.debit_note_number, dn.debit_note_date, dn.party_id,
            dn.party_name, dn.party_gstin, dn.original_bill_id,
            dn.reason, dn.taxable_value, dn.cgst, dn.sgst, dn.igst, dn.cess, dn.total_amount, dn.bill_adjusted, dn.itc_reversal,
            dn.status, dn.notes, dn.journal_entry_id, dn.created_at,
            b.bill_number AS original_bill_number
     FROM debit_notes dn
     LEFT JOIN bills b ON b.id = dn.original_bill_id
     ${where}
     ORDER BY dn.debit_note_date DESC, dn.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params);
  const { rows: [{ total }] } = await pool.query(`SELECT COUNT(*) AS total FROM debit_notes dn ${where}`, countParams);
  res.json({ success: true, data: rows, total: parseInt(total) });
}));

/* ══ GET ONE ══ */
router.get('/:id', requirePermission('finance', 'view'), safe(async (req, res) => {
  const dn = await loadNote(pool, req.params.id, cid(req));
  const { rows: [b] } = dn.original_bill_id
    ? await pool.query(`SELECT bill_number, balance FROM bills WHERE id = $1`, [dn.original_bill_id]) : { rows: [] };
  const { rows: items } = await pool.query(`SELECT * FROM debit_note_items WHERE debit_note_id = $1 ORDER BY id`, [dn.id]);
  res.json({ success: true, data: { ...dn, original_bill_number: b?.bill_number ?? null, bill_balance: b?.balance ?? null, items } });
}));

/* ══ CREATE (draft) ══ */
router.post('/', requirePermission('finance', 'add'), safe(async (req, res) => {
  const companyId = cid(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const n = await normalize(client, req.body, companyId);
    const number = await nextDebitNoteNumber(client, n.debit_note_date);
    const { rows: [dn] } = await client.query(
      `INSERT INTO debit_notes
         (debit_note_number, original_bill_id, party_id, party_name, party_gstin, debit_note_date, reason,
          taxable_value, cgst, sgst, igst, cess, total_amount, itc_reversal, status, notes, created_by, company_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft',$15,$16,$17) RETURNING *`,
      [number, n.original_bill_id, n.party_id, n.party_name, n.party_gstin, n.debit_note_date, n.reason,
       n.taxable_value, n.cgst, n.sgst, n.igst, n.cess, n.total_amount, n.itc_reversal, n.notes, uid(req), companyId]);
    await client.query('COMMIT');
    logAudit({ userId: uid(req), module: 'finance', recordId: dn.id, recordType: 'debit_note', action: 'create', newData: dn, req });
    res.status(201).json({ success: true, data: dn });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

/* ══ UPDATE (draft only) ══ */
router.put('/:id', requirePermission('finance', 'edit'), captureBefore('debit_notes'), safe(async (req, res) => {
  const companyId = cid(req);
  const existing = await loadNote(pool, req.params.id, companyId);
  if (existing.status !== 'draft') throw httpErr(409, 'Only a draft debit note can be edited.', 'NOT_DRAFT');
  const n = await normalize(pool, { ...existing, ...req.body }, companyId);
  const { rows: [updated] } = await pool.query(
    `UPDATE debit_notes SET original_bill_id = $1, party_id = $2, party_name = $3, party_gstin = $4, debit_note_date = $5,
            reason = $6, taxable_value = $7, cgst = $8, sgst = $9, igst = $10, cess = $11, total_amount = $12,
            itc_reversal = $13, notes = $14, updated_at = NOW()
      WHERE id = $15 AND status = 'draft' RETURNING *`,
    [n.original_bill_id, n.party_id, n.party_name, n.party_gstin, n.debit_note_date, n.reason, n.taxable_value,
     n.cgst, n.sgst, n.igst, n.cess, n.total_amount, n.itc_reversal, n.notes, existing.id]);
  logAudit({ userId: uid(req), module: 'finance', recordId: updated.id, recordType: 'debit_note', action: 'update', oldData: existing, newData: updated, req });
  res.json({ success: true, data: updated });
}));

/** The account the original bill was expensed to — so the credit reverses it. */
async function creditAccount(client, dn, companyId) {
  if (dn.original_bill_id) {
    const { rows: [a] } = await client.query(
      `SELECT jl.account_id AS id FROM bills b
         JOIN journal_lines jl ON jl.entry_id = b.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
        WHERE b.id = $1 AND jl.debit > 0 AND coa.code NOT IN ('1020','1021','1022')
        ORDER BY jl.debit DESC LIMIT 1`, [dn.original_bill_id]);
    if (a?.id) return a;
  }
  for (const code of ['5100', '5023', '5022']) {
    const a = await accountByCode(client, code, companyId);
    if (a) return a;
  }
  throw httpErr(422, 'The purchase expense account (5100 / 5023) is missing from the chart of accounts.');
}

/* ══ ISSUE (draft → issued): Dr AP / Cr expense + input GST, bill balance reduced ══ */
router.post('/:id/issue', requirePermission('finance', 'approve'), safe(async (req, res) => {
  const companyId = cid(req);
  const userId = uid(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dn = await loadNote(client, req.params.id, companyId, true);
    if (dn.status !== 'draft') throw httpErr(409, `Cannot issue a debit note that is ${dn.status}.`, 'NOT_DRAFT');
    if (!dn.party_id) throw httpErr(422, 'Set the supplier on this debit note (Edit) before issuing it.', 'SUPPLIER_REQUIRED');
    const total = r2(dn.total_amount);
    const taxable = r2(dn.taxable_value); const cess = r2(dn.cess);
    const cgst = r2(dn.cgst); const sgst = r2(dn.sgst); const igst = r2(dn.igst);
    if (Math.abs(r2(taxable + cgst + sgst + igst + cess) - total) > 0.01) throw httpErr(422, 'The total does not equal taxable value + GST — edit the note first.', 'TOTAL_MISMATCH');
    const reverseItc = dn.itc_reversal !== false;
    const coid = dn.company_id ?? companyId;

    const ap = await resolvePayable(client, coid);
    const exp = await creditAccount(client, dn, coid);
    const gst = [];
    if (reverseItc) {
      for (const [amt, code] of [[cgst, '1020'], [sgst, '1021'], [igst, '1022']]) {
        if (amt > 0) {
          const a = await accountByCode(client, code, coid);
          if (!a) throw httpErr(422, `Input GST account ${code} is missing from the chart of accounts.`);
          gst.push({ id: a.id, amt });
        }
      }
    }
    const expAmt = r2(total - gst.reduce((s, g) => s + g.amt, 0));   // cess (and GST when ITC is not reversed) goes with the expense

    const entry = await journalRepo.createEntry(client, {
      entry_number: await journalRepo.getNextEntryNumber(client), entry_date: dn.debit_note_date,
      entry_type: 'DebitNote', reference_type: 'debit_note', reference_id: String(dn.id),
      description: `Debit note ${dn.debit_note_number} — ${dn.party_name || ''}`, created_by: userId, company_id: coid,
    });
    const line = (account_id, debit, credit) => journalRepo.createLine(client, {
      journal_entry_id: entry.id, account_id, debit, credit, description: `Debit note ${dn.debit_note_number}`, company_id: coid });
    await line(ap.id, total, 0);
    await line(exp.id, 0, expAmt);
    for (const g of gst) await line(g.id, 0, g.amt);
    await journalRepo.postEntry(client, entry.id);

    // Take it off the bill — never below zero; the rest stays a supplier credit.
    let adjusted = 0;
    if (dn.original_bill_id) {
      const { rows: [b] } = await client.query(`SELECT id, balance FROM bills WHERE id = $1 FOR UPDATE`, [dn.original_bill_id]);
      adjusted = r2(Math.min(total, Math.max(Number(b?.balance) || 0, 0)));
      if (adjusted > 0) {
        await client.query(
          `UPDATE bills SET balance = balance - $1,
                  status = CASE WHEN balance - $1 <= 0.005 THEN 'paid' ELSE status END, updated_at = NOW()
            WHERE id = $2`, [adjusted, dn.original_bill_id]);
      }
    }
    const { rows: [updated] } = await client.query(
      `UPDATE debit_notes SET status = 'issued', journal_entry_id = $2, bill_adjusted = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [dn.id, entry.id, adjusted]);
    await client.query('COMMIT');
    logAudit({ userId, module: 'finance', recordId: updated.id, recordType: 'debit_note', action: 'issue', oldData: dn, newData: updated, req });
    res.json({ success: true, data: updated });
  } catch (err) {
    await client.query('ROLLBACK');
    if (!err.status && /period|locked|balanced|account/i.test(err.message)) err.status = 422;
    throw err;
  } finally {
    client.release();
  }
}));

/* ══ CANCEL — a draft just closes; an issued note is reversed in the ledger and on the bill ══ */
router.post('/:id/cancel', requirePermission('finance', 'edit'), safe(async (req, res) => {
  const companyId = cid(req);
  const userId = uid(req);
  const reason = String(req.body?.reason || '').trim();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dn = await loadNote(client, req.params.id, companyId, true);
    if (dn.status === 'cancelled') throw httpErr(409, 'Already cancelled');
    let reversalId = null;
    if (dn.status === 'issued') {
      if (!reason) throw httpErr(400, 'Give the reason for cancelling an issued debit note.', 'REASON_REQUIRED');
      const coid = dn.company_id ?? companyId;
      if (dn.journal_entry_id) {
        const { rows: lines } = await client.query(`SELECT account_id, debit, credit FROM journal_lines WHERE entry_id = $1`, [dn.journal_entry_id]);
        const entry = await journalRepo.createEntry(client, {
          entry_number: await journalRepo.getNextEntryNumber(client), entry_date: new Date().toLocaleDateString('en-CA'),
          entry_type: 'DebitNote', reference_type: 'debit_note_cancel', reference_id: String(dn.id),
          description: `Cancellation of debit note ${dn.debit_note_number} — ${reason}`, created_by: userId, company_id: coid,
        });
        for (const l of lines) {
          await journalRepo.createLine(client, {
            journal_entry_id: entry.id, account_id: l.account_id, debit: Number(l.credit) || 0, credit: Number(l.debit) || 0,
            description: `Reversal of debit note ${dn.debit_note_number}`, company_id: coid });
        }
        await journalRepo.postEntry(client, entry.id);
        reversalId = entry.id;
      }
      const adj = r2(dn.bill_adjusted);
      if (dn.original_bill_id && adj > 0) {
        await client.query(
          `UPDATE bills SET balance = balance + $1,
                  status = CASE WHEN LOWER(status) = 'paid' THEN 'approved' ELSE status END, updated_at = NOW()
            WHERE id = $2`, [adj, dn.original_bill_id]);
      }
    }
    const { rows: [updated] } = await client.query(
      `UPDATE debit_notes SET status = 'cancelled', reversal_journal_id = $2,
              notes = CASE WHEN $3::text <> '' THEN COALESCE(notes || E'\\n', '') || 'CANCELLED: ' || $3 ELSE notes END,
              updated_at = NOW() WHERE id = $1 RETURNING *`,
      [dn.id, reversalId, reason]);
    await client.query('COMMIT');
    logAudit({ userId, module: 'finance', recordId: updated.id, recordType: 'debit_note', action: 'cancel', oldData: dn, newData: updated, req });
    res.json({ success: true, data: updated });
  } catch (err) {
    await client.query('ROLLBACK');
    if (!err.status && /period|locked|balanced|account/i.test(err.message)) err.status = 422;
    throw err;
  } finally {
    client.release();
  }
}));

/* ══ DELETE (draft / cancelled-draft only; soft) ══ */
router.delete('/:id', requirePermission('finance', 'delete'), captureBefore('debit_notes'), safe(async (req, res) => {
  const existing = await loadNote(pool, req.params.id, cid(req));
  if (existing.status === 'issued' || existing.journal_entry_id) {
    throw httpErr(409, 'An issued debit note is in the ledger — cancel it (which reverses it) instead of deleting.', 'NOT_DELETABLE');
  }
  await pool.query(`UPDATE debit_notes SET deleted_at = NOW() WHERE id = $1`, [existing.id]);
  logAudit({ userId: uid(req), module: 'finance', recordId: existing.id, recordType: 'debit_note', action: 'delete', oldData: existing, req });
  res.json({ success: true, message: 'Debit note deleted' });
}));

export default router;
