// backend/src/modules/finance/accounting.routes.js
import express from 'express';
import pool from '../../config/db.js';
import { nextAccountingJournalNumber } from '../../shared/docNumber.js';
import { numberToWordsINR } from '../../shared/numberToWordsINR.js';
import { requirePermission, hasRole } from '../../middlewares/auth.middleware.js';
import { respondError } from '../../shared/pgErrors.js';
import { logAudit } from '../../services/AuditService.js';
import { recoverPayrollJournals, PayrollJournalError } from './services/payrollJournal.service.js';
import { getLoanGlMapping, setLoanGlMapping, clearLoanGlMapping, LoanGlMappingError } from './services/loanGlMapping.service.js';
import { getPaymentGlMapping, setPaymentGlMapping, clearPaymentGlMapping, PaymentGlMappingError } from './services/paymentGlMapping.service.js';
import { bankLedgerOptions, createBankLedger, BankLedgerError } from './services/bankLedgerLink.service.js';
import { captureBefore } from '../../middlewares/captureBefore.js';
import {
  assertBalanced,
  assertAccountsUsable,
  assertNotLocked,
  assertPeriodOpen,
} from './services/postingGuards.js';
import { computeBalanceSheet } from './services/balanceSheet.service.js';
import { resolveLedgerDims, dimsSql } from './services/ledgerFigures.service.js';
import { toCsv } from '../../shared/csv.js';
import { closePeriod } from './finance.controller.js';
import { syncLockDate, assertReadyToClose } from './services/periodClose.service.js';
import { consumeLineById, releasePayment, bankOutflow, getSettings as dprSettings, MANUAL_TYPES as DPR_MANUAL } from './services/dailyPaymentRequest.service.js';

const router = express.Router();

const cid = req => { const n = Number.parseInt(req.scope?.company_id, 10); return Number.isInteger(n) ? n : null; };

/**
 * A journal entry's before-image is its header AND its lines.
 *
 * `captureBefore()` reads exactly one table, and the amounts are not in the one
 * it would read: PUT /journal-entries/:id deletes every `journal_lines` row and
 * re-inserts them. A header-only snapshot would faithfully record that the
 * description changed while losing the fact that ₹4,00,000 moved from one
 * account to another — which is the only question anyone asks a general ledger
 * audit trail. This is why the §8d codemod refused to automate multi-table
 * handlers rather than capturing the wrong row.
 *
 * Stashed on `req._auditBefore`, which the audit floor already mounted on
 * /finance/accounting picks up as `oldData`.
 */
// Voucher edit log (27 Nov 26; MCA audit-trail rule): every create / edit /
// post / reverse / delete of a journal is written to audit_logs against the
// voucher's own id, with the full before and after (header + lines). Read back by
// GET /journal-entries/:id/history.
function logVoucher(req, action, id, oldData, newData) {
  // audit writes are asynchronous and can land out of order: the moment of the
  // action travels with the row and the history sorts on it.
  const at = new Date().toISOString();
  if (newData) newData = { ...newData, _logged_at: at }; else if (oldData) oldData = { ...oldData, _logged_at: at };
  logAudit({ userId: (req.user?.userId ?? req.user?.id ?? null), module: 'finance', recordId: id, recordType: 'journal_entry',
             action, oldData, newData, req, company_id: cid(req) });
}

async function captureEntryBefore(req, entry) {
  try {
    const { rows: lines } = await pool.query(
      `SELECT id, account_id, account_code, account_name, debit, credit, narration
         FROM journal_lines WHERE entry_id = $1 ORDER BY id`,
      [entry.id]
    );
    req._auditBefore = { ...entry, lines };
  } catch {
    // The header alone is a poorer audit entry; no entry at all is poorer still.
    req._auditBefore = entry;
  }
}

// ─── Helper: check transaction lock date ─────────────────────────────────────
// Delegates to postingGuards so this route and journalRepo.postEntry enforce one
// definition. The previous local copy swallowed every error and returned "no
// lock", so an unreachable company_settings silently disabled the lock entirely.
// Kept as a message-returning wrapper because callers here branch on the string.
async function checkLockDate(companyId, entryDate) {
  try {
    await assertNotLocked(pool, companyId, entryDate);
    return null;
  } catch (err) {
    return err.message;
  }
}

// ─── Helper: validate debit/credit balance ────────────────────────────────────
// Used at draft-creation time for an early 400. The authoritative check is
// assertBalanced() at post time — this must agree with it, or an entry could be
// accepted as balanced on save and then rejected on post. Same paise-integer
// comparison: the old `Math.abs(dr - cr) <= 0.01` float form both accepted a
// genuine one-paise break and mis-summed ordinary amounts.
function validateBalance(lines) {
  const paise = (v) => Math.round(parseFloat(v || 0) * 100);
  const sumDebit = lines.reduce((s, l) => s + paise(l.debit), 0);
  const sumCredit = lines.reduce((s, l) => s + paise(l.credit), 0);
  return sumDebit === sumCredit;
}

// ─── Helper: generate next entry number ───────────────────────────────────────
async function getNextEntryNumber() {
  return nextAccountingJournalNumber();
}

// ─── POST /journal-entries ─────────────────────────────────────────────────────
/**
 * Resolve each voucher line's cost centre to a real cost_centers row (1 Dec 26).
 * Journal lines only ever stored the free-text `cost_centre`, so
 * journal_lines.cost_center_id stayed NULL and every cost-centre report (the
 * Cost Centres page, the Finance Dashboard filter) came back empty.
 *   line.cost_center_id — must belong to the company (else 422)
 *   line.cost_centre    — text; matched to a cost centre by code or name
 * Sets line._cost_center_id and line.cost_centre (the centre's name).
 * Returns an error message, or null.
 */
async function resolveLineCostCentres(lines, companyId) {
  for (const line of lines) {
    line._cost_center_id = null;
    const raw = line.cost_center_id;
    if (raw !== undefined && raw !== null && raw !== '') {
      const id = Number(raw);
      const { rows } = Number.isInteger(id) ? await pool.query(
        `SELECT id, name FROM cost_centers WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)`,
        [id, companyId]) : { rows: [] };
      if (!rows.length) return `Cost centre ${raw} is not one of this company's cost centres.`;
      line._cost_center_id = rows[0].id;
      line.cost_centre = rows[0].name;
    } else if (line.cost_centre && String(line.cost_centre).trim()) {
      const t = String(line.cost_centre).trim();
      const { rows } = await pool.query(
        `SELECT id, name FROM cost_centers
          WHERE ($2::int IS NULL OR company_id = $2::int)
            AND (LOWER(code) = LOWER($1) OR LOWER(name) = LOWER($1))
          ORDER BY (LOWER(code) = LOWER($1)) DESC LIMIT 1`, [t, companyId]);
      if (rows.length) line._cost_center_id = rows[0].id;
    }
  }
  return null;
}

/**
 * Daily Payment Request (2 Dec 26): a hand-made voucher that takes money out of
 * a bank / cash ledger is a payment, so it names the approved GST / other line
 * it pays (payment_request_line_id). Checked when the draft is saved, used when
 * it is posted. Returns an error { status, body } or null.
 */
async function voucherLineProblem(companyId, lines, lineId) {
  if (companyId != null && !(await dprSettings(companyId)).required) return null;
  const out = await bankOutflow(pool, companyId, lines);
  if (!(out > 0.005)) return null;
  if (companyId == null) {
    return { status: 409, body: { code: 'PAYMENT_COMPANY_REQUIRED',
      error: 'This voucher pays money out of the bank but has no company, so its payment approval cannot be checked. Choose a company first.' } };
  }
  if (!/^\d+$/.test(String(lineId ?? ''))) {
    return { status: 422, body: { code: 'PAYMENT_LINE_REQUIRED',
      error: `This voucher pays ₹${out.toLocaleString('en-IN')} out of the bank. Choose the approved Daily Payment Request line it pays (an "other payment" line) — the super admin must approve it first. GST is paid from Tax & Compliance → GST → Payments.` } };
  }
  const { rows: [l] } = await pool.query(
    `SELECT status, source_type, COALESCE(approved_amount, amount) - paid_amount AS remaining FROM daily_payment_request_lines WHERE id = $1 AND company_id = $2`,
    [lineId, companyId]);
  if (!l) return { status: 422, body: { code: 'PAYMENT_LINE_INVALID', error: 'That payment request line is not this company\'s.' } };
  if (!DPR_MANUAL.includes(l.source_type)) return { status: 422, body: { code: 'PAYMENT_LINE_WRONG_TYPE', error: 'Only an "other payment" line is paid by a voucher; pay the rest (GST included) from their own screens.' } };
  if (l.status !== 'approved') return { status: 409, body: { code: 'PAYMENT_NOT_APPROVED', error: `That payment request line is ${l.status}, not approved and unpaid.` } };
  if (out > Number(l.remaining) + 0.005) return { status: 409, body: { code: 'PAYMENT_OVER_APPROVED', error: `Only ₹${Number(l.remaining).toLocaleString('en-IN')} is approved and unpaid on that line.` } };
  return null;
}

router.post('/journal-entries', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { entry_date, date, description, entry_type, reference_type, reference_id, lines } = req.body;
    const effectiveDate = entry_date || date;
    // entry_type is NOT NULL in the schema with no default — always supply a value.
    const effectiveEntryType = entry_type || 'manual';
    const companyId = cid(req);

    if (!lines || lines.length === 0) {
      return res.status(400).json({ error: 'At least one journal line is required.' });
    }
    if (!effectiveDate) {
      return res.status(400).json({ error: 'Entry date is required.' });
    }

    const lockErr = await checkLockDate(companyId, effectiveDate);
    if (lockErr) return res.status(403).json({ error: lockErr, code: 'PERIOD_LOCKED' });

    // Enforce require_narration setting: all lines must have narration if enabled
    try {
      const { rows: settRows } = await pool.query(
        `SELECT settings FROM company_settings WHERE company_id = $1 AND module = 'finance' LIMIT 1`,
        [companyId ?? 0]
      );
      const requireNarration = settRows[0]?.settings?.require_narration === true
        || settRows[0]?.settings?.require_narration === 'true';
      if (requireNarration) {
        const missing = lines.filter(l => !l.narration || !String(l.narration).trim());
        if (missing.length > 0) {
          return res.status(400).json({
            error: 'Narration is required for all journal lines (Finance Settings: Require Narration is ON).',
            code: 'NARRATION_REQUIRED',
          });
        }
      }
    } catch { /* don't block if settings unavailable */ }

    // Validate all account_ids exist
    for (const line of lines) {
      const { rows } = await pool.query('SELECT id, code, name FROM chart_of_accounts WHERE id=$1 AND is_active=true', [line.account_id]);
      if (rows.length === 0) {
        return res.status(400).json({ error: `Account ID ${line.account_id} not found or inactive.` });
      }
      line._account_code = rows[0].code;
      line._account_name = rows[0].name;
    }

    if (!validateBalance(lines)) {
      const sumDebit = lines.reduce((s, l) => s + parseFloat(l.debit || 0), 0);
      const sumCredit = lines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);
      return res.status(400).json({ error: `Journal entry is not balanced. Debit: ${sumDebit}, Credit: ${sumCredit}` });
    }

    const ccError = await resolveLineCostCentres(lines, companyId);
    if (ccError) return res.status(422).json({ error: ccError });

    const payLineId = req.body.payment_request_line_id || null;
    const lineProblem = await voucherLineProblem(companyId, lines, payLineId);
    if (lineProblem) return res.status(lineProblem.status).json(lineProblem.body);

    const entry_number = await getNextEntryNumber();
    const totalDebit = lines.reduce((s, l) => s + parseFloat(l.debit || 0), 0);
    const totalCredit = lines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: entryRows } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, entry_type, reference_type, reference_id, status, total_debit, total_credit, company_id, created_by, payment_request_line_id)
         VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9,$10,$11) RETURNING *`,
        [entry_number, effectiveDate, description, effectiveEntryType, reference_type || null, reference_id || null, totalDebit, totalCredit, companyId, (req.user?.userId ?? req.user?.id ?? null), /^\d+$/.test(String(payLineId ?? '')) ? payLineId : null]
      );
      const entry = entryRows[0];

      const insertedLines = [];
      for (const line of lines) {
        const { rows: lineRows } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id, cost_center_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [entry.id, line.account_id, line._account_code, line._account_name,
           parseFloat(line.debit || 0), parseFloat(line.credit || 0),
           line.narration || null, line.cost_centre || null, line.project_id || null, companyId, line._cost_center_id ?? null]
        );
        insertedLines.push(lineRows[0]);
      }
      await client.query('COMMIT');
      logVoucher(req, 'create', entry.id, null, { ...entry, lines: insertedLines });
      res.status(201).json({ ...entry, lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /journal-entries]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /journal-entries/:id/post ───────────────────────────────────────────
// A reversing entry and the entry it reverses (journal_entries.reversal_of_id)
// are a pair. While either is a draft, editing or deleting one leg would leave
// the other mirroring nothing — so both are refused.
async function reversalPairOf(db, entry) {
  if (entry.reversal_of_id) return { role: 'reversal', other: entry.reversal_of_id };
  const { rows: [rev] } = await db.query(
    `SELECT id FROM journal_entries WHERE reversal_of_id = $1 AND deleted_at IS NULL LIMIT 1`, [entry.id]);
  return rev ? { role: 'original', other: rev.id } : null;
}

router.post('/journal-entries/:id/post', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { id } = req.params;
    // Scoped by company, not by id alone. Selecting on the bare id let a
    // caller in company A name company B's journal id and act on it — the
    // handler read the row, trusted entry.company_id for its own period and
    // lock checks, and then mutated the other tenant's entry.
    const { rows: entries } = await pool.query(
      'SELECT * FROM journal_entries WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)',
      [id, cid(req)]
    );
    if (entries.length === 0) return res.status(404).json({ error: 'Journal entry not found.' });
    const entry = entries[0];
    if (entry.status !== 'draft') return res.status(400).json({ error: `Cannot post entry with status '${entry.status}'.` });
    // Maker-checker (2026-11-27): a hand-made voucher is posted by a second
    // person, never by the one who keyed it. The super admin (the owner) is
    // exempt so a one-person accounts team is never stuck.
    if (entry.created_by != null && Number(entry.created_by) === Number(req.user?.userId ?? req.user?.id)
        && !hasRole(req, 'super_admin', 'superadmin')) {
      return res.status(403).json({ code: 'SELF_POST_BLOCKED',
        error: 'You created this entry, so someone else with posting rights must post it.' });
    }
    // A reversal is posted only after what it reverses: a posted reversal of a
    // draft would take out of the ledger an amount that was never in it.
    if (entry.reversal_of_id) {
      const { rows: [orig] } = await pool.query(`SELECT status, entry_number FROM journal_entries WHERE id = $1`, [entry.reversal_of_id]);
      if (!orig || orig.status !== 'posted') {
        return res.status(409).json({ code: 'ORIGINAL_NOT_POSTED',
          error: `Post the entry this reverses (${orig?.entry_number ?? entry.reversal_of_id}) first; it is ${orig?.status ?? 'missing'}.` });
      }
    }

    const { rows: lines } = await pool.query('SELECT * FROM journal_lines WHERE entry_id=$1', [id]);

    // The same four guards journalRepo.postEntry runs, in the same order, from
    // the same module — this route and the automatic posting paths cannot drift.
    assertBalanced(lines);
    await assertAccountsUsable(pool, lines, entry.company_id);
    await assertNotLocked(pool, entry.company_id, entry.entry_date);
    await assertPeriodOpen(pool, entry.company_id, entry.entry_date);

    // is_posted is set alongside status. The repository's postEntry() always set
    // both; this route set only status, so the two posting paths produced rows
    // that report filters written as `is_posted OR status='posted'` treated
    // differently — most visibly after a reversal, where the original's status
    // changes but is_posted does not.
    // Daily Payment Request: money out of a bank / cash ledger uses the
    // approved line the voucher names (a reversal is a correction, not a payment).
    const outflow = entry.reversal_of_id ? 0 : await bankOutflow(pool, entry.company_id, lines);
    let updated;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (outflow > 0.005 && (entry.company_id == null || (await dprSettings(entry.company_id, client)).required)) {
        await consumeLineById(client, { companyId: entry.company_id, lineId: entry.payment_request_line_id, amount: outflow,
          reference: entry.entry_number, userId: req.user?.userId ?? req.user?.id ?? null, what: `Voucher ${entry.entry_number}` });
      }
      ({ rows: updated } = await client.query(
        `UPDATE journal_entries
            SET status = 'posted', is_posted = true, posted_at = NOW()
          WHERE id = $1 AND status = 'draft' RETURNING *`,
        [id]
      ));
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
    logVoucher(req, 'post', id, { ...entry, lines }, { ...updated[0], lines });
    res.json({ ...updated[0], lines });
  } catch (err) {
    console.error('[POST /journal-entries/:id/post]', err.message);
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

// ─── POST /journal-entries/:id/reverse ────────────────────────────────────────
router.post('/journal-entries/:id/reverse', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { id } = req.params;
    // Scoped by company, not by id alone. Selecting on the bare id let a
    // caller in company A name company B's journal id and act on it — the
    // handler read the row, trusted entry.company_id for its own period and
    // lock checks, and then mutated the other tenant's entry.
    const { rows: entries } = await pool.query(
      'SELECT * FROM journal_entries WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)',
      [id, cid(req)]
    );
    if (entries.length === 0) return res.status(404).json({ error: 'Journal entry not found.' });
    const original = entries[0];
    if (original.status !== 'posted') return res.status(400).json({ error: `Can only reverse posted entries. Current status: '${original.status}'.` });

    // Refuse a second reversal. This used to be implicit: reversing set the
    // original to status='reversed', and the check above then rejected it. Now
    // that the original correctly stays 'posted' so it survives in reports, that
    // accident no longer protects us — without this check an entry could be
    // reversed twice, leaving two offsetting legs against one original and
    // swinging the ledger the other way by the full amount.
    const { rows: priorReversals } = await pool.query(
      `SELECT entry_number FROM journal_entries
        WHERE reversal_of_id = $1 AND deleted_at IS NULL
        LIMIT 1`,
      [id]
    );
    if (priorReversals.length) {
      return res.status(409).json({
        error: `Entry ${original.entry_number} has already been reversed by ${priorReversals[0].entry_number}.`,
        code: 'ALREADY_REVERSED',
      });
    }

    const { rows: originalLines } = await pool.query('SELECT * FROM journal_lines WHERE entry_id=$1', [id]);

    // The reversing leg is posted TODAY, so today must be postable — the same
    // lock-date and closed-period guards the post route runs. Without them a
    // reversal could land inside a closed period (1 Dec 26).
    const { rows: [{ today }] } = await pool.query(`SELECT CURRENT_DATE::text AS today`);
    await assertNotLocked(pool, original.company_id, today);
    await assertPeriodOpen(pool, original.company_id, today);

    const reversalNumber = await getNextEntryNumber();
    const reversalDescription = `Reversal of ${original.description || original.entry_number}`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: reversalRows } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, entry_type, reference_type, reference_id, status, is_posted, posted_at, reversal_of_id, total_debit, total_credit, company_id, created_by)
         VALUES ($1, $10::date, $2, $3, $4, $5, 'posted', true, NOW(), $6, $7, $8, $9, $11) RETURNING *`,
        [reversalNumber, reversalDescription, original.entry_type || 'reversal', original.reference_type, original.reference_id, original.id, original.total_credit, original.total_debit, original.company_id, today, (req.user?.userId ?? req.user?.id ?? null)]
      );
      const reversal = reversalRows[0];

      const reversalLines = [];
      for (const line of originalLines) {
        const { rows: lineRows } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id, cost_center_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [reversal.id, line.account_id, line.account_code, line.account_name,
           parseFloat(line.credit), parseFloat(line.debit),
           `Reversal: ${line.narration || ''}`, line.cost_centre, line.project_id, original.company_id, line.cost_center_id ?? null]
        );
        reversalLines.push(lineRows[0]);
      }

      // Daily Payment Request: reversing a payment voucher puts the money back
      // in the bank, so the approval it used is given back — Finance can pay
      // the line again without raising a new one.
      if (original.payment_request_line_id) {
        const outflow = await bankOutflow(client, original.company_id, originalLines);
        if (outflow > 0.005) {
          await releasePayment(client, { companyId: original.company_id, lineId: original.payment_request_line_id, amount: outflow });
        }
      }

      // The original is deliberately left POSTED.
      //
      // It used to be set to status='reversed', which removed it from every
      // report filtering status='posted' while the reversing leg — posted —
      // stayed. Reversing a 100 credit to revenue therefore left revenue
      // reporting -100 instead of 0: the reversal counted, unopposed.
      //
      // A reversal offsets an entry; it does not un-post it. Both legs stay in
      // the ledger and net to zero, which is also what makes the audit trail
      // readable. "Reversed" is a RELATIONSHIP, recorded by the reversing
      // entry's reversal_of_id, and is derived for display (see is_reversed on
      // the list/get endpoints) rather than stored as a status.
      //
      // posted_at is likewise untouched — the previous code re-stamped the
      // original's posting time with the reversal's.
      await client.query('COMMIT');
      logVoucher(req, 'reverse', original.id, { ...original, lines: originalLines }, { reversed_by: reversal.entry_number, reversal_id: reversal.id });
      logVoucher(req, 'create', reversal.id, null, { ...reversal, lines: reversalLines });
      res.status(201).json({ ...reversal, lines: reversalLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /journal-entries/:id/reverse]', err.message);
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

// ─── POST /journal-entries/import — vouchers from Excel / Tally (27 Nov 26) ───
// Body: { vouchers: [{ ref, date, narration, lines: [{ account_id, debit, credit, narration }] }] }
// (the page reads the CSV and matches ledgers). All or nothing, in one
// transaction. Every voucher lands as a DRAFT — a second person posts it, as
// with any hand-made voucher. A voucher number already imported is refused, so
// the same file cannot be loaded twice.
router.post('/journal-entries/import', requirePermission('finance', 'add'), async (req, res) => {
  const companyId = cid(req);
  const vouchers = Array.isArray(req.body?.vouchers) ? req.body.vouchers : null;
  if (!vouchers?.length) return res.status(422).json({ error: 'No vouchers to import.' });
  if (vouchers.length > 2000) return res.status(422).json({ error: 'At most 2,000 vouchers per file.' });
  const problems = [];
  const refs = new Set();
  for (const [i, v] of vouchers.entries()) {
    const label = v.ref ? `Voucher ${v.ref}` : `Voucher ${i + 1}`;
    if (!v.ref || !String(v.ref).trim()) problems.push(`${label}: no voucher number`);
    else if (refs.has(String(v.ref).trim())) problems.push(`${label}: appears twice in the file`);
    refs.add(String(v.ref || '').trim());
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v.date || '')) problems.push(`${label}: date missing or unreadable`);
    const lines = Array.isArray(v.lines) ? v.lines : [];
    if (lines.length < 2) problems.push(`${label}: needs at least two lines`);
    if (!validateBalance(lines)) {
      const dr = lines.reduce((t, l) => t + (parseFloat(l.debit) || 0), 0), cr = lines.reduce((t, l) => t + (parseFloat(l.credit) || 0), 0);
      problems.push(`${label}: debit ${dr.toFixed(2)} and credit ${cr.toFixed(2)} do not match`);
    }
  }
  if (problems.length) return res.status(422).json({ error: 'The file has problems; nothing was imported.', problems: problems.slice(0, 50) });

  const { rows: dup } = await pool.query(
    `SELECT reference_id FROM journal_entries WHERE reference_type = 'import' AND deleted_at IS NULL
        AND reference_id = ANY($1::text[]) AND ($2::int IS NULL OR company_id = $2::int)`, [[...refs], companyId]);
  if (dup.length) return res.status(409).json({ code: 'ALREADY_IMPORTED',
    error: `${dup.length} voucher number(s) were imported before (${dup.slice(0, 5).map(d => d.reference_id).join(', ')}${dup.length > 5 ? '…' : ''}). Nothing was imported.` });

  const accountIds = [...new Set(vouchers.flatMap(v => v.lines.map(l => String(l.account_id))))];
  const { rows: accs } = await pool.query(
    `SELECT id, code, name FROM chart_of_accounts WHERE id::text = ANY($1::text[]) AND is_active = true
        AND ($2::int IS NULL OR company_id = $2::int OR company_id IS NULL)`, [accountIds, companyId]);
  const acc = new Map(accs.map(a => [String(a.id), a]));
  const missing = accountIds.filter(id => !acc.has(id));
  if (missing.length) return res.status(422).json({ error: `${missing.length} ledger(s) not found or inactive; nothing was imported.` });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = [];
    for (const v of vouchers) {
      const lockErr = await checkLockDate(companyId, v.date);
      if (lockErr) throw Object.assign(new Error(`Voucher ${v.ref}: ${lockErr}`), { status: 403 });
      const dr = v.lines.reduce((t, l) => t + (parseFloat(l.debit) || 0), 0);
      const cr = v.lines.reduce((t, l) => t + (parseFloat(l.credit) || 0), 0);
      const { rows: [e] } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, entry_type, reference_type, reference_id, status, total_debit, total_credit, company_id, created_by)
         VALUES ($1,$2,$3,'imported','import',$4,'draft',$5,$6,$7,$8) RETURNING *`,
        [await getNextEntryNumber(), v.date, v.narration || `Imported voucher ${v.ref}`, String(v.ref).trim(), dr, cr, companyId,
         req.user?.userId ?? req.user?.id ?? null]);
      const lines = [];
      for (const l of v.lines) {
        const a = acc.get(String(l.account_id));
        const { rows: [ln] } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [e.id, a.id, a.code, a.name, parseFloat(l.debit) || 0, parseFloat(l.credit) || 0, l.narration || null, companyId]);
        lines.push(ln);
      }
      created.push({ ...e, lines });
    }
    await client.query('COMMIT');
    for (const e of created) logVoucher(req, 'create', e.id, null, e);
    res.status(201).json({ imported: created.length, entries: created.map(e => ({ id: e.id, entry_number: e.entry_number, ref: e.reference_id })) });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(err.status || 500).json({ error: err.message });
  } finally { client.release(); }
});

// ─── GET /journal-entries/:id/history — the voucher's edit log ────────────────
// Who did what and when, with the values before and after. Also works for a
// deleted draft (its id is still in the log).
router.get('/journal-entries/:id/history', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.id, a.action_type AS action, a.created_at, a.old_data_json AS before, a.new_data_json AS after,
              a.user_id, COALESCE(e.name, u.name, u.email) AS by_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN employees e ON e.id = u.employee_id
        WHERE a.reference_type = 'journal_entry' AND a.reference_id = $1
          AND ($2::int IS NULL OR a.company_id = $2::int)
        ORDER BY COALESCE(a.new_data_json->>'_logged_at', a.old_data_json->>'_logged_at', a.created_at::text), a.id`, [String(req.params.id), cid(req)]);
    res.json(rows);
  } catch (err) {
    console.error('[GET /journal-entries/:id/history]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /journal-entries ──────────────────────────────────────────────────────
router.get('/journal-entries', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { date_from, date_to, account_id, status, reference_type, limit = 50, offset = 0 } = req.query;
    // A soft-deleted voucher is gone from the list as it is from the reports.
    let where = ['je.deleted_at IS NULL'];
    let params = [];
    let idx = 1;

    const companyId = cid(req);
    if (companyId) { where.push(`je.company_id = $${idx++}`); params.push(companyId); }
    if (date_from) { where.push(`je.entry_date >= $${idx++}`); params.push(date_from); }
    if (date_to) { where.push(`je.entry_date <= $${idx++}`); params.push(date_to); }
    // 'reversed' is no longer a status, so the UI's existing filter value is
    // translated to the derived relationship rather than silently matching zero
    // rows once the status stopped being written.
    if (status === 'reversed') {
      where.push(`EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = je.id AND r.deleted_at IS NULL)`);
    } else if (status) {
      where.push(`je.status = $${idx++}`); params.push(status);
    }
    if (reference_type) { where.push(`je.reference_type = $${idx++}`); params.push(reference_type); }
    if (account_id) { where.push(`je.id IN (SELECT entry_id FROM journal_lines WHERE account_id = $${idx++})`); params.push(account_id); }

    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    params.push(parseInt(limit));
    params.push(parseInt(offset));

    // is_reversed / reversed_by_number are derived from the reversing entry's
    // reversal_of_id. They replace the old status='reversed', which the UI used
    // for its badge and filter but which cost the original its place in reports.
    const { rows: entries } = await pool.query(
      `SELECT je.*,
              (rev.id IS NOT NULL AND rev.status = 'posted') AS is_reversed,
              (rev.id IS NOT NULL AND rev.status <> 'posted') AS reversal_pending,
              rev.status            AS reversal_status,
              rev.entry_number      AS reversed_by_number,
              rev.entry_date        AS reversed_on
         FROM journal_entries je
         LEFT JOIN journal_entries rev
                ON rev.reversal_of_id = je.id
               AND rev.deleted_at IS NULL
       ${whereClause} ORDER BY je.entry_date DESC, je.id DESC LIMIT $${idx++} OFFSET $${idx++}`,
      params
    );

    if (entries.length === 0) {
      return res.json({ entries: [], total: 0 });
    }

    // Fetch lines for all entries
    const entryIds = entries.map(e => e.id);
    const { rows: allLines } = await pool.query(
      `SELECT * FROM journal_lines WHERE entry_id = ANY($1)`,
      [entryIds]
    );
    const linesByEntry = allLines.reduce((acc, l) => {
      if (!acc[l.entry_id]) acc[l.entry_id] = [];
      acc[l.entry_id].push(l);
      return acc;
    }, {});

    const result = entries.map(e => ({ ...e, lines: linesByEntry[e.id] || [] }));
    res.json({ entries: result, total: result.length });
  } catch (err) {
    console.error('[GET /journal-entries]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /journal-entries/:id ─────────────────────────────────────────────────
// Registered after the literal /journal-entries above so the collection route is
// still reachable. JournalEntry.jsx's General Ledger drill-down calls this when
// an entry number is clicked — until now that click always failed, because only
// the list, PUT and DELETE by id existed.
router.get('/journal-entries/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const params = [req.params.id];
    let scope = '';
    if (companyId) { params.push(companyId); scope = ' AND je.company_id = $2'; }

    // is_reversed is derived from the reversing entry's reversal_of_id — the
    // original itself stays 'posted' so it keeps its place in the ledger (F06).
    const { rows: [entry] } = await pool.query(
      `SELECT je.*,
              (rev.id IS NOT NULL AND rev.status = 'posted') AS is_reversed,
              (rev.id IS NOT NULL AND rev.status <> 'posted') AS reversal_pending,
              rev.status           AS reversal_status,
              rev.entry_number     AS reversed_by_number,
              rev.entry_date       AS reversed_on
         FROM journal_entries je
         LEFT JOIN journal_entries rev
                ON rev.reversal_of_id = je.id
               AND rev.deleted_at IS NULL
        WHERE je.id = $1${scope}`,
      params
    );
    if (!entry) return res.status(404).json({ error: 'Journal entry not found' });

    // Account code/name come along so the viewer can render lines without a
    // second round trip per line.
    const { rows: lines } = await pool.query(
      `SELECT jl.*, coa.code AS account_code, coa.name AS account_name
         FROM journal_lines jl
         LEFT JOIN chart_of_accounts coa ON coa.id = jl.account_id
        WHERE jl.entry_id = $1
        ORDER BY jl.id`,
      [req.params.id]
    );

    res.json({ ...entry, lines });
  } catch (err) {
    console.error('[GET /journal-entries/:id]', err.message);
    respondError(res, err);
  }
});

// ─── GET /trial-balance ────────────────────────────────────────────────────────
router.get('/trial-balance', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const currentYear = new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
    const date_from = req.query.date_from || `${currentYear}-04-01`;
    const date_to = req.query.date_to || today;
    const companyId = cid(req);

    const { rows: accounts } = await pool.query(
      `SELECT * FROM chart_of_accounts WHERE is_active=true ${companyId ? 'AND (company_id = $1 OR company_id IS NULL)' : ''} ORDER BY code`,
      companyId ? [companyId] : []
    );
    if (accounts.length === 0) {
      return res.json({
        accounts_by_type: {}, grand_total_debit: 0, grand_total_credit: 0,
        grand_total_opening_debit: 0, grand_total_opening_credit: 0,
        grand_total_closing_debit: 0, grand_total_closing_credit: 0,
        balanced: true, integrity_basis: 'closing_balances',
        date_range: { date_from: req.query.date_from, date_to: req.query.date_to }
      });
    }

    const jeCidFilter = companyId ? `AND je.company_id = ${companyId}` : '';
    const { rows: openingMovements } = await pool.query(
      `SELECT jl.account_id,
              COALESCE(SUM(jl.debit), 0) AS opening_debit,
              COALESCE(SUM(jl.credit), 0) AS opening_credit
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE je.status='posted' AND je.entry_date < $1 ${jeCidFilter}
       GROUP BY jl.account_id`,
      [date_from]
    );
    const openingMovMap = openingMovements.reduce((acc, m) => { acc[m.account_id] = m; return acc; }, {});

    const { rows: movements } = await pool.query(
      `SELECT jl.account_id,
              COALESCE(SUM(jl.debit), 0) AS movement_debit,
              COALESCE(SUM(jl.credit), 0) AS movement_credit
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE je.status='posted' AND je.entry_date BETWEEN $1 AND $2 ${jeCidFilter}
       GROUP BY jl.account_id`,
      [date_from, date_to]
    );
    const movMap = movements.reduce((acc, m) => { acc[m.account_id] = m; return acc; }, {});

    const accountsByType = {};
    let grand_total_debit = 0;
    let grand_total_credit = 0;
    let grand_total_opening_debit = 0;
    let grand_total_opening_credit = 0;
    let grand_total_closing_debit = 0;
    let grand_total_closing_credit = 0;

    for (const acc of accounts) {
      const mov = movMap[acc.id] || { movement_debit: 0, movement_credit: 0 };
      const openMov = openingMovMap[acc.id] || { opening_debit: 0, opening_credit: 0 };
      const mDr = parseFloat(mov.movement_debit) || 0;
      const mCr = parseFloat(mov.movement_credit) || 0;
      const preDr = parseFloat(openMov.opening_debit) || 0;
      const preCr = parseFloat(openMov.opening_credit) || 0;
      const baseOpening = parseFloat(acc.opening_balance) || 0;
      const isDebitNormal = ['Asset', 'Expense'].includes(acc.account_type);

      // `opening_balance` and `closing_balance` are NATURAL balances: positive
      // means the account sits on its own normal side. Converting one back to a
      // DR/CR column therefore depends on which side that is — a revenue account
      // with a natural +1000 is a CREDIT of 1000, not a debit.
      //
      // Placing every positive natural balance in the debit column put revenue,
      // liabilities and equity on the wrong side, so a clean Dr 100 / Cr 100 book
      // reported closing debit 200, closing credit 0 and balanced:false.
      const toDrCr = (natural) => {
        const amount = Math.abs(natural);
        const onNormalSide = natural >= 0;
        const isDr = isDebitNormal ? onNormalSide : !onNormalSide;
        return isDr ? { dr: amount, cr: 0 } : { dr: 0, cr: amount };
      };

      const opening_balance = isDebitNormal
        ? baseOpening + preDr - preCr
        : baseOpening - preDr + preCr;

      const { dr: opening_dr, cr: opening_cr } = toDrCr(opening_balance);

      const closing_balance = isDebitNormal
        ? opening_balance + mDr - mCr
        : opening_balance - mDr + mCr;

      const { dr: closing_dr, cr: closing_cr } = toDrCr(closing_balance);

      grand_total_debit += mDr;
      grand_total_credit += mCr;
      grand_total_opening_debit += opening_dr;
      grand_total_opening_credit += opening_cr;
      grand_total_closing_debit += closing_dr;
      grand_total_closing_credit += closing_cr;

      if (!accountsByType[acc.account_type]) accountsByType[acc.account_type] = [];
      accountsByType[acc.account_type].push({
        id: acc.id,
        account_code: acc.code,
        account_name: acc.name,
        account_type: acc.account_type,
        opening_dr,
        opening_cr,
        movement_debit: mDr,
        movement_credit: mCr,
        closing_dr,
        closing_cr,
      });
    }

    const balanced = Math.abs(grand_total_closing_debit - grand_total_closing_credit) <= 0.01;
    res.json({
      accounts_by_type: accountsByType,
      grand_total_debit,
      grand_total_credit,
      grand_total_opening_debit,
      grand_total_opening_credit,
      grand_total_closing_debit,
      grand_total_closing_credit,
      balanced,
      integrity_basis: 'closing_balances',
      date_range: { date_from, date_to }
    });
  } catch (err) {
    console.error('[GET /trial-balance]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /profit-loss ──────────────────────────────────────────────────────────
router.get('/profit-loss', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const currentYear = new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
    const period_from = req.query.period_from || `${currentYear}-04-01`;
    const period_to = req.query.period_to || today;
    const { compare_from, compare_to } = req.query;
    const companyId = cid(req);
    const jeCidFilter = companyId ? `AND je.company_id = ${parseInt(companyId)}` : '';
    const coaCidFilter = companyId ? `AND (coa.company_id = ${parseInt(companyId)} OR coa.company_id IS NULL)` : '';
    // 1 Dec 26: ?cost_center_id / ?department / ?project_id narrow the lines
    // (Financial Reports filters) — current and comparison period alike.
    const dims = await resolveLedgerDims(req.query, companyId);
    const d = dimsSql(dims, 3);

    async function computePL(from, to) {
      const { rows } = await pool.query(
        `SELECT coa.id, coa.code AS account_code, coa.name AS account_name, coa.account_type, coa.sub_type,
                COALESCE(SUM(p.total_debit),0) AS total_debit,
                COALESCE(SUM(p.total_credit),0) AS total_credit
         FROM chart_of_accounts coa
         LEFT JOIN (
           SELECT jl.account_id,
                  SUM(jl.debit) AS total_debit,
                  SUM(jl.credit) AS total_credit
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.status='posted' AND je.entry_date BETWEEN $1 AND $2 ${jeCidFilter}${d.sql}
           GROUP BY jl.account_id
         ) p ON p.account_id = coa.id
         WHERE coa.account_type IN ('Revenue','Expense') ${coaCidFilter}
         GROUP BY coa.id, coa.code, coa.name, coa.account_type, coa.sub_type
         ORDER BY coa.code`,
        [from, to, ...d.params]
      );

      const revenue_accounts = [];
      const expense_accounts = [];
      let total_revenue = 0, cogs = 0, total_opex = 0, other_income = 0;

      for (const r of rows) {
        const dr = parseFloat(r.total_debit);
        const cr = parseFloat(r.total_credit);
        if (r.account_type === 'Revenue') {
          const net = cr - dr;
          if (r.sub_type === 'other') {
            other_income += net;
          } else {
            total_revenue += net;
          }
          revenue_accounts.push({ ...r, net_amount: net });
        } else {
          const net = dr - cr;
          if (r.sub_type === 'cogs') {
            cogs += net;
          } else {
            total_opex += net;
          }
          expense_accounts.push({ ...r, net_amount: net });
        }
      }

      const gross_profit = total_revenue - cogs;
      const operating_profit = gross_profit - total_opex;
      const net_profit = operating_profit + other_income;
      // `cogs_accounts` is returned alongside the `cogs` total so a caller can
      // list the accounts behind it. Without it the only way to show COGS lines
      // was to re-query, and the Reports page had no per-line source at all.
      return {
        revenue_accounts,
        total_revenue,
        cogs,
        cogs_accounts: expense_accounts.filter(e => e.sub_type === 'cogs'),
        gross_profit,
        operating_expenses: expense_accounts.filter(e => e.sub_type !== 'cogs'),
        total_opex,
        operating_profit,
        other_income,
        net_profit,
      };
    }

    const current = await computePL(period_from, period_to);

    // Monthly chart for last 12 months
    const { rows: monthly } = await pool.query(
      `SELECT DATE_TRUNC('month', je.entry_date) AS month,
              SUM(CASE WHEN coa.account_type='Revenue' THEN jl.credit - jl.debit ELSE 0 END) AS revenue,
              SUM(CASE WHEN coa.account_type='Expense' THEN jl.debit - jl.credit ELSE 0 END) AS expense
       FROM journal_lines jl
       JOIN journal_entries je ON je.id=jl.entry_id AND je.status='posted'
       JOIN chart_of_accounts coa ON coa.id=jl.account_id
       WHERE je.entry_date >= NOW() - INTERVAL '12 months' ${jeCidFilter}
       GROUP BY 1 ORDER BY 1`
    );
    const monthly_chart = monthly.map(m => ({
      month: new Date(m.month).toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }),
      revenue: parseFloat(m.revenue) || 0,
      expense: parseFloat(m.expense) || 0,
      profit: (parseFloat(m.revenue) || 0) - (parseFloat(m.expense) || 0),
    }));

    let comparison = null;
    if (compare_from && compare_to) {
      comparison = await computePL(compare_from, compare_to);
    }

    res.json({ ...current, comparison, monthly_chart, filtered: !!dims, period_range: { from: period_from, to: period_to } });
  } catch (err) {
    console.error('[GET /profit-loss]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /balance-sheet ────────────────────────────────────────────────────────
// Thin wrapper over the shared dated snapshot. The computation that used to
// live inline here is now balanceSheet.service.js, so /statements/balance-sheet
// and the CSV export produce the same figures instead of three different ones.
router.get('/balance-sheet', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const as_of_date = req.query.as_of_date || new Date().toISOString().split('T')[0];
    const bs = await computeBalanceSheet(pool, { asOfDate: as_of_date, companyId: cid(req) });
    res.json(bs);
  } catch (err) {
    console.error('[GET /balance-sheet]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ─── GET /general-ledger/:accountId ───────────────────────────────────────────
router.get('/general-ledger/:accountId', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { accountId } = req.params;
    const today = new Date().toISOString().split('T')[0];
    const currentYear = new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
    const date_from = req.query.date_from || `${currentYear}-04-01`;
    const date_to = req.query.date_to || today;
    const companyId = cid(req);
    const jeCidFilter = companyId ? `AND je.company_id = ${parseInt(companyId)}` : '';

    const { rows: accRows } = await pool.query('SELECT * FROM chart_of_accounts WHERE id=$1', [accountId]);
    if (accRows.length === 0) return res.status(404).json({ error: 'Account not found.' });
    const account = accRows[0];

    // Opening balance = account opening_balance + transactions before date_from
    const { rows: preTx } = await pool.query(
      `SELECT COALESCE(SUM(jl.debit),0) AS dr, COALESCE(SUM(jl.credit),0) AS cr
       FROM journal_lines jl
       JOIN journal_entries je ON je.id=jl.entry_id
       WHERE jl.account_id=$1 AND je.status='posted' AND je.entry_date < $2 ${jeCidFilter}`,
      [accountId, date_from]
    );
    const baseOpening = parseFloat(account.opening_balance) || 0;
    const preDr = parseFloat(preTx[0].dr) || 0;
    const preCr = parseFloat(preTx[0].cr) || 0;
    let opening_balance;
    if (['Asset', 'Expense'].includes(account.account_type)) {
      opening_balance = baseOpening + preDr - preCr;
    } else {
      opening_balance = baseOpening - preDr + preCr;
    }

    const { rows: txRows } = await pool.query(
      `SELECT jl.*, je.entry_date, je.entry_number, je.description AS je_description, je.reference_type, je.reference_id
       FROM journal_lines jl
       JOIN journal_entries je ON je.id=jl.entry_id
       WHERE jl.account_id=$1 AND je.status='posted' AND je.entry_date BETWEEN $2 AND $3 ${jeCidFilter}
       ORDER BY je.entry_date, je.id`,
      [accountId, date_from, date_to]
    );

    let running = opening_balance;
    const isDebitNormal = ['Asset', 'Expense'].includes(account.account_type);
    const getIndicator = (balance) => {
      if (Math.abs(balance) <= 0.01) {
        return isDebitNormal ? 'DR' : 'CR';
      }
      if (isDebitNormal) {
        return balance > 0 ? 'DR' : 'CR';
      }
      return balance > 0 ? 'CR' : 'DR';
    };
    const transactions = txRows.map(tx => {
      const dr = parseFloat(tx.debit) || 0;
      const cr = parseFloat(tx.credit) || 0;
      if (isDebitNormal) {
        running = running + dr - cr;
      } else {
        running = running - dr + cr;
      }
      return {
        ...tx,
        running_balance: running,
        balance_indicator: getIndicator(running),
      };
    });

    const closing_balance = running;
    res.json({ account, opening_balance, transactions, closing_balance, date_range: { date_from, date_to } });
  } catch (err) {
    console.error('[GET /general-ledger/:accountId]', err.message);
    respondError(res, err);
  }
});

// ─── GET /chart-of-accounts ────────────────────────────────────────────────────
router.get('/chart-of-accounts', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows } = await pool.query(
      `SELECT * FROM chart_of_accounts
       WHERE is_active = true
         ${companyId ? 'AND (company_id = $1 OR company_id IS NULL)' : ''}
       ORDER BY code`,
      companyId ? [companyId] : []
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /periods ──────────────────────────────────────────────────────────────
router.get('/periods', requirePermission('finance', 'view'), async (req, res) => {
  try {
    // This listing is the twin of finance.controller.js getPeriods, which is
    // scoped. This copy was not, so every accounting period of every tenant came
    // back to any caller with finance:view. Reachable at BOTH /api/accounting
    // and /api/finance/accounting, which is why fixing only the /finance copy
    // left the hole open.
    const { rows } = await pool.query(
      `SELECT * FROM accounting_periods
        WHERE ($1::int IS NULL OR company_id = $1)
        ORDER BY start_date DESC`,
      [cid(req)]
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /periods/:id/close ───────────────────────────────────────────────────
// The same handler as /finance/periods/:id/close. This route had its own copy of
// the close logic, which skipped the checklist and the lock-date sync.
router.post('/periods/:id/close', requirePermission('finance', 'approve'), closePeriod);

// ─── PUT /journal-entries/:id ─────────────────────────────────────────────────
router.put('/journal-entries/:id', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const { entry_date, description, lines, reference_type, reference_id } = req.body;
    const companyId = cid(req);

    const { rows: entries } = await pool.query('SELECT * FROM journal_entries WHERE id=$1 AND deleted_at IS NULL', [id]);
    if (entries.length === 0) return res.status(404).json({ error: 'Journal entry not found.' });
    const entry = entries[0];
    if (companyId && parseInt(entry.company_id) !== parseInt(companyId)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (entry.status !== 'draft') {
      return res.status(400).json({ error: `Only draft entries can be edited. Current status: '${entry.status}'.` });
    }
    const editPair = await reversalPairOf(pool, entry);
    if (editPair) {
      return res.status(409).json({ code: 'REVERSAL_PAIR_LOCKED',
        error: `This entry is the ${editPair.role} of a reversal pair; editing it would break the pair.` });
    }
    if (!lines || lines.length === 0) return res.status(400).json({ error: 'At least one line is required.' });

    // An edit may not move a draft into (or out of) a locked date.
    for (const d of [entry.entry_date, entry_date].filter(Boolean)) {
      const lockErr = await checkLockDate(companyId, d);
      if (lockErr) return res.status(403).json({ error: lockErr, code: 'PERIOD_LOCKED' });
    }

    for (const line of lines) {
      const { rows } = await pool.query(
        `SELECT id, code, name FROM chart_of_accounts
          WHERE id = $1 AND is_active = true
            AND ($2::int IS NULL OR company_id = $2::int OR company_id IS NULL)`,
        [line.account_id, companyId]
      );
      if (rows.length === 0) return res.status(400).json({ error: `Account ${line.account_id} not found or inactive.` });
      line._account_code = rows[0].code;
      line._account_name = rows[0].name;
    }

    if (!validateBalance(lines)) {
      const sumDebit  = lines.reduce((s, l) => s + parseFloat(l.debit  || 0), 0);
      const sumCredit = lines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);
      return res.status(400).json({ error: `Entry not balanced. Debit: ${sumDebit}, Credit: ${sumCredit}` });
    }

    const ccErr = await resolveLineCostCentres(lines, companyId);
    if (ccErr) return res.status(422).json({ error: ccErr });

    const payLineId = req.body.payment_request_line_id !== undefined ? (req.body.payment_request_line_id || null) : entry.payment_request_line_id;
    const lineProblem = await voucherLineProblem(entry.company_id ?? companyId, lines, payLineId);
    if (lineProblem) return res.status(lineProblem.status).json(lineProblem.body);

    const totalDebit  = lines.reduce((s, l) => s + parseFloat(l.debit  || 0), 0);
    const totalCredit = lines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);

    await captureEntryBefore(req, entry);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: updated } = await client.query(
        `UPDATE journal_entries SET entry_date=$1, description=$2, total_debit=$3, total_credit=$4,
                reference_type=$6, reference_id=$7, payment_request_line_id=$8 WHERE id=$5 RETURNING *`,
        [entry_date || entry.entry_date, description ?? entry.description, totalDebit, totalCredit, id,
         reference_type !== undefined ? (reference_type || null) : entry.reference_type,
         reference_id !== undefined ? (reference_id == null || reference_id === '' ? null : String(reference_id)) : entry.reference_id,
         /^\d+$/.test(String(payLineId ?? '')) ? payLineId : null]
      );
      await client.query('DELETE FROM journal_lines WHERE entry_id=$1', [id]);
      const insertedLines = [];
      for (const line of lines) {
        const { rows: lr } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id, cost_center_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [id, line.account_id, line._account_code, line._account_name,
           parseFloat(line.debit || 0), parseFloat(line.credit || 0), line.narration || null,
           line.cost_centre || null, line.project_id || null, companyId, line._cost_center_id ?? null]
        );
        insertedLines.push(lr[0]);
      }
      await client.query('COMMIT');
      logVoucher(req, 'update', id, req._auditBefore ?? entry, { ...updated[0], lines: insertedLines });
      res.json({ ...updated[0], lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[PUT /journal-entries/:id]', err.message);
    res.status(err.status && err.status < 500 ? err.status : 500).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
});

// ─── DELETE /journal-entries/:id ──────────────────────────────────────────────
router.delete('/journal-entries/:id', requirePermission('finance', 'delete'), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = cid(req);

    const { rows: entries } = await pool.query('SELECT * FROM journal_entries WHERE id=$1', [id]);
    if (entries.length === 0) return res.status(404).json({ error: 'Journal entry not found.' });
    const entry = entries[0];
    if (companyId && parseInt(entry.company_id) !== parseInt(companyId)) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    if (entry.status !== 'draft') {
      return res.status(400).json({ error: `Only draft entries can be deleted. Current status: '${entry.status}'.` });
    }
    const deletePair = await reversalPairOf(pool, entry);
    if (deletePair) {
      return res.status(409).json({ code: 'REVERSAL_PAIR_LOCKED',
        error: `This entry is the ${deletePair.role} of a reversal pair; deleting it would break the pair.` });
    }

    await captureEntryBefore(req, entry);

    await pool.query('DELETE FROM journal_lines WHERE entry_id=$1', [id]);
    await pool.query('DELETE FROM journal_entries WHERE id=$1', [id]);
    logVoucher(req, 'delete', id, req._auditBefore ?? entry, null);
    res.json({ message: 'Draft entry deleted successfully.' });
  } catch (err) {
    console.error('[DELETE /journal-entries/:id]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /auto-entries/from-invoice/:invoiceId ────────────────────────────────
router.post('/auto-entries/from-invoice/:invoiceId', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const companyId = cid(req);
    const { rows: invoices } = await pool.query(
      `SELECT id, invoice_number, invoice_date, subtotal, tax_amount, total_amount
       FROM invoices
       WHERE id = $1`,
      [invoiceId]
    );
    if (invoices.length === 0) {
      return res.status(404).json({ error: 'Invoice not found.' });
    }
    const invoice = invoices[0];
    const base_amount = parseFloat(invoice.subtotal) || 0;
    const tax_amount = parseFloat(invoice.tax_amount) || 0;
    const total_amount = parseFloat(invoice.total_amount) || (base_amount + tax_amount);

    const { rows: accounts } = await pool.query(
      `SELECT id, code, name FROM chart_of_accounts WHERE code IN ('1002','4001','2002')`
    );
    const accMap = accounts.reduce((m, a) => { m[a.code] = a; return m; }, {});
    if (!accMap['1002'] || !accMap['4001'] || !accMap['2002']) {
      return res.status(400).json({ error: 'Required chart of accounts for invoice auto-entry is not configured (1002, 4001, 2002).' });
    }

    const lines = [
      { account_id: accMap['1002'].id, _account_code: '1002', _account_name: accMap['1002'].name, debit: total_amount, credit: 0, narration: `Invoice ${invoice.invoice_number || invoiceId} - Accounts Receivable` },
      { account_id: accMap['4001'].id, _account_code: '4001', _account_name: accMap['4001'].name, debit: 0, credit: base_amount, narration: `Invoice ${invoice.invoice_number || invoiceId} - Revenue` },
    ];
    if (tax_amount > 0) {
      lines.push({ account_id: accMap['2002'].id, _account_code: '2002', _account_name: accMap['2002'].name, debit: 0, credit: tax_amount, narration: `Invoice ${invoice.invoice_number || invoiceId} - GST Payable` });
    }
    if (!validateBalance(lines)) {
      return res.status(400).json({ error: 'Auto-generated invoice journal is not balanced.' });
    }

    const entry_number = await getNextEntryNumber();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: entryRows } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, reference_type, reference_id, status, total_debit, total_credit, company_id)
         VALUES ($1, $2, $3, 'invoice', $4, 'draft', $5, $6, $7) RETURNING *`,
        [entry_number, invoice.invoice_date || new Date().toISOString().split('T')[0], `Auto-entry: Invoice ${invoice.invoice_number || invoiceId}`, parseInt(invoice.id), total_amount, total_amount, companyId]
      );
      const entry = entryRows[0];
      const insertedLines = [];
      for (const line of lines) {
        const { rows: lr } = await client.query(
          // company_id is carried onto the LINE, not just the entry. A tenant-less
          // GL line is invisible to every read scoped `company_id = $1` and visible
          // to all of them under `OR company_id IS NULL`.
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [entry.id, line.account_id, line._account_code, line._account_name, line.debit, line.credit, line.narration, companyId]
        );
        insertedLines.push(lr[0]);
      }
      await client.query('COMMIT');
      res.status(201).json({ ...entry, lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /auto-entries/from-invoice]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /auto-entries/from-payment/:paymentId ────────────────────────────────
router.post('/auto-entries/from-payment/:paymentId', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { paymentId } = req.params;
    const companyId = cid(req);
    const { rows: payments } = await pool.query(
      `SELECT id, payment_number, payment_date, amount
       FROM payments
       WHERE id = $1`,
      [paymentId]
    );
    if (payments.length === 0) {
      return res.status(404).json({ error: 'Payment not found.' });
    }
    const payment = payments[0];
    const amount = parseFloat(payment.amount) || 0;
    if (amount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero for auto-entry.' });
    }

    const { rows: accounts } = await pool.query(
      `SELECT id, code, name FROM chart_of_accounts WHERE code IN ('1001','1002')`
    );
    const accMap = accounts.reduce((m, a) => { m[a.code] = a; return m; }, {});
    if (!accMap['1001'] || !accMap['1002']) {
      return res.status(400).json({ error: 'Required chart of accounts for payment auto-entry is not configured (1001, 1002).' });
    }
    const lines = [
      { account_id: accMap['1001'].id, code: '1001', name: accMap['1001'].name, debit: amount, credit: 0, narration: `Payment ${payment.payment_number || paymentId} received` },
      { account_id: accMap['1002'].id, code: '1002', name: accMap['1002'].name, debit: 0, credit: amount, narration: `Accounts Receivable cleared: Payment ${payment.payment_number || paymentId}` },
    ];
    if (!validateBalance(lines)) {
      return res.status(400).json({ error: 'Auto-generated payment journal is not balanced.' });
    }

    const entry_number = await getNextEntryNumber();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: entryRows } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, reference_type, reference_id, status, total_debit, total_credit, company_id)
         VALUES ($1, $2, $3, 'payment', $4, 'draft', $5, $6, $7) RETURNING *`,
        [entry_number, payment.payment_date || new Date().toISOString().split('T')[0], `Auto-entry: Payment ${payment.payment_number || paymentId}`, parseInt(payment.id), amount, amount, companyId]
      );
      const entry = entryRows[0];
      const insertedLines = [];
      for (const line of lines) {
        const { rows: lr } = await client.query(
          // company_id is carried onto the LINE, not just the entry. A tenant-less
          // GL line is invisible to every read scoped `company_id = $1` and visible
          // to all of them under `OR company_id IS NULL`.
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [entry.id, line.account_id, line.code, line.name, line.debit, line.credit, line.narration, companyId]
        );
        insertedLines.push(lr[0]);
      }
      await client.query('COMMIT');
      res.status(201).json({ ...entry, lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /auto-entries/from-payment]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /auto-entries/from-bill/:billId ─────────────────────────────────────
router.post('/auto-entries/from-bill/:billId', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { billId } = req.params;
    const companyId = cid(req);
    const { rows: bills } = await pool.query(
      `SELECT id, bill_number, bill_date, subtotal, tax_amount, total_amount
       FROM bills
       WHERE id = $1`,
      [billId]
    );
    if (bills.length === 0) {
      return res.status(404).json({ error: 'Bill not found.' });
    }
    const bill = bills[0];
    const base_amount = parseFloat(bill.subtotal) || 0;
    const tax_amount = parseFloat(bill.tax_amount) || 0;
    const total_amount = parseFloat(bill.total_amount) || (base_amount + tax_amount);

    const { rows: accounts } = await pool.query(
      `SELECT id, code, name FROM chart_of_accounts WHERE code IN ('5001','1040','2001')`
    );
    const accMap = accounts.reduce((m, a) => { m[a.code] = a; return m; }, {});
    if (!accMap['5001'] || !accMap['2001']) {
      return res.status(400).json({ error: 'Required chart of accounts for bill auto-entry is not configured (5001, 2001).' });
    }
    const lines = [
      { account_id: accMap['5001'].id, code: '5001', name: accMap['5001'].name, debit: base_amount, credit: 0, narration: `Bill ${bill.bill_number || billId} - Expense/Purchase` },
      ...(accMap['1040'] && tax_amount > 0 ? [{ account_id: accMap['1040'].id, code: '1040', name: accMap['1040'].name, debit: tax_amount, credit: 0, narration: `Bill ${bill.bill_number || billId} - GST Input Tax Credit` }] : []),
      { account_id: accMap['2001'].id, code: '2001', name: accMap['2001'].name, debit: 0, credit: total_amount, narration: `Bill ${bill.bill_number || billId} - Accounts Payable` },
    ];
    if (!validateBalance(lines)) {
      return res.status(400).json({ error: 'Auto-generated bill journal is not balanced.' });
    }

    const entry_number = await getNextEntryNumber();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: entryRows } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, description, reference_type, reference_id, status, total_debit, total_credit, company_id)
         VALUES ($1, $2, $3, 'bill', $4, 'draft', $5, $6, $7) RETURNING *`,
        [entry_number, bill.bill_date || new Date().toISOString().split('T')[0], `Auto-entry: Bill ${bill.bill_number || billId}`, parseInt(bill.id), total_amount, total_amount, companyId]
      );
      const entry = entryRows[0];
      const insertedLines = [];
      for (const line of lines) {
        const { rows: lr } = await client.query(
          // company_id is carried onto the LINE, not just the entry. A tenant-less
          // GL line is invisible to every read scoped `company_id = $1` and visible
          // to all of them under `OR company_id IS NULL`.
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [entry.id, line.account_id, line.code, line.name, line.debit, line.credit, line.narration, companyId]
        );
        insertedLines.push(lr[0]);
      }
      await client.query('COMMIT');
      res.status(201).json({ ...entry, lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /auto-entries/from-bill]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /year-end-close ─────────────────────────────────────────────────────
// Closes the financial year: transfers net P&L to Retained Earnings (3002) and locks all FY periods.
router.post('/year-end-close', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { financial_year } = req.body; // e.g. "2025-26"
    if (!financial_year) return res.status(400).json({ error: 'financial_year is required (e.g. "2025-26")' });

    const [startYearStr, endYearShort] = financial_year.split('-');
    const startYear = parseInt(startYearStr, 10);
    if (isNaN(startYear)) return res.status(400).json({ error: 'Invalid financial_year format. Use "YYYY-YY" e.g. "2025-26"' });
    const fyStart = `${startYear}-04-01`;
    const fyEnd   = `${startYear + 1}-03-31`;
    const companyId = cid(req);
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const jeCidFilter = companyId ? `AND je.company_id = ${parseInt(companyId)}` : '';
    const coaCidFilter = companyId ? `AND (coa.company_id = ${parseInt(companyId)} OR coa.company_id IS NULL)` : '';

    // Refuse to close twice. The closing journal moves the whole year's P&L, so a
    // second run would move it again and double Retained Earnings.
    const { rows: priorClose } = await pool.query(
      `SELECT entry_number FROM journal_entries je
        WHERE je.reference_type = 'year_end_close'
          AND je.entry_date = $1
          AND je.status = 'posted'
          AND je.deleted_at IS NULL
          ${jeCidFilter}
        LIMIT 1`,
      [fyEnd]
    );
    if (priorClose.length) {
      return res.status(409).json({
        error: `FY ${financial_year} is already closed by journal ${priorClose[0].entry_number}. Reverse that entry before closing again.`,
      });
    }

    // The FY period's saved checklist must have its critical tasks ticked
    // (1 Dec 26) — the same rule as a monthly close.
    const { rows: [fyPeriod] } = await pool.query(
      `SELECT * FROM accounting_periods
        WHERE start_date = $1 AND end_date = $2 AND ($3::int IS NULL OR company_id = $3::int) LIMIT 1`,
      [fyStart, fyEnd, companyId]);
    if (!fyPeriod) {
      return res.status(404).json({ code: 'NO_FY_PERIOD', error: `There is no accounting period for FY ${financial_year}.` });
    }
    if (fyPeriod.status !== 'open') {
      return res.status(409).json({ code: 'FY_CLOSED', error: `FY ${financial_year} is already closed.` });
    }
    await assertReadyToClose(pool, fyPeriod, 'year');

    // Check no open draft entries in this FY
    // `jeCidFilter` is written against the alias `je`, so the table must carry it.
    const { rows: drafts } = await pool.query(
      `SELECT COUNT(*) FROM journal_entries je
        WHERE je.status = 'draft' AND je.entry_date BETWEEN $1 AND $2 ${jeCidFilter}`,
      [fyStart, fyEnd]
    );
    if (parseInt(drafts[0].count) > 0) {
      return res.status(400).json({ error: `${drafts[0].count} draft journal entries exist in FY ${financial_year}. Post or delete them before closing the year.` });
    }

    // Calculate net P&L for the FY
    const { rows: plRows } = await pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN LOWER(coa.account_type) IN ('revenue','income') THEN jl.credit - jl.debit ELSE 0 END), 0) -
         COALESCE(SUM(CASE WHEN LOWER(coa.account_type) = 'expense' THEN jl.debit - jl.credit ELSE 0 END), 0) AS net_profit
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'posted' AND je.deleted_at IS NULL AND je.entry_date BETWEEN $1 AND $2 ${jeCidFilter}
       JOIN chart_of_accounts coa ON coa.id = jl.account_id ${coaCidFilter}
       WHERE LOWER(coa.account_type) IN ('revenue', 'income', 'expense')`,
      [fyStart, fyEnd]
    );
    const netProfit = parseFloat(plRows[0]?.net_profit) || 0;

    // Look up account IDs for 3002 (Retained Earnings) and 3004 (Current Year P/L)
    // `coaCidFilter` is written against the alias `coa`, so the table must carry it.
    const { rows: accts } = await pool.query(
      `SELECT coa.id, coa.code, coa.name FROM chart_of_accounts coa
        WHERE coa.code IN ('3002','3004') AND coa.is_active = true ${coaCidFilter}`
    );
    const acctMap = accts.reduce((m, a) => { m[a.code] = a; return m; }, {});
    if (!acctMap['3002']) return res.status(400).json({ error: 'Account 3002 (Retained Earnings) not found in Chart of Accounts. Add it before year-end close.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Create closing journal entry: transfer P&L to Retained Earnings
      // If net profit > 0: DR 3004 (Current Year P/L) / CR 3002 (Retained Earnings)
      // If net loss < 0:   DR 3002 (Retained Earnings) / CR 3004 (Current Year P/L)
      const entryNumber = await nextAccountingJournalNumber(client);
      const absProfit = Math.abs(netProfit);
      const { rows: [je] } = await client.query(
        `INSERT INTO journal_entries
           (entry_number, entry_date, entry_type, description, reference_type, status, is_posted, posted_at, total_debit, total_credit, company_id, created_by)
         VALUES ($1, $2, 'YearEndClose', $3, 'year_end_close', 'posted', true, NOW(), $4, $4, $5, $6) RETURNING *`,
        [
          entryNumber,
          fyEnd,
          `Year-end closing entry — FY ${financial_year} (Net ${netProfit >= 0 ? 'Profit' : 'Loss'}: ₹${absProfit.toFixed(2)})`,
          absProfit,
          companyId,
          userId,
        ]
      );

      if (netProfit !== 0) {
        const re = acctMap['3002'];
        const pl = acctMap['3004'];
        // Debit side
        await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1, $2, $3, $4, $5, 0, $6, $7)`,
          [je.id, netProfit > 0 ? (pl?.id ?? null) : re.id,
           netProfit > 0 ? '3004' : '3002',
           netProfit > 0 ? (pl?.name ?? 'Current Year Profit/Loss') : re.name,
           absProfit,
           `Year-end close FY ${financial_year}`, companyId]
        );
        // Credit side
        await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
          [je.id, netProfit > 0 ? re.id : (pl?.id ?? null),
           netProfit > 0 ? '3002' : '3004',
           netProfit > 0 ? re.name : (pl?.name ?? 'Current Year Profit/Loss'),
           absProfit,
           `Year-end close FY ${financial_year}`, companyId]
        );
      }

      // Close all open periods in this FY — this company's periods only.
      // Without the company predicate, closing one company's year locked every
      // other company's periods over the same dates.
      await client.query(
        `UPDATE accounting_periods SET status='closed', closed_by=$1, closed_at=NOW(),
                period_summary = CASE WHEN id = $5 THEN $6::jsonb ELSE period_summary END
          WHERE start_date >= $2 AND end_date <= $3 AND status='open'
            AND ($4::int IS NULL OR company_id = $4::int)`,
        [userId, fyStart, fyEnd, companyId, fyPeriod.id, JSON.stringify({ net_income: netProfit, closing_entry: entryNumber })]
      );
      // Periods are the one lock: move the lock date to the end of the run of
      // closed periods.
      await syncLockDate(client, fyPeriod.company_id);

      // chart_of_accounts.opening_balance is deliberately NOT touched here.
      // The closing journal above already moves the year's P&L into Retained
      // Earnings, and every report adds `opening_balance` on top of posted
      // journal movements — so bumping the master column counted the same
      // profit twice from the next report run onwards.

      await client.query('COMMIT');
      res.json({
        success: true,
        financial_year,
        net_profit: netProfit,
        journal_entry_number: je.entry_number,
        message: `Year-end close complete for FY ${financial_year}. Net ${netProfit >= 0 ? 'profit' : 'loss'} of ₹${absProfit.toFixed(2)} transferred to Retained Earnings.`,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /year-end-close]', err.message);
    res.status(err.status || 500).json({ error: err.message, code: err.code });
  }
});

// ─── POST /opening-balances ────────────────────────────────────────────────────
// Sets opening balances when migrating from a legacy system.
// Accepts an array of { account_id, balance } and creates ONE dated
// "Opening Balance" journal entry. That journal is the only source of the
// opening position.
//
// It deliberately does NOT also write chart_of_accounts.opening_balance.
// Every report in this file derives opening as `chart_of_accounts.opening_balance`
// PLUS posted journal movements before the from-date (see GET /trial-balance and
// GET /ledger), so writing both made the same opening balance count twice in any
// report whose range starts after as_of_date. The master column also stored
// Math.abs(balance), which silently discarded the sign of a contra account.
//
// Balance sign convention: positive = debit-normal accounts carry debit balance,
// credit-normal accounts carry credit balance. Pass a negative value to indicate
// the opposite (e.g., a contra-asset with a credit balance sends a negative number).
router.post('/opening-balances', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { as_of_date, balances, description } = req.body;
    if (!as_of_date) return res.status(400).json({ error: 'as_of_date is required' });
    if (!Array.isArray(balances) || balances.length === 0) {
      return res.status(400).json({ error: 'balances must be a non-empty array of { account_id, balance }' });
    }
    const companyId = cid(req);

    // One opening position per company (27 Nov 26): a second import would
    // double every balance. Reverse the existing one first to replace it.
    const { rows: [already] } = await pool.query(
      `SELECT je.entry_number FROM journal_entries je
        WHERE je.reference_type = 'opening_balance' AND je.deleted_at IS NULL
          AND ($1::int IS NULL OR je.company_id = $1::int)
          AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_id = je.id AND r.deleted_at IS NULL)
        LIMIT 1`, [companyId]);
    if (already) {
      return res.status(409).json({ code: 'OPENING_EXISTS',
        error: `Opening balances are already posted (${already.entry_number}). Reverse that entry first if you want to replace them.` });
    }

    // Resolve accounts and build JE lines
    const lines = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (const entry of balances) {
      // Either a signed { balance } on the account's normal side, or Tally's
      // separate { debit, credit } columns.
      const { account_id, balance } = entry;
      const hasDrCr = entry.debit != null || entry.credit != null;
      if (!account_id || (!hasDrCr && (balance === undefined || balance === null))) continue;

      const { rows } = await pool.query(
        `SELECT id, code, name, account_type FROM chart_of_accounts
          WHERE id = $1 AND is_active = true
            AND ($2::int IS NULL OR company_id = $2::int OR company_id IS NULL)`,
        [account_id, companyId]
      );
      if (rows.length === 0) {
        return res.status(400).json({ error: `Account ID ${account_id} not found or inactive.` });
      }
      const acc = rows[0];
      // Case-insensitive: the live chart has both 'Expense' and 'expense'.
      const isDebitNormal = ['asset', 'expense'].includes(String(acc.account_type || '').toLowerCase());
      const bal = hasDrCr
        ? (parseFloat(entry.debit || 0) - parseFloat(entry.credit || 0)) * (isDebitNormal ? 1 : -1)
        : parseFloat(balance);
      if (!Number.isFinite(bal)) return res.status(400).json({ error: `Balance for account ${acc.code} is not a number.` });
      if (bal === 0) continue;

      // Translate signed balance into a debit or credit line
      let debit = 0;
      let credit = 0;
      if (isDebitNormal) {
        if (bal >= 0) { debit = bal; } else { credit = Math.abs(bal); }
      } else {
        if (bal >= 0) { credit = bal; } else { debit = Math.abs(bal); }
      }

      totalDebit  += debit;
      totalCredit += credit;
      lines.push({ account_id: acc.id, _account_code: acc.code, _account_name: acc.name, debit, credit, abs_balance: Math.abs(bal) });
    }

    // The TB must balance — the difference goes to Retained Earnings (3001)
    const diff = Math.round((totalDebit - totalCredit) * 100) / 100;
    if (Math.abs(diff) > 0.01) {
      const { rows: reRows } = await pool.query(
        `SELECT id, code, name FROM chart_of_accounts
          WHERE code = '3001' AND is_active = true
            AND ($1::int IS NULL OR company_id = $1::int OR company_id IS NULL)
          ORDER BY company_id NULLS LAST
          LIMIT 1`,
        [companyId]
      );
      if (reRows.length === 0) {
        return res.status(400).json({
          error: `Opening balances are out of balance by ₹${diff}. Add account 3001 (Retained Earnings) to the chart of accounts, or include it in the balances array to absorb the difference.`,
        });
      }
      const re = reRows[0];
      if (diff > 0) {
        // More debits than credits → credit Retained Earnings
        totalCredit += diff;
        lines.push({ account_id: re.id, _account_code: re.code, _account_name: re.name, debit: 0, credit: diff, abs_balance: diff });
      } else {
        // More credits than debits → debit Retained Earnings
        const absDiff = Math.abs(diff);
        totalDebit += absDiff;
        lines.push({ account_id: re.id, _account_code: re.code, _account_name: re.name, debit: absDiff, credit: 0, abs_balance: absDiff });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // The dated opening journal below is the single source of the opening
      // position. chart_of_accounts.opening_balance is deliberately left alone —
      // see the note above this handler.
      const entry_number = await getNextEntryNumber();
      const { rows: entryRows } = await client.query(
        `INSERT INTO journal_entries
           (entry_number, entry_date, entry_type, description, reference_type, status,
            total_debit, total_credit, company_id)
         VALUES ($1,$2,'OpeningBalance',$3,'opening_balance','posted',$4,$5,$6) RETURNING *`,
        [entry_number, as_of_date, description || `Opening balances as of ${as_of_date}`,
         totalDebit, totalCredit, companyId]
      );
      const entry = entryRows[0];

      const insertedLines = [];
      for (const line of lines) {
        const { rows: lr } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [entry.id, line.account_id, line._account_code, line._account_name,
           line.debit, line.credit, 'Opening balance migration', companyId]
        );
        insertedLines.push(lr[0]);
      }

      await client.query('COMMIT');
      logVoucher(req, 'create', entry.id, null, { ...entry, lines: insertedLines });
      res.status(201).json({
        message: `Opening balances set for ${lines.length} accounts.`,
        journal_entry: { ...entry, lines: insertedLines },
        as_of_date,
        total_debit: totalDebit,
        total_credit: totalCredit,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /opening-balances]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /payroll-journal ────────────────────────────────────────────────────
// Creates a journal entry from a completed payroll run. See payrollJournal.service.js
// for the full DR/CR breakdown — every employee-side deduction (PF/ESI/LWF/TDS/
// professional tax) now gets its own payable credit line so the entry balances.
// PC-02a PD-15 (04 Nov 26): RECOVERY ONLY. Body { month, year }: posts the
// accrual journal an approved payroll batch of the caller's company is missing,
// with every amount derived from the approved runs (recoverPayrollJournals).
// It used to accept gross / net / PF / … and any reference string from the
// request, so a second accrual — or one with arbitrary amounts — could be
// posted for any month. An amount in the request is now refused, not ignored;
// a batch already posted is reported, never posted twice; the posting guards
// (lock date, open period) apply.
const PAYROLL_JOURNAL_AMOUNT_KEYS = ['net_salary', 'gross_salary', 'pf_employer', 'esi_employer', 'pf_employee', 'esi_employee',
  'tds', 'professional_tax', 'lwf_employee', 'lwf_employer', 'loan_principal', 'loan_interest', 'payroll_run_id', 'payroll_month'];
router.post('/payroll-journal', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const sent = PAYROLL_JOURNAL_AMOUNT_KEYS.filter(k => k in (req.body || {}));
    if (sent.length) {
      return res.status(400).json({ code: 'AMOUNTS_NOT_ACCEPTED', error: `The payroll journal is derived from the approved payroll; ${sent.join(', ')} cannot be supplied. Send { month, year }.` });
    }
    const companyId = cid(req);
    if (companyId == null) return res.status(403).json({ code: 'COMPANY_REQUIRED', error: 'No company context for this login' });
    const result = await recoverPayrollJournals({ companyId, month: req.body?.month, year: req.body?.year, userId: req.user?.userId ?? req.user?.id ?? null });
    const posted = result.batches.filter(b => b.status === 'posted').length;
    const refused = result.batches.filter(b => b.status === 'refused');
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordType: 'payroll_journal', recordId: null,
      action: 'payroll_journal_recovery', newData: { company_id: companyId, ...result }, req });
    const status = posted ? 201 : refused.length ? 422 : 409;
    res.status(status).json({ ...result, posted, message: posted ? `${posted} missing payroll journal(s) posted`
      : refused.length ? `Not posted: ${refused.map(b => b.reason).join('; ')}` : 'Every approval batch of this period already has its journal' });
  } catch (err) {
    if (err instanceof PayrollJournalError) return res.status(err.status).json({ code: err.code, error: err.message });
    console.error('[POST /payroll-journal]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Payment account mapping (Finance decision, PC-02b-0 B-02) ──────────────
// The payable account and the ledger account of each company bank account that
// supplier payment batches post Dr AP / Cr Bank to. Without an approved mapping
// for the batch's bank account, processing is refused (PAYMENT_GL_MAPPING_REQUIRED).
// Body: { accounts_payable_account_code, bank_ledgers: { <bank_account_id>: <account code> }, note }.
router.get('/payment-gl-mapping', requirePermission('finance', 'view'), async (req, res) => {
  try {
    if (cid(req) == null) return res.status(403).json({ code: 'COMPANY_REQUIRED', error: 'No company context for this login' });
    res.json(await getPaymentGlMapping(cid(req)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.put('/payment-gl-mapping', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { before, mapping } = await setPaymentGlMapping(cid(req), req.body, req.user?.userId ?? req.user?.id ?? null);
    req._auditBefore = before;
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordType: 'payment_gl_mapping', recordId: null,
      action: 'approve', oldData: before, newData: { status: mapping.status, payable: mapping.payable?.code, bank_ledgers: Object.fromEntries(Object.entries(mapping.bankLedgers).map(([k, a]) => [k, a.code])) }, req });
    res.json(mapping);
  } catch (err) {
    if (err instanceof PaymentGlMappingError) return res.status(err.status).json({ code: err.code, message: err.message, problems: err.problems });
    res.status(500).json({ error: err.message });
  }
});
router.delete('/payment-gl-mapping', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    if (cid(req) == null) return res.status(403).json({ code: 'COMPANY_REQUIRED', error: 'No company context for this login' });
    req._auditBefore = await clearPaymentGlMapping(cid(req));
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordType: 'payment_gl_mapping', recordId: null, action: 'delete', oldData: req._auditBefore, req });
    res.json(await getPaymentGlMapping(cid(req)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Bank → ledger links (§275) ──────────────────────────────────────────────
// What the Bank Accounts "Ledger links" panel shows, and a ledger account of its
// own for a bank account. Linking itself stays PUT /payment-gl-mapping above.
router.get('/bank-ledger-options', requirePermission('finance', 'view'), async (req, res) => {
  try {
    if (cid(req) == null) return res.status(403).json({ code: 'COMPANY_REQUIRED', error: 'No company context for this login' });
    res.json(await bankLedgerOptions(cid(req)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.post('/bank-ledger-accounts', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const bankId = Number(req.body?.bank_account_id);
    if (!Number.isInteger(bankId) || bankId < 1) return res.status(400).json({ code: 'BANK_ACCOUNT_REQUIRED', error: 'bank_account_id is required' });
    const out = await createBankLedger(cid(req), bankId);
    logAudit({ userId: req.user?.userId ?? req.user?.id, module: 'finance', recordType: 'chart_of_accounts', recordId: null,
      action: 'create_bank_ledger', newData: { ...out.account, bank_account_id: out.bank_account_id }, req });
    res.status(201).json(out);
  } catch (err) {
    if (err instanceof BankLedgerError) return res.status(err.status).json({ code: err.code, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── Loan account mapping (Finance decision) ─────────────────────────────────
// The receivable that loan principal reduces, the income account for loan
// interest, and (optional, not yet posted) the disbursement account. Until
// finance:approve saves this, payroll approval refuses any batch that
// recovers a loan. See loanGlMapping.service.js / PAYROLL_DATA_FLOW_AUDIT.md Part 14.
router.get('/loan-gl-mapping', requirePermission('finance', 'view'), async (req, res) => {
  try { res.json(await getLoanGlMapping(cid(req))); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/loan-gl-mapping', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const { before, mapping } = await setLoanGlMapping(cid(req), req.body, req.user?.userId ?? req.user?.id ?? null);
    req._auditBefore = before;
    res.json(mapping);
  } catch (err) {
    if (err instanceof LoanGlMappingError) return res.status(err.status).json({ code: err.code, message: err.message, problems: err.problems });
    res.status(500).json({ error: err.message });
  }
});

router.delete('/loan-gl-mapping', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    req._auditBefore = await clearLoanGlMapping(cid(req));
    res.json(await getLoanGlMapping(cid(req)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /project-profit-loss/:projectId ───────────────────────────────────────
router.get('/project-profit-loss/:projectId', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { projectId } = req.params;
    const { from_date, to_date } = req.query;
    const companyId = cid(req);
    const now = new Date();
    const fyStart = from_date || `${now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1}-04-01`;
    const fyEnd   = to_date   || now.toISOString().split('T')[0];

    const { rows: projectRows } = await pool.query(
      `SELECT id, name, status FROM projects WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
      [projectId, companyId]
    );
    if (projectRows.length === 0) return res.status(404).json({ error: 'Project not found' });

    const { rows } = await pool.query(`
      SELECT
        coa.code,
        coa.name       AS account_name,
        coa.account_type,
        coa.sub_type,
        COALESCE(SUM(jl.debit),  0) AS total_debit,
        COALESCE(SUM(jl.credit), 0) AS total_credit,
        COALESCE(SUM(jl.debit - jl.credit), 0) AS net
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN chart_of_accounts coa ON coa.id = jl.account_id
      WHERE jl.project_id = $1
        AND je.status = 'posted'
        AND DATE(je.entry_date) BETWEEN $2 AND $3
        AND jl.company_id = $4
      GROUP BY coa.code, coa.name, coa.account_type, coa.sub_type
      ORDER BY coa.account_type, coa.code
    `, [projectId, fyStart, fyEnd, companyId]);

    const income  = rows.filter(r => r.account_type === 'Revenue');
    const expense = rows.filter(r => r.account_type === 'Expense');
    const totalIncome  = income.reduce((s, r) => s + parseFloat(r.net), 0);
    const totalExpense = expense.reduce((s, r) => s + parseFloat(r.net), 0);

    res.json({
      project: projectRows[0],
      period: { from_date: fyStart, to_date: fyEnd },
      summary: { totalIncome, totalExpense, netProfit: totalIncome - Math.abs(totalExpense) },
      income,
      expense,
    });
  } catch (err) {
    console.error('[GET /project-profit-loss]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /trial-balance/export — Trial Balance CSV download ────────────────────
router.get('/trial-balance/export', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { as_of_date } = req.query;
    const companyId = cid(req);
    const asOf = as_of_date || new Date().toISOString().split('T')[0];

    const { rows } = await pool.query(`
      SELECT
        coa.code,
        coa.name,
        coa.account_type,
        COALESCE(SUM(jl.debit),  0) AS total_debit,
        COALESCE(SUM(jl.credit), 0) AS total_credit,
        COALESCE(SUM(jl.debit - jl.credit), 0) AS net_balance
      FROM chart_of_accounts coa
      LEFT JOIN journal_lines jl ON jl.account_id = coa.id
      LEFT JOIN journal_entries je ON je.id = jl.entry_id
        AND je.status = 'posted'
        AND DATE(je.entry_date) <= $1
        AND jl.company_id = $2
      WHERE coa.is_active = true AND coa.company_id = $2
      GROUP BY coa.code, coa.name, coa.account_type
      ORDER BY coa.code
    `, [asOf, companyId]);

    // Account names went straight from the DB into a quoted string with no
    // escaping at all: one containing a quote or a comma did not merely inject,
    // it shifted every column after it. See shared/csv.js.
    const lines = [
      ['Account Code', 'Account Name', 'Type', 'Total Debit', 'Total Credit', 'Net Balance'],
      ...rows.map(r => [r.code, r.name, r.account_type, r.total_debit, r.total_credit, r.net_balance]),
    ];
    const totalDebit  = rows.reduce((s, r) => s + parseFloat(r.total_debit), 0);
    const totalCredit = rows.reduce((s, r) => s + parseFloat(r.total_credit), 0);
    lines.push(['', 'TOTAL', '', totalDebit, totalCredit, totalDebit - totalCredit]);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="trial-balance-${asOf}.csv"`);
    res.send(toCsv(lines[0], lines.slice(1)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /profit-loss/export — P&L CSV download ────────────────────────────────
router.get('/profit-loss/export', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { from_date, to_date } = req.query;
    const companyId = cid(req);
    const now = new Date();
    const fyStart = from_date || `${now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1}-04-01`;
    const fyEnd   = to_date   || now.toISOString().split('T')[0];

    const { rows } = await pool.query(`
      SELECT
        coa.code,
        coa.name,
        coa.account_type,
        coa.sub_type,
        COALESCE(SUM(jl.debit  - jl.credit), 0) AS net
      FROM chart_of_accounts coa
      LEFT JOIN journal_lines jl ON jl.account_id = coa.id
      LEFT JOIN journal_entries je ON je.id = jl.entry_id
        AND je.status = 'posted'
        AND DATE(je.entry_date) BETWEEN $1 AND $2
        AND jl.company_id = $3
      WHERE coa.account_type IN ('Revenue','Expense')
        AND coa.is_active = true AND coa.company_id = $3
      GROUP BY coa.code, coa.name, coa.account_type, coa.sub_type
      ORDER BY coa.account_type, coa.code
    `, [fyStart, fyEnd, companyId]);

    // Same unescaped interpolation as the trial balance above.
    const lines = [
      ['Account Code', 'Account Name', 'Type', 'Sub Type', 'Net Amount'],
      ...rows.map(r => [r.code, r.name, r.account_type, r.sub_type || '', r.net]),
    ];

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="profit-loss-${fyStart}-to-${fyEnd}.csv"`);
    res.send(toCsv(lines[0], lines.slice(1)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TALLY PARITY: Contra Voucher · Day Book · Cash/Bank Book
// ═══════════════════════════════════════════════════════════════════════════════

// A cash/bank account is identified by its sub_type in the chart of accounts.
const CASH_BANK_SUBTYPES = ['cash', 'bank'];

// ─── POST /contra — Contra Voucher (cash↔bank / inter-bank transfer) ───────────
// Tally's Contra voucher moves funds between two cash/bank accounts only.
// Posts a balanced journal entry: DR destination (money in), CR source (money out).
router.post('/contra', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { entry_date, date, from_account_id, to_account_id, amount, narration, reference_number } = req.body;
    const effectiveDate = entry_date || date;
    const companyId = cid(req);
    const amt = parseFloat(amount);

    if (!from_account_id || !to_account_id) {
      return res.status(400).json({ error: 'from_account_id and to_account_id are required.' });
    }
    if (String(from_account_id) === String(to_account_id)) {
      return res.status(400).json({ error: 'Source and destination accounts must be different.' });
    }
    if (!effectiveDate) return res.status(400).json({ error: 'Entry date is required.' });
    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ error: 'A positive amount is required.' });
    }

    const lockErr = await checkLockDate(companyId, effectiveDate);
    if (lockErr) return res.status(403).json({ error: lockErr, code: 'PERIOD_LOCKED' });

    // Both accounts must exist, be active, and be cash/bank accounts
    const { rows: accts } = await pool.query(
      `SELECT id, code, name, sub_type FROM chart_of_accounts
       WHERE id IN ($1,$2) AND is_active = true AND deleted_at IS NULL`,
      [from_account_id, to_account_id]
    );
    const fromAcct = accts.find(a => String(a.id) === String(from_account_id));
    const toAcct   = accts.find(a => String(a.id) === String(to_account_id));
    if (!fromAcct) return res.status(400).json({ error: `Source account ${from_account_id} not found or inactive.` });
    if (!toAcct)   return res.status(400).json({ error: `Destination account ${to_account_id} not found or inactive.` });

    for (const a of [fromAcct, toAcct]) {
      if (!CASH_BANK_SUBTYPES.includes(String(a.sub_type || '').toLowerCase())) {
        return res.status(400).json({
          error: `"${a.name}" is not a cash/bank account. Contra vouchers can only transfer between cash and bank accounts.`,
          code: 'NOT_CASH_BANK_ACCOUNT',
        });
      }
    }

    const entryNumber = await getNextEntryNumber();
    const desc = narration || `Contra: ${fromAcct.name} → ${toAcct.name}`;
    // reference_id is INT — a cheque/UTR string can't go there, so fold it into the description.
    const fullDesc = reference_number ? `${desc} [Ref: ${reference_number}]` : desc;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [entry] } = await client.query(
        `INSERT INTO journal_entries
           (entry_number, entry_date, entry_type, description, reference_type, status, total_debit, total_credit, company_id, created_by, posted_at)
         VALUES ($1,$2,'Contra',$3,'contra','posted',$4,$4,$5,$6,NOW()) RETURNING *`,
        [entryNumber, effectiveDate, fullDesc, amt, companyId, req.user?.userId ?? req.user?.id ?? null]
      );

      // DR destination (money received), CR source (money paid out)
      const { rows: lines } = await client.query(
        `INSERT INTO journal_lines
           (entry_id, account_id, account_code, account_name, debit, credit, narration, company_id)
         VALUES ($1,$2,$3,$4,$5,0,$6,$7),
                ($1,$8,$9,$10,0,$5,$6,$7)
         RETURNING *`,
        [entry.id, toAcct.id, toAcct.code, toAcct.name, amt, desc, companyId,
         fromAcct.id, fromAcct.code, fromAcct.name]
      );

      await client.query('COMMIT');
      res.status(201).json({ ...entry, lines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /contra]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Helper: derive a Tally-style voucher-type label for a journal entry ───────
function voucherTypeLabel(entry) {
  const t = String(entry.entry_type || entry.reference_type || '').toLowerCase();
  const map = {
    contra: 'Contra', payment: 'Payment', receipt: 'Receipt',
    invoice: 'Sales', sales: 'Sales', bill: 'Purchase', purchase: 'Purchase',
    credit_note: 'Credit Note', creditnote: 'Credit Note',
    debit_note: 'Debit Note', debitnote: 'Debit Note',
    rcm: 'Journal', rcm_self_invoice: 'Journal',
    depreciation: 'Journal', accrual: 'Journal', adjustment: 'Journal',
    reversal: 'Journal', opening: 'Journal', expense_claim: 'Payment',
    expenseapproval: 'Journal', payroll: 'Journal', manual: 'Journal',
  };
  return map[t] || 'Journal';
}

// ─── GET /day-book — chronological register of all vouchers for a period ───────
// Mirrors Tally's Day Book: every voucher (posted by default) in date order,
// each with its debit/credit legs and a derived voucher type.
router.get('/day-book', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const date_from = req.query.date_from || today;
    const date_to   = req.query.date_to   || date_from;
    const voucher_type = req.query.voucher_type ? String(req.query.voucher_type).toLowerCase() : null;
    const includeDrafts = req.query.include_drafts === 'true';
    const companyId = cid(req);

    const params = [date_from, date_to];
    let idx = 3;
    let where = `je.entry_date BETWEEN $1 AND $2`;
    where += includeDrafts ? ` AND je.status IN ('draft','posted')` : ` AND je.status = 'posted'`;
    if (companyId) { where += ` AND je.company_id = $${idx++}`; params.push(companyId); }

    const { rows: entries } = await pool.query(
      `SELECT je.id, je.entry_number, je.entry_date, je.entry_type, je.reference_type,
              je.reference_id, je.description, je.status, je.total_debit, je.total_credit
       FROM journal_entries je
       WHERE ${where}
       ORDER BY je.entry_date, je.id`,
      params
    );

    let vouchers = [];
    if (entries.length) {
      const ids = entries.map(e => e.id);
      const { rows: allLines } = await pool.query(
        `SELECT entry_id, account_id, account_code, account_name, debit, credit, narration
         FROM journal_lines WHERE entry_id = ANY($1) ORDER BY entry_id, id`,
        [ids]
      );
      const linesByEntry = allLines.reduce((acc, l) => {
        (acc[l.entry_id] = acc[l.entry_id] || []).push(l);
        return acc;
      }, {});
      vouchers = entries.map(e => ({
        ...e,
        voucher_type: voucherTypeLabel(e),
        amount: parseFloat(e.total_debit) || 0,
        lines: linesByEntry[e.id] || [],
      }));
    }

    if (voucher_type) vouchers = vouchers.filter(v => v.voucher_type.toLowerCase() === voucher_type);

    const summary = vouchers.reduce((acc, v) => {
      acc.total_vouchers += 1;
      acc.total_amount   += v.amount;
      acc.by_type[v.voucher_type] = (acc.by_type[v.voucher_type] || 0) + v.amount;
      return acc;
    }, { total_vouchers: 0, total_amount: 0, by_type: {} });

    res.json({ date_range: { date_from, date_to }, summary, vouchers });
  } catch (err) {
    console.error('[GET /day-book]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /cash-bank-book — Cash Book / Bank Book ───────────────────────────────
// book=cash|bank|both (default both), or a specific account_id.
// Returns per-account opening balance, dated transactions with running balance,
// and closing balance — the Tally Cash Book / Bank Book view.
router.get('/cash-bank-book', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const currentYear = new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1;
    const date_from = req.query.date_from || `${currentYear}-04-01`;
    const date_to   = req.query.date_to   || today;
    const book      = (req.query.book || 'both').toLowerCase(); // cash | bank | both
    const account_id = req.query.account_id || null;
    const companyId = cid(req);

    // Resolve which cash/bank accounts to include
    const acctParams = [];
    let acctWhere = `is_active = true AND deleted_at IS NULL`;
    if (companyId) { acctParams.push(companyId); acctWhere += ` AND (company_id = $${acctParams.length} OR company_id IS NULL)`; }
    if (account_id) {
      acctParams.push(account_id); acctWhere += ` AND id = $${acctParams.length}`;
    } else {
      const subs = book === 'cash' ? ['cash'] : book === 'bank' ? ['bank'] : CASH_BANK_SUBTYPES;
      acctParams.push(subs); acctWhere += ` AND LOWER(sub_type) = ANY($${acctParams.length})`;
    }
    const { rows: accounts } = await pool.query(
      `SELECT id, code, name, account_type, sub_type, COALESCE(opening_balance,0) AS opening_balance
       FROM chart_of_accounts WHERE ${acctWhere} ORDER BY sub_type, code`,
      acctParams
    );

    if (accounts.length === 0) {
      return res.json({ date_range: { date_from, date_to }, book, books: [], grand_totals: { opening: 0, inflow: 0, outflow: 0, closing: 0 } });
    }

    const jeCidFilter = companyId ? `AND je.company_id = ${parseInt(companyId)}` : '';
    const books = [];
    const grand = { opening: 0, inflow: 0, outflow: 0, closing: 0 };

    for (const acct of accounts) {
      // Opening = account opening_balance + net (DR-CR) of posted txns before date_from
      const { rows: [pre] } = await pool.query(
        `SELECT COALESCE(SUM(jl.debit),0) AS dr, COALESCE(SUM(jl.credit),0) AS cr
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         WHERE jl.account_id = $1 AND je.status = 'posted' AND je.entry_date < $2 ${jeCidFilter}`,
        [acct.id, date_from]
      );
      // Cash & bank are Asset (debit-normal): balance = opening + DR - CR
      const opening = parseFloat(acct.opening_balance) + parseFloat(pre.dr) - parseFloat(pre.cr);

      const { rows: txns } = await pool.query(
        `SELECT je.entry_date, je.entry_number, je.entry_type, je.reference_type, je.description AS je_description,
                jl.debit, jl.credit, jl.narration
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         WHERE jl.account_id = $1 AND je.status = 'posted' AND je.entry_date BETWEEN $2 AND $3 ${jeCidFilter}
         ORDER BY je.entry_date, je.id`,
        [acct.id, date_from, date_to]
      );

      let running = opening;
      let inflow = 0, outflow = 0;
      const transactions = txns.map(t => {
        const dr = parseFloat(t.debit) || 0;
        const cr = parseFloat(t.credit) || 0;
        inflow += dr; outflow += cr;
        running = running + dr - cr;
        return {
          entry_date: t.entry_date,
          entry_number: t.entry_number,
          voucher_type: voucherTypeLabel(t),
          particulars: t.narration || t.je_description || '',
          inflow: dr, outflow: cr,
          running_balance: running,
          balance_indicator: running >= 0 ? 'DR' : 'CR',
        };
      });

      books.push({
        account: { id: acct.id, code: acct.code, name: acct.name, sub_type: acct.sub_type },
        opening_balance: opening,
        transactions,
        totals: { inflow, outflow },
        closing_balance: running,
      });
      grand.opening += opening; grand.inflow += inflow; grand.outflow += outflow; grand.closing += running;
    }

    res.json({ date_range: { date_from, date_to }, book, books, grand_totals: grand });
  } catch (err) {
    console.error('[GET /cash-bank-book]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /cash-bank-accounts — helper: list cash/bank accounts for pickers ─────
router.get('/cash-bank-accounts', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const params = [CASH_BANK_SUBTYPES];
    let where = `is_active = true AND deleted_at IS NULL AND LOWER(sub_type) = ANY($1)`;
    if (companyId) { params.push(companyId); where += ` AND (company_id = $${params.length} OR company_id IS NULL)`; }
    const { rows } = await pool.query(
      `SELECT id, code, name, sub_type FROM chart_of_accounts WHERE ${where} ORDER BY sub_type, code`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TALLY PARITY: Interest Calculation on overdue receivables / payables
// ═══════════════════════════════════════════════════════════════════════════════

// Shared handler — kind = 'receivable' (invoices) | 'payable' (bills)
async function interestHandler(kind, req, res) {
  try {
    const companyId = cid(req);
    const asOf      = req.query.as_of_date || new Date().toISOString().split('T')[0];
    const rate      = parseFloat(req.query.rate);          // annual % (required)
    const graceDays = parseInt(req.query.grace_days) || 0;
    const minAmount = parseFloat(req.query.min_amount) || 0;
    const basisDays = parseInt(req.query.basis_days) || 365; // 365 or 360

    if (!Number.isFinite(rate) || rate < 0) {
      return res.status(400).json({ error: 'A non-negative annual interest rate (rate) is required, e.g. rate=18.' });
    }

    const params = [asOf];
    const alias = kind === 'receivable' ? 'i' : 'b';
    let companyClause = '';
    if (companyId != null) { params.push(companyId); companyClause = `AND ${alias}.company_id = $${params.length}`; }

    const sql = kind === 'receivable'
      ? `SELECT i.id, i.invoice_number AS doc_number,
                TO_CHAR(i.invoice_date,'YYYY-MM-DD') AS doc_date,
                TO_CHAR(COALESCE(i.due_date, i.invoice_date),'YYYY-MM-DD') AS due_date,
                COALESCE(p.name, i.party_name) AS party_name,
                (i.total_amount - COALESCE(i.paid_amount,0))::NUMERIC AS balance,
                ($1::date - COALESCE(i.due_date, i.invoice_date)) AS overdue_days
         FROM invoices i
         LEFT JOIN parties p ON p.id = i.customer_id
         WHERE i.deleted_at IS NULL
           AND LOWER(COALESCE(i.status,'draft')) NOT IN ('paid','cancelled','void','draft')
           AND (i.total_amount - COALESCE(i.paid_amount,0)) > 0
           ${companyClause}
         ORDER BY overdue_days DESC`
      : `SELECT b.id, b.bill_number AS doc_number,
                TO_CHAR(b.bill_date,'YYYY-MM-DD') AS doc_date,
                TO_CHAR(COALESCE(b.due_date, b.bill_date),'YYYY-MM-DD') AS due_date,
                COALESCE(pt.name, b.party_name) AS party_name,
                (COALESCE(b.net_payable, b.total_amount) - COALESCE(b.paid_amount,0))::NUMERIC AS balance,
                ($1::date - COALESCE(b.due_date, b.bill_date)) AS overdue_days
         FROM bills b
         LEFT JOIN parties pt ON pt.id = b.supplier_id
         WHERE b.deleted_at IS NULL
           AND LOWER(COALESCE(b.status,'pending')) NOT IN ('paid','cancelled','rejected','draft')
           AND (COALESCE(b.net_payable, b.total_amount) - COALESCE(b.paid_amount,0)) > 0
           ${companyClause}
         ORDER BY overdue_days DESC`;

    const { rows } = await pool.query(sql, params);

    const items = [];
    let totalBalance = 0, totalInterest = 0, overdueCount = 0;
    for (const r of rows) {
      const balance = parseFloat(r.balance) || 0;
      if (balance < minAmount) continue;
      const rawDays = parseInt(r.overdue_days) || 0;
      const chargeableDays = Math.max(0, rawDays - graceDays);
      const interest = Math.round((balance * (rate / 100) * chargeableDays / basisDays) * 100) / 100;
      if (chargeableDays > 0) overdueCount++;
      totalBalance += balance;
      totalInterest += interest;
      items.push({
        id: r.id,
        doc_number: r.doc_number,
        party_name: r.party_name || '—',
        doc_date: r.doc_date,
        due_date: r.due_date,
        balance,
        overdue_days: rawDays,
        chargeable_days: chargeableDays,
        interest,
      });
    }

    res.json({
      kind,
      as_of_date: asOf,
      params: { rate, grace_days: graceDays, min_amount: minAmount, basis_days: basisDays },
      summary: {
        documents: items.length,
        overdue_documents: overdueCount,
        total_outstanding: Math.round(totalBalance * 100) / 100,
        total_interest: Math.round(totalInterest * 100) / 100,
      },
      items,
    });
  } catch (err) {
    console.error(`[GET /interest/${kind}]`, err.message);
    res.status(500).json({ error: err.message });
  }
}

router.get('/interest/receivables', requirePermission('finance', 'view'), (req, res) => interestHandler('receivable', req, res));
router.get('/interest/payables',    requirePermission('finance', 'view'), (req, res) => interestHandler('payable', req, res));

// ═══════════════════════════════════════════════════════════════════════════════
// TALLY PARITY: Cheque Printing / Payment Advice
// ═══════════════════════════════════════════════════════════════════════════════

// POST /cheque/print-data — normalized print payload (amount in words) for a cheque
// / payment advice. Accepts a stored payment_id, or ad-hoc { payee, amount, date }.
router.post('/cheque/print-data', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    let { payment_id, payee, amount, date, bank_name, reference } = req.body;

    if (payment_id) {
      const params = [payment_id];
      let clause = '';
      if (companyId != null) { params.push(companyId); clause = `AND p.company_id = $2`; }
      const { rows: [p] } = await pool.query(
        `SELECT p.amount, p.payment_date, p.reference_number, pt.name AS party_name
         FROM payments p LEFT JOIN parties pt ON pt.id = p.party_id
         WHERE p.id = $1 ${clause}`, params
      );
      if (!p) return res.status(404).json({ error: 'Payment not found' });
      payee     = payee     || p.party_name;
      amount    = amount    ?? p.amount;
      date      = date      || (p.payment_date && new Date(p.payment_date).toISOString().split('T')[0]);
      reference = reference || p.reference_number;
    }

    const amt = parseFloat(amount);
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'A positive amount is required.' });
    if (!payee) return res.status(400).json({ error: 'A payee name is required.' });

    const printDate = date || new Date().toISOString().split('T')[0];
    const d = new Date(printDate);
    res.json({
      payee,
      amount: amt,
      amount_in_words: numberToWordsINR(amt),
      date: printDate,
      date_boxes: {
        dd: String(d.getDate()).padStart(2, '0'),
        mm: String(d.getMonth() + 1).padStart(2, '0'),
        yyyy: String(d.getFullYear()),
      },
      bank_name: bank_name || '',
      reference: reference || '',
      account_payee: true,
    });
  } catch (err) {
    console.error('[POST /cheque/print-data]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TALLY PARITY: Advanced Vouchers — Memorandum · Optional · Recurring
// ═══════════════════════════════════════════════════════════════════════════════

// Memorandum & Optional vouchers are stored as journal entries with a non-posted
// status, so ledger / trial-balance / statements (which filter status='posted')
// automatically exclude them from the books — matching Tally behaviour.
const SPECIAL_STATUSES = ['memorandum', 'optional'];

router.post('/vouchers/special', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const { entry_date, date, description, status, lines } = req.body;
    const effectiveDate = entry_date || date;
    const companyId = cid(req);

    if (!SPECIAL_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${SPECIAL_STATUSES.join(', ')}.` });
    }
    if (!lines || lines.length === 0) return res.status(400).json({ error: 'At least one voucher line is required.' });
    if (!effectiveDate) return res.status(400).json({ error: 'Entry date is required.' });

    for (const line of lines) {
      const { rows } = await pool.query('SELECT id, code, name FROM chart_of_accounts WHERE id=$1 AND is_active=true', [line.account_id]);
      if (rows.length === 0) return res.status(400).json({ error: `Account ID ${line.account_id} not found or inactive.` });
      line._account_code = rows[0].code;
      line._account_name = rows[0].name;
    }
    if (!validateBalance(lines)) {
      return res.status(400).json({ error: 'Voucher is not balanced (total debit must equal total credit).' });
    }

    const ccError = await resolveLineCostCentres(lines, companyId);
    if (ccError) return res.status(422).json({ error: ccError });

    const entry_number = await getNextEntryNumber();
    const totalDebit = lines.reduce((s, l) => s + parseFloat(l.debit || 0), 0);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [entry] } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, entry_type, description, status, total_debit, total_credit, company_id)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7) RETURNING *`,
        [entry_number, effectiveDate, status, description || null, status, totalDebit, companyId]
      );
      const insertedLines = [];
      for (const line of lines) {
        const { rows: [lr] } = await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id, cost_center_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [entry.id, line.account_id, line._account_code, line._account_name,
           parseFloat(line.debit || 0), parseFloat(line.credit || 0),
           line.narration || null, line.cost_centre || null, line.project_id || null, companyId, line._cost_center_id ?? null]
        );
        insertedLines.push(lr);
      }
      await client.query('COMMIT');
      res.status(201).json({ ...entry, lines: insertedLines });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /vouchers/special]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/vouchers/special', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const type = req.query.type;
    const companyId = cid(req);
    const statuses = SPECIAL_STATUSES.includes(type) ? [type] : SPECIAL_STATUSES;
    const params = [statuses];
    let where = `je.status = ANY($1)`;
    if (companyId) { params.push(companyId); where += ` AND je.company_id = $${params.length}`; }
    const { rows } = await pool.query(
      `SELECT je.* FROM journal_entries je WHERE ${where} ORDER BY je.entry_date DESC, je.id DESC LIMIT 200`,
      params
    );
    res.json({ vouchers: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Convert a memorandum/optional voucher into a regular draft entry (Tally: convert).
router.post('/journal-entries/:id/convert', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    // Scoped by company. The sibling PUT/DELETE handlers compare
    // entry.company_id against cid(req) after loading; this one had no check of
    // either kind, so any company could convert another's memorandum voucher
    // into a live draft entry.
    const { rows: [entry] } = await pool.query(
      'SELECT * FROM journal_entries WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int)',
      [req.params.id, cid(req)]
    );
    if (!entry) return res.status(404).json({ error: 'Voucher not found.' });
    if (!SPECIAL_STATUSES.includes(entry.status)) {
      return res.status(400).json({ error: `Only memorandum/optional vouchers can be converted. Current status: '${entry.status}'.` });
    }
    const lockErr = await checkLockDate(entry.company_id, entry.entry_date?.toISOString?.().split('T')[0] ?? entry.entry_date);
    if (lockErr) return res.status(403).json({ error: lockErr, code: 'PERIOD_LOCKED' });
    const { rows: [updated] } = await pool.query(
      `UPDATE journal_entries SET status='draft', updated_at=NOW()
        WHERE id = $1 AND ($2::int IS NULL OR company_id = $2::int) RETURNING *`,
      [req.params.id, cid(req)]
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Recurring vouchers ─────────────────────────────────────────────────────────
function advanceDate(dateStr, frequency) {
  const d = new Date(dateStr);
  if (frequency === 'weekly')    d.setDate(d.getDate() + 7);
  else if (frequency === 'quarterly') d.setMonth(d.getMonth() + 3);
  else if (frequency === 'yearly')    d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1); // monthly default
  return d.toISOString().split('T')[0];
}

router.get('/recurring-vouchers', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = cid(req);
    const params = [];
    let where = `is_active = true`;
    if (companyId) { params.push(companyId); where += ` AND (company_id = $${params.length} OR company_id IS NULL)`; }
    const { rows } = await pool.query(
      `SELECT * FROM recurring_vouchers WHERE ${where} ORDER BY next_run_date NULLS LAST, name`, params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/recurring-vouchers', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { name, description, frequency = 'monthly', next_run_date, source_entry_id } = req.body;
    let lines = req.body.lines;

    if (!name) return res.status(400).json({ error: 'A template name is required.' });

    // Copy lines from an existing journal entry when a source is supplied
    if (source_entry_id) {
      const { rows: srcLines } = await pool.query(
        `SELECT account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id
         FROM journal_lines WHERE entry_id = $1`, [source_entry_id]
      );
      if (srcLines.length === 0) return res.status(400).json({ error: 'Source entry has no lines.' });
      lines = srcLines;
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      return res.status(400).json({ error: 'Provide lines or a source_entry_id to build the template.' });
    }
    if (!validateBalance(lines)) {
      return res.status(400).json({ error: 'Template lines are not balanced.' });
    }

    const total = lines.reduce((s, l) => s + parseFloat(l.debit || 0), 0);
    const { rows: [row] } = await pool.query(
      `INSERT INTO recurring_vouchers (company_id, name, description, frequency, next_run_date, total_amount, lines, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [companyId, name, description || null, frequency, next_run_date || null, total,
       JSON.stringify(lines), req.user?.userId ?? req.user?.id ?? null]
    );
    res.status(201).json(row);
  } catch (err) {
    console.error('[POST /recurring-vouchers]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Generate a draft journal entry from the template and advance the schedule.
router.post('/recurring-vouchers/:id/generate', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const companyId = cid(req);
    const { rows: [tpl] } = await pool.query('SELECT * FROM recurring_vouchers WHERE id=$1', [req.params.id]);
    if (!tpl) return res.status(404).json({ error: 'Recurring template not found.' });

    const lines = Array.isArray(tpl.lines) ? tpl.lines : JSON.parse(tpl.lines || '[]');
    if (lines.length === 0) return res.status(400).json({ error: 'Template has no lines.' });

    // Normalize dates: pg returns DATE columns as JS Date objects, req.body as strings.
    const toDateStr = v => v == null ? null : (v.toISOString ? v.toISOString().split('T')[0] : String(v).split('T')[0]);
    const entryDate = toDateStr(req.body.entry_date) || toDateStr(tpl.next_run_date) || new Date().toISOString().split('T')[0];

    const lockErr = await checkLockDate(companyId, entryDate);
    if (lockErr) return res.status(403).json({ error: lockErr, code: 'PERIOD_LOCKED' });

    const ccError = await resolveLineCostCentres(lines, companyId);
    if (ccError) return res.status(422).json({ error: ccError });

    const entry_number = await getNextEntryNumber();
    const totalDebit = lines.reduce((s, l) => s + parseFloat(l.debit || 0), 0);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [entry] } = await client.query(
        `INSERT INTO journal_entries (entry_number, entry_date, entry_type, description, reference_type, status, total_debit, total_credit, company_id)
         VALUES ($1,$2,'recurring',$3,'recurring','draft',$4,$4,$5) RETURNING *`,
        [entry_number, entryDate, `Recurring: ${tpl.name}`, totalDebit, companyId]
      );
      for (const l of lines) {
        await client.query(
          `INSERT INTO journal_lines (entry_id, account_id, account_code, account_name, debit, credit, narration, cost_centre, project_id, company_id, cost_center_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [entry.id, l.account_id, l.account_code, l.account_name,
           parseFloat(l.debit || 0), parseFloat(l.credit || 0),
           l.narration || null, l.cost_centre || null, l.project_id || null, companyId, l._cost_center_id ?? null]
        );
      }
      const nextRun = advanceDate(toDateStr(tpl.next_run_date) || entryDate, tpl.frequency);
      await client.query(
        `UPDATE recurring_vouchers SET last_generated_date=$1, next_run_date=$2, updated_at=NOW() WHERE id=$3`,
        [entryDate, nextRun, tpl.id]
      );
      await client.query('COMMIT');
      res.status(201).json({ entry, next_run_date: nextRun });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[POST /recurring-vouchers/:id/generate]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/recurring-vouchers/:id', requirePermission('finance', 'delete'), captureBefore('recurring_vouchers'), async (req, res) => {
  try {
    const { rows: [row] } = await pool.query(
      `UPDATE recurring_vouchers SET is_active=false, updated_at=NOW() WHERE id=$1 RETURNING id`, [req.params.id]
    );
    if (!row) return res.status(404).json({ error: 'Template not found.' });
    res.json({ message: 'Template deactivated.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
