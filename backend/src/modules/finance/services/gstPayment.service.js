/**
 * gstPayment.service.js — paying a month's GST (2 Dec 26).
 *
 * What is due comes from GSTR-3B (gstReturns.service.gstr3bData): the month's
 * output liability per head (net of credit notes) plus reverse-charge tax, the
 * input credit set off against it in the Section 49 order, and what is left —
 * the cash to pay. One payment per period records that split and posts:
 *   Dr 2012 IGST / 2010 CGST / 2011 SGST Payable   the month's liability
 *   Cr 1022 IGST / 1020 CGST / 1021 SGST input     credit used (by credit head)
 *   Cr the bank's ledger                            the cash part
 * The cash part needs a super-admin-approved Daily Payment Request line
 * (source_type 'gst', source_id = period MMYYYY); a set-off-only month (no
 * cash) needs none. Cancelling posts the opposite journal and gives the
 * approval back.
 */
import pool from '../../../config/db.js';
import journalRepo from '../repositories/journal.repository.js';
import { gstr3bData, parsePeriod } from './gstReturns.service.js';
import { resolveCashLedger, accountByCode, recordBankLine } from './cashLedger.service.js';
import { consumeApproval, releasePayment } from './dailyPaymentRequest.service.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const HEADS = [
  { key: 'igst', payable: '2012', input: '1022', label: 'IGST' },
  { key: 'cgst', payable: '2010', input: '1020', label: 'CGST' },
  { key: 'sgst', payable: '2011', input: '1021', label: 'SGST' },
];
const httpErr = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function periodLabel(period) {
  const p = parsePeriod(period);
  if (!p) return period;
  return new Date(p.year, p.month - 1, 1).toLocaleString('en-IN', { month: 'short', year: 'numeric' });
}
const periodEnd = (p) => localDate(new Date(p.year, p.month, 0));

/** The split for one period: liability, credit used (by credit head), cash. */
export async function gstDue(db, companyId, period) {
  const p = parsePeriod(period);
  if (!p) throw httpErr(422, 'Period must be MMYYYY (e.g. 112026)', 'PERIOD_INVALID');
  const d = await gstr3bData(db, companyId, period);
  const out = d.outward_supplies, rcm = d.rcm_inward, itc = d.itc_available, cf = d.itc_carried_forward || {};
  const liability = {}, cash = {}, credit = {};
  for (const h of HEADS) {
    liability[h.key] = r2(Math.max(0, Number(out[h.key]) || 0) + (Number(rcm[h.key]) || 0));
    cash[h.key] = r2(d[`${h.key}_payable`]);
    credit[h.key] = r2(Math.max(0, (Number(itc[h.key]) || 0) - (Number(cf[h.key]) || 0)));
  }
  const total = (o) => r2(o.igst + o.cgst + o.sgst);
  // Liability = credit used + cash, by construction of the set-off; a rounding
  // cent goes to the cash side so the journal always balances.
  const drift = r2(total(liability) - total(credit) - total(cash));
  if (Math.abs(drift) > 0 && Math.abs(drift) < 1) cash.igst = r2(cash.igst + drift);
  return {
    period, label: periodLabel(period), ended: localDate() > periodEnd(p), period_end: periodEnd(p),
    liability, credit, cash,
    liability_total: total(liability), credit_total: total(credit), cash_total: total(cash),
  };
}

async function livePayment(db, companyId, period) {
  const { rows: [r] } = await db.query(
    `SELECT * FROM gst_payments WHERE company_id = $1 AND period = $2 AND cancelled_at IS NULL`, [companyId, period]);
  return r || null;
}

/** The last `months` ended periods with their split and payment (newest first). */
export async function gstPeriods(companyId, { months = 12 } = {}) {
  const now = new Date();
  const out = [];
  const { rows: pays } = await pool.query(`
    SELECT g.*, u.name AS created_by_name FROM gst_payments g LEFT JOIN users u ON u.id = g.created_by
     WHERE g.company_id = $1 ORDER BY g.created_at DESC`, [companyId]);
  for (let back = 1; back <= months; back++) {
    const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const period = `${String(d.getMonth() + 1).padStart(2, '0')}${d.getFullYear()}`;
    const due = await gstDue(pool, companyId, period);
    const payment = pays.find(p => p.period === period && !p.cancelled_at) || null;
    const cancelled = pays.filter(p => p.period === period && p.cancelled_at);
    if (!due.liability_total && !payment && !cancelled.length) continue;
    out.push({ ...due, payment, cancelled });
  }
  return out;
}

/** Periods with cash to pay and no payment yet — the Daily Payment Request due list. */
export async function gstDueForRequest(companyId) {
  const rows = await gstPeriods(companyId, { months: 6 });
  return rows.filter(r => !r.payment && r.cash_total > 0).map(r => ({
    source_id: r.period, payee_name: 'GST (Government of India)', reference: `GSTR-3B ${r.label}`,
    due_date: (() => { const p = parsePeriod(r.period); return localDate(new Date(p.year, p.month, 20)); })(),
    amount: r.cash_total,
    detail: `IGST ${r.cash.igst} · CGST ${r.cash.cgst} · SGST ${r.cash.sgst} after ₹${r.credit_total} input credit`,
  }));
}

async function chartIds(client, companyId) {
  const ids = {};
  for (const h of HEADS) {
    const pay = await accountByCode(client, h.payable, companyId);
    const inp = await accountByCode(client, h.input, companyId);
    if (!pay || !inp) throw httpErr(422, `Accounts ${h.payable} (${h.label} Payable) and ${h.input} (${h.label} input credit) must exist in the chart of accounts`, 'GST_ACCOUNTS_MISSING');
    ids[h.key] = { payable: pay.id, input: inp.id };
  }
  return ids;
}

export async function payGst(companyId, body, userId) {
  if (companyId == null) throw httpErr(409, 'Choose a company first — GST is paid per company.', 'PAYMENT_COMPANY_REQUIRED');
  const period = String(body.period || '');
  const p = parsePeriod(period);
  if (!p) throw httpErr(422, 'Period must be MMYYYY (e.g. 112026)', 'PERIOD_INVALID');
  const today = localDate();
  if (today <= periodEnd(p)) throw httpErr(422, 'GST for a month is paid after the month has ended.', 'PERIOD_OPEN');
  const paidOn = String(body.paid_on || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) throw httpErr(422, 'Enter the payment date.', 'DATE_REQUIRED');
  if (paidOn > today) throw httpErr(422, 'The payment date cannot be in the future.', 'DATE_FUTURE');
  if (paidOn <= periodEnd(p)) throw httpErr(422, 'The payment date must be after the end of the return month.', 'DATE_EARLY');
  const cpin = String(body.cpin || '').trim().toUpperCase();
  const cin = String(body.cin || '').trim().toUpperCase();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One live payment per period — serialise two clicks on the same month.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gst_payment:' || $1::text || ':' || $2::text))`, [companyId, period]);
    if (await livePayment(client, companyId, period)) throw httpErr(409, `GST for ${periodLabel(period)} is already recorded as paid.`, 'ALREADY_PAID');
    const due = await gstDue(client, companyId, period);
    if (!(due.liability_total > 0)) throw httpErr(422, `Nothing is due for ${due.label}.`, 'NOTHING_DUE');
    const cashTotal = due.cash_total;
    if (cashTotal > 0) {
      if (!/^\d{14}$/.test(cpin)) throw httpErr(422, 'Enter the 14-digit CPIN from the GST challan (PMT-06).', 'CPIN_REQUIRED');
      if (cin.length < 6) throw httpErr(422, 'Enter the CIN the bank gave for the challan payment.', 'CIN_REQUIRED');
      if (!body.bank_account_id) throw httpErr(422, 'Choose the bank account the GST was paid from.', 'BANK_REQUIRED');
    }
    const line = cashTotal > 0
      ? await consumeApproval(client, { companyId, type: 'gst', sourceId: period, amount: cashTotal, reference: cin || cpin, userId, label: `GST for ${due.label}` })
      : null;

    const ids = await chartIds(client, companyId);
    const bank = cashTotal > 0 ? await resolveCashLedger(client, companyId, body.bank_account_id) : null;
    const je = await journalRepo.createEntry(client, {
      entry_number: await journalRepo.getNextEntryNumber(client), entry_date: paidOn, entry_type: 'Payment',
      reference_type: 'gst_payment', reference_id: `${companyId}:${period}`,
      description: `GST for ${due.label} — set-off ₹${due.credit_total}${cashTotal > 0 ? `, paid ₹${cashTotal} (CPIN ${cpin}, CIN ${cin})` : ''}`,
      created_by: userId, company_id: companyId,
    });
    for (const h of HEADS) {
      if (due.liability[h.key] > 0) await journalRepo.createLine(client, { journal_entry_id: je.id, account_id: ids[h.key].payable, description: `${h.label} payable cleared`, debit: due.liability[h.key], credit: 0, company_id: companyId });
    }
    for (const h of HEADS) {
      if (due.credit[h.key] > 0) await journalRepo.createLine(client, { journal_entry_id: je.id, account_id: ids[h.key].input, description: `${h.label} input credit set off`, debit: 0, credit: due.credit[h.key], company_id: companyId });
    }
    if (cashTotal > 0) await journalRepo.createLine(client, { journal_entry_id: je.id, account_id: bank.id, description: `GST paid (CIN ${cin})`, debit: 0, credit: cashTotal, company_id: companyId });
    try { await journalRepo.postEntry(client, je.id); }
    catch (e) { throw httpErr(e.status && e.status < 500 ? e.status : 422, `The GST journal could not be posted: ${e.message}`, e.code || 'GST_JOURNAL_REFUSED'); }
    if (cashTotal > 0) {
      await recordBankLine(client, { bankAccountId: body.bank_account_id, date: paidOn, direction: 'Debit', amount: cashTotal,
        reference: cin, description: `GST ${due.label} (CPIN ${cpin})`, journalEntryId: je.id });
    }
    const { rows: [row] } = await client.query(`
      INSERT INTO gst_payments (company_id, period, liability_igst, liability_cgst, liability_sgst, itc_igst, itc_cgst, itc_sgst,
                                cash_igst, cash_cgst, cash_sgst, cash_total, cpin, cin, paid_on, bank_account_id, journal_entry_id,
                                payment_request_line_id, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [companyId, period, due.liability.igst, due.liability.cgst, due.liability.sgst, due.credit.igst, due.credit.cgst, due.credit.sgst,
       due.cash.igst, due.cash.cgst, due.cash.sgst, cashTotal, cpin || null, cin || null, paidOn,
       cashTotal > 0 ? body.bank_account_id : null, je.id, line?.id ?? null, String(body.notes || '').trim() || null, userId]);
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') throw httpErr(409, 'GST for this period is already recorded as paid.', 'ALREADY_PAID');
    throw e;
  } finally { client.release(); }
}

/** A payment recorded wrongly: the opposite journal is posted and the approval is given back. */
export async function cancelGst(companyId, id, reason, userId) {
  const why = String(reason || '').trim();
  if (!why) throw httpErr(422, 'Give the reason for cancelling this GST payment.', 'REASON_REQUIRED');
  if (!/^\d+$/.test(String(id))) throw httpErr(404, 'GST payment not found');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [g] } = await client.query(
      `SELECT * FROM gst_payments WHERE id = $1 AND company_id = $2 FOR UPDATE`, [id, companyId]);
    if (!g) throw httpErr(404, 'GST payment not found');
    if (g.cancelled_at) throw httpErr(409, 'This GST payment is already cancelled.', 'ALREADY_CANCELLED');
    const today = localDate();
    let reversalId = null;
    if (g.journal_entry_id) {
      const { rows: lines } = await client.query(
        `SELECT account_id, debit, credit FROM journal_lines WHERE entry_id = $1`, [g.journal_entry_id]);
      const je = await journalRepo.createEntry(client, {
        entry_number: await journalRepo.getNextEntryNumber(client), entry_date: today, entry_type: 'Payment',
        reference_type: 'gst_payment_cancel', reference_id: `${companyId}:${g.period}:${g.id}`,
        description: `Cancelled GST payment for ${periodLabel(g.period)}: ${why}`, created_by: userId, company_id: companyId,
      });
      for (const l of lines) {
        await journalRepo.createLine(client, { journal_entry_id: je.id, account_id: l.account_id, description: 'GST payment cancelled',
          debit: Number(l.credit) || 0, credit: Number(l.debit) || 0, company_id: companyId });
      }
      try { await journalRepo.postEntry(client, je.id); }
      catch (e) { throw httpErr(e.status && e.status < 500 ? e.status : 422, `The reversing journal could not be posted: ${e.message}`, e.code || 'GST_JOURNAL_REFUSED'); }
      reversalId = je.id;
      if (Number(g.cash_total) > 0 && g.bank_account_id) {
        await recordBankLine(client, { bankAccountId: g.bank_account_id, date: today, direction: 'Credit', amount: Number(g.cash_total),
          reference: `${g.cin || g.cpin || 'GST'} CANCEL`, description: `GST ${periodLabel(g.period)} payment cancelled`, journalEntryId: je.id });
      }
    }
    if (g.payment_request_line_id) {
      await releasePayment(client, { companyId, lineId: g.payment_request_line_id, amount: Number(g.cash_total) });
    }
    const { rows: [row] } = await client.query(`
      UPDATE gst_payments SET cancelled_at = NOW(), cancelled_by = $3, cancel_reason = $4, reversal_journal_id = $5
       WHERE id = $1 AND company_id = $2 RETURNING *`, [g.id, companyId, userId, why, reversalId]);
    await client.query('COMMIT');
    return row;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}
