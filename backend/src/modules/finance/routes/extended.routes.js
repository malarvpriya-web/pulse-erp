import express from 'express';
import pool from '../db.js';
import { requirePermission } from '../../../middlewares/auth.middleware.js';

// Every route in this file is gated. It is mounted at the same path as
// finance.routes.js — `v1Router.use("/finance", verifyToken, ...)` twice — and
// that sibling had all 56 of its routes carrying requirePermission while this
// one had 15 of 57. A live probe with a plain `employee` token confirmed the
// consequence on 2026-09-04: 22 finance endpoints answered 200, including
// /journal-entries, /cfo-dashboard, /credit-limits, /payment-batches and the
// whole post-dated-cheque ledger. Nothing in the frontend calls any of them
// outside features/finance/pages, so none of this was employee self-service.

import bankAccountRepo, { hasChartAccountLink } from '../repositories/bankAccount.repository.js';
import paymentBatchRepo from '../repositories/paymentBatch.repository.js';
import paymentBatchService, { listPayees, listPayeeBills } from '../services/paymentBatch.service.js';
import { FY_START_SQL } from '../../../shared/dashboardFilters.js';
import {
  resolveCashLedger, resolvePayable, accountByCode, postTwoLine, recordBankLine,
  AR_CODE, BANK_CHARGES_CODE, OPENING_EQUITY_CODE,
} from '../services/cashLedger.service.js';
import receiptService from '../services/receipt.service.js';
import billRepo from '../repositories/bill.repository.js';

// The business-time-zone calendar date (process TZ is pinned, timezone.js).
const localDateStr = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
import ticketRepo from '../repositories/ticket.repository.js';
import financialRatiosService from '../services/financialRatios.service.js';
import { companyOf } from '../../../shared/scope.js';
import partyCredit from '../services/partyCredit.service.js';
import {
  getJournalEntries,
  createJournalEntry,
  getPeriods,
  closePeriod,
  reopenPeriod,
  getCFODashboard,
  getPeriodSummary,
  createMonthlyPeriodsHandler,
  saveChecklistItemHandler,
} from '../finance.controller.js';
import { captureBefore } from '../../../middlewares/captureBefore.js';
import { consumeApproval, consumeLineById, releasePayment, getSettings as dprSettings } from '../services/dailyPaymentRequest.service.js';

const router = express.Router();

// =====================================================
// BANK ACCOUNTS
// =====================================================
// Company ownership (PC-02b-0 B-01, 04 Nov 26). Every /bank-accounts/:id route
// used to act on the id as given — read, update, delete, transactions,
// statement import, auto / manual match, reconcile — so a finance user of one
// company could read or change another company's bank account and its
// reconciliation. Now each one first resolves the account inside the caller's
// company (another company's id is the same 404 as a missing one), and the
// repository writes carry the same predicate. A login with no company is
// refused; only a global super admin (no company, isGlobal) acts across them.
function bankScope(req, res) {
  const cid = getCompanyId(req);
  if (cid == null && !req.scope?.isGlobal) {
    res.status(403).json({ error: 'No company context for this login', code: 'NO_COMPANY' });
    return undefined;
  }
  return cid ?? null;
}
async function ownedBankAccount(req, res) {
  const cid = bankScope(req, res);
  if (cid === undefined) return null;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== String(req.params.id).trim()) {
    res.status(404).json({ error: 'Bank account not found' });
    return null;
  }
  const { rows } = await pool.query(
    `SELECT id FROM bank_accounts WHERE id = $1 AND deleted_at IS NULL AND ($2::int IS NULL OR company_id = $2::int)`,
    [id, cid]);
  if (!rows.length) { res.status(404).json({ error: 'Bank account not found' }); return null; }
  return { id, cid };
}

router.post('/bank-accounts', requirePermission('finance', 'add'), async (req, res) => {
  const cid = bankScope(req, res);
  if (cid === undefined) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const uid = req.user?.userId ?? req.user?.id ?? null;

    // Store last 4 digits for display; backend never returns the raw account_number
    const rawNum = (req.body.account_number || '').replace(/\D/g, '');
    const last4  = rawNum.length >= 4 ? rawNum.slice(-4) : rawNum || null;

    const account = await bankAccountRepo.create({
      ...req.body,
      company_id:          cid,
      account_number_last4: last4,
    }, client);

    // Opening balance (01 Dec 26): posted through the posting guards (balanced,
    // open period, lock date) to the bank's ledger — the approved payment
    // mapping's, else 1001 — against 3005 Opening Balance Equity. It was
    // inserted straight into journal_entries as 'posted' against 3001, which in
    // this chart is SHARE CAPITAL. When Finance later maps this bank to its own
    // ledger, setPaymentGlMapping moves the opening there. A negative
    // (overdraft) opening is posted the other way round.
    const openingBalance = parseFloat(req.body.opening_balance || 0);
    if (openingBalance) {
      const bankLedger = await resolveCashLedger(client, cid, account.id);
      const equity = await accountByCode(client, OPENING_EQUITY_CODE, cid);
      if (!equity) throw Object.assign(new Error('Account 3005 (Opening Balance Equity) is missing — run the database migrations'), { status: 422 });
      const positive = openingBalance > 0;
      await postTwoLine(client, {
        companyId: cid,
        date: req.body.opening_date || localDateStr(),
        entryType: 'OpeningBalance',
        referenceType: 'bank_account',
        referenceId: account.id,
        description: `Opening balance — ${account.account_name}`,
        debit: positive ? bankLedger : equity,
        credit: positive ? equity : bankLedger,
        amount: Math.abs(openingBalance),
        userId: uid,
      });
    }

    await client.query('COMMIT');

    // Return account without raw account_number
    const { account_number: _omit, ...safeAccount } = account;
    res.status(201).json(safeAccount);
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.status || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  } finally {
    client.release();
  }
});

router.get('/bank-accounts', requirePermission('finance', 'view'), async (req, res) => {
  const cid = bankScope(req, res);
  if (cid === undefined) return;
  try {
    const accounts = await bankAccountRepo.findAll({ ...req.query, company_id: cid });
    res.json(accounts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// KPI summary — must be registered before /:id to avoid route conflict
router.get('/bank-accounts/summary', requirePermission('finance', 'view'), async (req, res) => {
  const companyId = bankScope(req, res);
  if (companyId === undefined) return;
  try {
    const params    = companyId != null ? [companyId] : [];
    const cidSQL    = companyId != null ? 'AND ba.company_id = $1' : '';

    // Derive the ledger book balance only when the schema supports the GL link;
    // otherwise sum the stored current_balance (legacy schema).
    const linked = await hasChartAccountLink();
    const totalCashExpr = linked
      ? `COALESCE(SUM(
            CASE WHEN ba.chart_account_id IS NOT NULL
                 THEN COALESCE(coa.opening_balance, 0) + COALESCE(glm.mv, 0)
                 ELSE COALESCE(ba.current_balance, 0) END
          ), 0)::numeric`
      : `COALESCE(SUM(ba.current_balance), 0)::numeric`;
    const totalCashJoins = linked
      ? `LEFT JOIN chart_of_accounts coa ON coa.id = ba.chart_account_id
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS mv
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id
           WHERE jl.account_id = ba.chart_account_id
             -- B-03 (D4): this company's postings only — a shared-chart account
             -- (company_id NULL, e.g. 1002) carries every company's lines.
             AND je.company_id IS NOT DISTINCT FROM ba.company_id
             AND je.status = 'posted'
             AND je.entry_date <= CURRENT_DATE
         ) glm ON true`
      : '';

    const [acctRow, txnRow] = await Promise.all([
      pool.query(`
        SELECT
          ${totalCashExpr}                           AS total_cash_bank,
          COUNT(*)::int                              AS account_count,
          COUNT(CASE WHEN last_reconciled_at IS NULL
                       OR last_reconciled_at < CURRENT_DATE - 30 THEN 1 END)::int AS unreconciled_count
        FROM bank_accounts ba
        ${totalCashJoins}
        WHERE ba.is_active = true AND ba.deleted_at IS NULL ${cidSQL}
      `, params),
      pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN bt.transaction_type = 'Credit' THEN bt.amount ELSE 0 END), 0)::numeric AS inflow_mtd,
          COALESCE(SUM(CASE WHEN bt.transaction_type = 'Debit'  THEN bt.amount ELSE 0 END), 0)::numeric AS outflow_mtd
        FROM bank_transactions bt
        JOIN bank_accounts ba ON ba.id = bt.bank_account_id
        WHERE ba.is_active = true AND ba.deleted_at IS NULL
          AND DATE_TRUNC('month', bt.transaction_date) = DATE_TRUNC('month', CURRENT_DATE)
          ${cidSQL}
      `, params),
    ]);

    res.json({ ...acctRow.rows[0], ...txnRow.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/bank-accounts/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const account = await bankAccountRepo.findById(own.id, own.cid);
    if (!account) return res.status(404).json({ error: 'Bank account not found' });
    res.json(account);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/bank-accounts/:id', requirePermission('finance', 'edit'), captureBefore('bank_accounts'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const account = await bankAccountRepo.update(own.id, req.body, own.cid);
    if (!account) return res.status(404).json({ error: 'Bank account not found' });
    res.json(account);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  }
});

router.delete('/bank-accounts/:id', requirePermission('finance', 'delete'), captureBefore('bank_accounts'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const account = await bankAccountRepo.softDelete(own.id, own.cid);
    if (!account) return res.status(404).json({ error: 'Bank account not found' });
    res.json({ success: true, account });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/bank-accounts/:id/transactions', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const end = req.query.end_date || new Date().toISOString().split('T')[0];
    const start = req.query.start_date || new Date(Date.now() - 90 * 86400000).toISOString().split('T')[0];
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const transactions = await bankAccountRepo.getTransactions(own.id, start, end);
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/bank-accounts/:id/unreconciled', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const transactions = await bankAccountRepo.getUnreconciledTransactions(own.id);
    res.json(transactions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/bank-accounts/:id/statement-lines', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const lines = await bankAccountRepo.getStatementLines(own.id);
    res.json(lines);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/bank-accounts/:id/statement-lines', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const lines = await bankAccountRepo.importStatementLines(own.id, req.body.lines || [], own.cid);
    if (lines === null) return res.status(404).json({ error: 'Bank account not found' });
    res.status(201).json(lines);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/bank-accounts/:id/auto-match', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const result = await bankAccountRepo.autoMatch(own.id);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/bank-accounts/:id/manual-match', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const { statement_line_id, transaction_id } = req.body || {};
    const result = await bankAccountRepo.manualMatch(own.id, statement_line_id, transaction_id, own.cid);
    if (!result) return res.status(404).json({ error: 'Statement line or transaction not found on this bank account' });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/bank-accounts/:id/reconcile', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const own = await ownedBankAccount(req, res);
    if (!own) return;
    const account = await bankAccountRepo.completeReconciliation(own.id, own.cid);
    if (!account) return res.status(404).json({ error: 'Bank account not found' });
    res.json(account);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// PAYMENT BATCHES
// =====================================================
// 'write' is not a permission action this app defines — requirePermission maps
// view/add/edit/delete/approve/export and rejects anything else with a 400
// before it ever consults the matrix, so this route was unreachable for every
// caller regardless of role. Creating a batch is 'add'.
const batchError = (res, error) => res.status(error.status || 500).json({
  error: error.message,
  ...(error.code ? { code: error.code } : {}),
  ...(error.problems ? { problems: error.problems } : {}),
});

router.post('/payment-batches', requirePermission('finance', 'add'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const uid = req.user?.userId ?? req.user?.id;
    const batch = await paymentBatchService.createBatch({ ...req.body, company_id: cid }, uid);
    res.status(201).json(batch);
  } catch (error) {
    batchError(res, error);
  }
});

// Edit a draft / rejected batch (header + lines replaced). ?submit=1 also sends
// it for approval in the same step.
router.put('/payment-batches/:id', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const submit = ['1', 'true'].includes(String(req.query.submit || req.body?.submit || ''));
    const batch = await paymentBatchService.updateBatch(req.params.id, req.body || {}, getCompanyId(req), { submit });
    res.json(batch);
  } catch (error) {
    batchError(res, error);
  }
});

router.delete('/payment-batches/:id', requirePermission('finance', 'delete'), async (req, res) => {
  try {
    res.json(await paymentBatchService.deleteBatch(req.params.id, getCompanyId(req)));
  } catch (error) {
    batchError(res, error);
  }
});

router.get('/payment-batches', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const batches = await paymentBatchService.getBatches({
      ...req.query,
      company_id: getCompanyId(req),
    });
    res.json(batches);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Payees for a batch line: this company's vendors (vendors.id — what the release
// and processing key on), with a verified-bank flag and open-bill outstanding.
router.get('/payment-batches/payees', requirePermission('finance', 'view'), async (req, res) => {
  try {
    res.json(await listPayees(getCompanyId(req)));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// One payee's open bills with what is still free to batch (balance less other
// open batches). ?except_batch=<id> when editing that batch.
router.get('/payment-batches/payees/:vendorId/bills', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const except = /^\d+$/.test(String(req.query.except_batch || '')) ? Number(req.query.except_batch) : null;
    res.json(await listPayeeBills(getCompanyId(req), req.params.vendorId, except));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/payment-batches/summary', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const cidFilter = cid != null ? `AND pb.company_id = ${parseInt(cid, 10)}` : '';
    // "YTD" is the Indian financial year (from 1 April), not the calendar year:
    // on 1 Jan the card used to drop to zero mid-year.
    const result = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN pb.status = 'processed'
          AND pb.processed_at >= ${FY_START_SQL}
          THEN pb.total_amount END), 0)  AS processed_ytd,
        COUNT(CASE WHEN pb.status = 'processed'
          AND pb.processed_at >= ${FY_START_SQL}
          THEN 1 END)                    AS processed_ytd_count,
        COUNT(CASE WHEN pb.status = 'rejected'  THEN 1 END) AS rejected_count,
        COALESCE(SUM(CASE WHEN pb.status = 'pending_approval'
          THEN pb.total_amount END), 0)  AS pending_approval,
        COUNT(CASE WHEN pb.status = 'pending_approval' THEN 1 END) AS pending_count,
        COALESCE(SUM(CASE WHEN pb.status = 'approved'
          THEN pb.total_amount END), 0)  AS approved_ready,
        COUNT(CASE WHEN pb.status = 'approved'  THEN 1 END) AS approved_count,
        COUNT(CASE WHEN pb.status = 'draft'     THEN 1 END) AS draft_count
      FROM payment_batches pb
      WHERE 1=1 ${cidFilter}
    `);
    const row = result.rows[0] || {};
    res.json({
      processed_ytd:       parseFloat(row.processed_ytd       || 0),
      processed_ytd_count: parseInt(row.processed_ytd_count   || 0),
      pending_approval:    parseFloat(row.pending_approval     || 0),
      pending_count:       parseInt(row.pending_count          || 0),
      approved_ready:      parseFloat(row.approved_ready       || 0),
      approved_count:      parseInt(row.approved_count         || 0),
      draft_count:         parseInt(row.draft_count            || 0),
      rejected_count:      parseInt(row.rejected_count         || 0),
    });
  } catch (error) {
    // Was a 200 with zeros, so a broken query showed as "nothing to pay".
    res.status(500).json({ error: error.message });
  }
});

router.get('/payment-batches/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const batch = await paymentBatchService.getBatchById(req.params.id, getCompanyId(req));
    if (!batch) return res.status(404).json({ error: 'Payment batch not found' });
    res.json(batch);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Submitting is the maker's action, not the checker's — deliberately 'edit' and
// not 'approve', so submitting for approval cannot also approve. (Previously
// 'write', which is not a defined action and always returned 400.)
router.post('/payment-batches/:id/submit', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const batch = await paymentBatchService.submitForApproval(req.params.id, getCompanyId(req));
    res.json(batch);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.post('/payment-batches/:id/approve', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const uid = req.user?.userId ?? req.user?.id;
    const batch = await paymentBatchService.approveBatch(req.params.id, uid, getCompanyId(req));
    res.json(batch);
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message,
      ...(error.code ? { code: error.code, eligible_alternates: error.eligible_alternates } : {}),
    });
  }
});

router.post('/payment-batches/:id/reject', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const uid = req.user?.userId ?? req.user?.id;
    // A reason is required, as the Approval Center already asks for one: the
    // maker has to know what to fix before resubmitting.
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ code: 'REASON_REQUIRED', error: 'Give a reason for rejecting this batch' });
    const batch = await paymentBatchService.rejectBatch(req.params.id, uid, reason, getCompanyId(req));
    res.json(batch);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// B-02: the ledger accounts come only from Finance's payment mapping — an
// account id in the request is refused, not used (it used to be the only
// source, and the Payments screen sent none, so no journal was posted).
router.post('/payment-batches/:id/process', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const sent = ['accounts_payable_id', 'bank_account_chart_id'].filter(k => k in (req.body || {}));
    if (sent.length) {
      return res.status(400).json({ code: 'ACCOUNTS_NOT_ACCEPTED', error: `${sent.join(', ')} cannot be supplied — the accounts come from Finance's payment account mapping` });
    }
    const batch = await paymentBatchService.processBatch(req.params.id, getCompanyId(req));
    res.json(batch);
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.problems ? { problems: error.problems } : {}),
      ...(error.journal_code ? { journal_code: error.journal_code } : {}),
    });
  }
});

// PC-02b-0 B-04: a batch's bank file is released once from Finance-verified bank
// details and stored. Both routes need finance:approve (the content holds
// beneficiary accounts); batch reads carry only the file's metadata.
const bankFileError = (res, error) => res.status(error.status || 500).json({
  error: error.message,
  ...(error.code ? { code: error.code } : {}),
  ...(error.problems ? { problems: error.problems } : {}),
});
const bankFileActor = (req) => ({
  userId: req.user?.userId ?? req.user?.id, ip: req.ip, userAgent: req.get('user-agent'),
});

router.post('/payment-batches/:id/release', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const file = await paymentBatchService.releaseBankFile(
      req.params.id, req.body?.format ?? 'generic', getCompanyId(req), bankFileActor(req));
    res.status(201).json(file);
  } catch (error) {
    bankFileError(res, error);
  }
});

// The stored bytes, hash-verified; never regenerated. A `format` other than the
// released one is refused rather than ignored.
router.get('/payment-batches/:id/bank-file', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const file = await paymentBatchService.downloadBankFile(
      req.params.id, req.query.format, getCompanyId(req), bankFileActor(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file.file_name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-SHA256', file.sha256);
    res.end(file.bytes);
  } catch (error) {
    bankFileError(res, error);
  }
});

// =====================================================
// PDC REGISTER
// =====================================================

// Helper: get company_id from request
function getCompanyId(req) {
  return req.scope?.company_id ?? companyOf(req);
}

// Summary KPIs for PDC Outstanding tab
router.get('/pdc/summary', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const cidFilter = cid != null ? `AND p.company_id = ${parseInt(cid, 10)}` : '';

    const today = new Date().toISOString().split('T')[0];
    const weekEnd = new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0];

    const [receivable, payable, dueWeek, bounced] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS total
         FROM pdc_register p
         WHERE cheque_type='receivable' AND status IN ('pending','deposited') ${cidFilter}`
      ).catch(() => ({ rows: [{ cnt: 0, total: 0 }] })),
      pool.query(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS total
         FROM pdc_register p
         WHERE cheque_type='payable' AND status IN ('pending','deposited') ${cidFilter}`
      ).catch(() => ({ rows: [{ cnt: 0, total: 0 }] })),
      pool.query(
        `SELECT COALESCE(SUM(amount),0) AS total
         FROM pdc_register p
         WHERE status = 'pending' AND cheque_date BETWEEN $1 AND $2 ${cidFilter}`,
        [today, weekEnd]
      ).catch(() => ({ rows: [{ total: 0 }] })),
      pool.query(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS total
         FROM pdc_register p
         WHERE status = 'bounced' ${cidFilter}`
      ).catch(() => ({ rows: [{ cnt: 0, total: 0 }] })),
    ]);

    res.json({
      receivable_total:  parseFloat(receivable.rows[0]?.total || 0),
      receivable_count:  parseInt(receivable.rows[0]?.cnt || 0),
      payable_total:     parseFloat(payable.rows[0]?.total || 0),
      payable_count:     parseInt(payable.rows[0]?.cnt || 0),
      due_week:          parseFloat(dueWeek.rows[0]?.total || 0),
      bounced_amount:    parseFloat(bounced.rows[0]?.total || 0),
      bounced_count:     parseInt(bounced.rows[0]?.cnt || 0),
    });
  } catch (e) {
    res.json({ receivable_total: 0, receivable_count: 0, payable_total: 0, payable_count: 0, due_week: 0, bounced_amount: 0, bounced_count: 0 });
  }
});

// Shared PDC field checks (01 Dec 26). The insert took any cheque_type (the
// register filters only know receivable/payable, so anything else vanished from
// every list), a zero or negative amount, a blank cheque number, and another
// company's bank account. Returns an error string or null.
async function pdcFieldError(cid, b, { requireFuture = true } = {}) {
  if (!['receivable', 'payable'].includes(b.cheque_type)) return 'Type must be Received (receivable) or Issued (payable)';
  if (!String(b.cheque_number || '').trim()) return 'Cheque number is required';
  if (!(parseFloat(b.amount) > 0)) return 'Amount must be greater than zero';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.cheque_date || ''))) return 'Cheque date is required (YYYY-MM-DD)';
  // Compared as calendar dates in the business time zone — `new Date('Y-M-D')`
  // is UTC midnight, which let a cheque dated today through before 05:30 IST.
  if (requireFuture) {
    const { rows: [{ future }] } = await pool.query(`SELECT $1::date > CURRENT_DATE AS future`, [b.cheque_date]);
    if (!future) return 'Cheque date must be a future date for a post-dated cheque';
  }
  if (b.bank_account_id) {
    const { rows } = await pool.query(
      `SELECT 1 FROM bank_accounts WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`,
      [/^\d+$/.test(String(b.bank_account_id)) ? b.bank_account_id : null, cid]);
    if (!rows.length) return 'The bank account is not a bank account of this company';
  }
  // Optional link to what the cheque settles: an invoice of the customer (received)
  // or a bill of the supplier (issued). Clearing then settles that document.
  if (b.reference_type || b.reference_id) {
    const want = b.cheque_type === 'receivable' ? 'invoice' : 'bill';
    if (b.reference_type !== want || !/^\d+$/.test(String(b.reference_id ?? ''))) {
      return `A ${b.cheque_type === 'receivable' ? 'received' : 'issued'} cheque can be linked only to ${want === 'invoice' ? 'an invoice' : 'a bill'}`;
    }
    const table = want === 'invoice' ? 'invoices' : 'bills';
    const partyCol = want === 'invoice' ? 'customer_id' : 'supplier_id';
    const { rows: [doc] } = await pool.query(
      `SELECT ${partyCol}::text AS party, lower(COALESCE(status, '')) AS status FROM ${table}
        WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`, [b.reference_id, cid]);
    if (!doc) return `The linked ${want} is not ${want === 'invoice' ? 'an invoice' : 'a bill'} of this company`;
    if (b.party_id && doc.party && doc.party !== String(b.party_id)) return `The linked ${want} belongs to another party`;
    if (['paid', 'cancelled', 'void'].includes(doc.status)) return `The linked ${want} is already ${doc.status}`;
  }
  return null;
}

router.post('/pdc', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const { cheque_type, cheque_number, cheque_date, amount, party_id, bank_account_id, bank_name, reference_type, reference_id, notes } = req.body;

    const bad = await pdcFieldError(cid, req.body || {});
    if (bad) return res.status(400).json({ error: bad });

    // Daily Payment Request: issuing a cheque commits the money, so an issued
    // cheque uses its approval now — the linked bill's line, or an approved
    // GST / other line (payment_request_line_id). Bounce / cancel gives it back.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [row] } = await client.query(
        `INSERT INTO pdc_register (company_id, cheque_type, cheque_number, cheque_date, amount, party_id, bank_account_id, bank_name, reference_type, reference_id, notes, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending') RETURNING *`,
        [cid, cheque_type, String(cheque_number).trim(), cheque_date, amount, party_id || null, bank_account_id || null, bank_name || null,
         reference_type || null, reference_id || null, notes || null]);
      let out = row;
      if (cheque_type === 'payable' && (cid == null || (await dprSettings(cid, client)).required)) {
        const uid = req.user?.userId ?? req.user?.id ?? null;
        const ref = `CHQ ${String(cheque_number).trim()}`;
        const line = reference_type === 'bill' && reference_id
          ? await consumeApproval(client, { companyId: cid, type: 'supplier_bill', sourceId: reference_id, amount: parseFloat(amount), reference: ref, userId: uid, label: 'The bill this cheque pays' })
          : await consumeLineById(client, { companyId: cid, lineId: req.body?.payment_request_line_id, amount: parseFloat(amount), reference: ref, userId: uid, what: 'This cheque' });
        if (line) ({ rows: [out] } = await client.query(`UPDATE pdc_register SET payment_request_line_id = $1 WHERE id = $2 RETURNING *`, [line.id, row.id]));
      }
      await client.query('COMMIT');
      res.status(201).json(out);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  } catch (error) {
    res.status(error.status && error.status < 500 ? error.status : 500).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  }
});

router.get('/pdc', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const params = [];
    let where = '1=1';

    if (cid != null) {
      params.push(parseInt(cid, 10));
      where += ` AND p.company_id = $${params.length}`;
    }
    if (req.query.cheque_type) {
      params.push(req.query.cheque_type);
      where += ` AND p.cheque_type = $${params.length}`;
    }
    if (req.query.status) {
      params.push(req.query.status);
      where += ` AND p.status = $${params.length}`;
    }
    if (req.query.from_date) {
      params.push(req.query.from_date);
      where += ` AND p.cheque_date >= $${params.length}`;
    }
    if (req.query.to_date) {
      params.push(req.query.to_date);
      where += ` AND p.cheque_date <= $${params.length}`;
    }
    if (req.query.party_id) {
      params.push(req.query.party_id);
      where += ` AND p.party_id = $${params.length}`;
    }

    const result = await pool.query(
      `SELECT p.*,
              pt.name AS party_name,
              ba.account_name,
              (p.cheque_date::date - CURRENT_DATE) AS days_until_due
       FROM pdc_register p
       LEFT JOIN parties pt ON p.party_id = pt.id
       LEFT JOIN bank_accounts ba ON p.bank_account_id = ba.id
       WHERE ${where}
       ORDER BY p.cheque_date ASC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Edit a cheque that is still pending (01 Dec 26 — a typo in the cheque number,
// date or amount could only be fixed by cancelling and re-entering it). Once it
// is deposited, cleared or bounced the record is history and stays as it is.
router.put('/pdc/:id', requirePermission('finance', 'edit'), captureBefore('pdc_register'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'PDC not found' });
    const { rows: [cur] } = await pool.query(
      `SELECT *, to_char(cheque_date, 'YYYY-MM-DD') AS cheque_date_str FROM pdc_register WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL`,
      [req.params.id, cid]);
    if (!cur) return res.status(404).json({ error: 'PDC not found' });
    if (cur.status !== 'pending') return res.status(409).json({ error: `This cheque is ${cur.status}; only a pending cheque can be edited` });
    if (cur.payment_request_line_id && ['cheque_type', 'amount', 'reference_type', 'reference_id'].some(k => req.body[k] !== undefined && String(req.body[k] ?? '') !== String(cur[k] ?? ''))) {
      return res.status(409).json({ code: 'PDC_APPROVAL_LOCKED', error: 'This cheque uses an approved payment request line, so its amount and what it pays cannot change. Cancel it and issue a new cheque.' });
    }

    const next = {
      cheque_type: req.body.cheque_type ?? cur.cheque_type,
      cheque_number: req.body.cheque_number ?? cur.cheque_number,
      cheque_date: req.body.cheque_date ?? cur.cheque_date_str,
      amount: req.body.amount ?? cur.amount,
      bank_account_id: req.body.bank_account_id === undefined ? cur.bank_account_id : (req.body.bank_account_id || null),
      party_id: req.body.party_id === undefined ? cur.party_id : (req.body.party_id || null),
      reference_type: req.body.reference_type === undefined ? cur.reference_type : (req.body.reference_type || null),
      reference_id: req.body.reference_id === undefined ? cur.reference_id : (req.body.reference_id || null),
    };
    if (!next.reference_type || !next.reference_id) { next.reference_type = null; next.reference_id = null; }
    const bad = await pdcFieldError(cid, next, { requireFuture: req.body.cheque_date !== undefined });
    if (bad) return res.status(400).json({ error: bad });

    const { rows: [row] } = await pool.query(
      `UPDATE pdc_register
          SET cheque_type = $1, cheque_number = $2, cheque_date = $3, amount = $4,
              party_id = $5, bank_account_id = $6, bank_name = $7, notes = $8,
              reference_type = $10, reference_id = $11, updated_at = CURRENT_TIMESTAMP
        WHERE id = $9 AND status = 'pending' RETURNING *`,
      [next.cheque_type, String(next.cheque_number).trim(), next.cheque_date, parseFloat(next.amount),
       next.party_id,
       next.bank_account_id,
       req.body.bank_name === undefined ? cur.bank_name : (req.body.bank_name || null),
       req.body.notes === undefined ? cur.notes : (req.body.notes || null),
       cur.id, next.reference_type, next.reference_id]);
    if (!row) return res.status(409).json({ error: 'The cheque changed status meanwhile; reload and try again' });
    res.json(row);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/pdc/:id/status', requirePermission('finance', 'approve'), captureBefore('pdc_register'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const { status, cleared_date, bounce_reason, bounce_charges } = req.body;
    // Clearing and bouncing post to the ledger, so they go only through their
    // own routes; this generic setter could mark a cheque cleared with nothing
    // posted (01 Dec 26).
    if (['cleared', 'bounced', 'deposited', 'cancelled'].includes(status)) {
      return res.status(409).json({ code: 'USE_TRANSITION_ROUTE', error: `Use POST /pdc/:id/${status === 'cleared' ? 'clear' : status === 'bounced' ? 'bounce' : status === 'cancelled' ? 'cancel' : 'deposit'}` });
    }
    // An issued cheque moves only through its own routes while payments need
    // approval: reviving a bounced / cancelled one would pay without one.
    {
      const { rows: [cur] } = await pool.query(`SELECT cheque_type, payment_request_line_id FROM pdc_register WHERE id = $1 AND ($2::int IS NULL OR company_id = $2)`,
        [/^\d+$/.test(req.params.id) ? req.params.id : null, cid]);
      if (cur?.cheque_type === 'payable' && (cur.payment_request_line_id || cid == null || (await dprSettings(cid)).required)) {
        return res.status(409).json({ code: 'USE_TRANSITION_ROUTE', error: 'An issued cheque moves through Deposit, Clear, Bounce or Cancel — not this status setter.' });
      }
    }
    const cidFilter = cid != null ? ` AND company_id = ${parseInt(cid, 10)}` : '';
    const result = await pool.query(
      `UPDATE pdc_register
       SET status = $1, cleared_date = $2, bounce_reason = $3, bounce_charges = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $5${cidFilter} RETURNING *`,
      [status, cleared_date || null, bounce_reason || null, bounce_charges || 0, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'PDC not found' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mark PDC as deposited
router.post('/pdc/:id/deposit', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const cidFilter = cid != null ? ` AND company_id = ${parseInt(cid, 10)}` : '';
    const { deposit_date } = req.body;
    const result = await pool.query(
      `UPDATE pdc_register
       SET status = 'deposited', deposit_date = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND status = 'pending'${cidFilter} RETURNING *`,
      [deposit_date || new Date().toISOString().split('T')[0], req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'PDC not found or already deposited' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mark PDC as cleared (after bank confirms)
const pdcError = (res, error) => res.status(error.status && error.status < 500 ? error.status : 500)
  .json({ error: error.message, ...(error.code ? { code: error.code } : {}) });

// Lock one of the company's cheques for a transition.
async function lockPdc(client, id, cid) {
  if (!/^\d+$/.test(String(id))) return null;
  const { rows: [p] } = await client.query(
    `SELECT *, to_char(cheque_date, 'YYYY-MM-DD') AS cheque_date_str FROM pdc_register
      WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL FOR UPDATE`, [id, cid]);
  return p || null;
}

/**
 * Mark a deposited cheque cleared — and account for the money (01 Dec 26; it
 * only flipped the status, so a cleared cheque never reached the books).
 *   received (receivable): a customer receipt for the party — Dr the bank's
 *     ledger / Cr Accounts Receivable, allocated to the linked invoice when the
 *     cheque references one — with a bank book line;
 *   issued (payable): Dr Accounts Payable / Cr the bank's ledger, the linked
 *     bill's balance reduced, with a bank book line.
 * The bank account is the cheque's, or one chosen now. All in one transaction.
 */
router.post('/pdc/:id/clear', requirePermission('finance', 'approve'), async (req, res) => {
  const cid = getCompanyId(req);
  const uid = req.user?.userId ?? req.user?.id ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pdc = await lockPdc(client, req.params.id, cid);
    if (!pdc) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'PDC not found' }); }
    if (pdc.status !== 'deposited') { await client.query('ROLLBACK'); return res.status(409).json({ error: `This cheque is ${pdc.status}; only a deposited cheque can be cleared` }); }

    const clearedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.cleared_date || '')) ? req.body.cleared_date : localDateStr();
    const bankId = req.body?.bank_account_id || pdc.bank_account_id;
    if (!bankId) throw Object.assign(new Error('Choose the bank account the cheque cleared through'), { status: 422, code: 'BANK_ACCOUNT_REQUIRED' });
    const bankLedger = await resolveCashLedger(client, pdc.company_id ?? cid, bankId);
    const amount = parseFloat(pdc.amount);
    let posted;

    if (pdc.cheque_type === 'receivable') {
      if (!pdc.party_id) throw Object.assign(new Error('Set the customer on this cheque (Edit) before clearing it — the receipt needs one'), { status: 422, code: 'PARTY_REQUIRED' });
      const allocations = pdc.reference_type === 'invoice' && pdc.reference_id
        ? [{ invoice_id: pdc.reference_id, allocated_amount: amount }] : [];
      const receipt = await receiptService.createReceipt({
        company_id: pdc.company_id ?? cid,
        customer_id: pdc.party_id,
        receipt_date: clearedDate,
        amount,
        payment_method: 'cheque',
        reference_number: `PDC ${pdc.cheque_number}`,
        notes: `Post-dated cheque #${pdc.cheque_number} cleared`,
        bank_account_id: bankId,
        allocations,
      }, uid, client);
      posted = { journal_entry_id: receipt.journal_entry_id, receipt_id: receipt.id, receipt_number: receipt.receipt_number };
    } else {
      if (pdc.reference_type === 'bill' && pdc.reference_id) {
        const { rows: [b] } = await client.query(
          `SELECT id, bill_number, COALESCE(balance, total_amount - COALESCE(paid_amount, 0)) AS due FROM bills
            WHERE id = $1 AND ($2::int IS NULL OR company_id = $2) AND deleted_at IS NULL FOR UPDATE`, [pdc.reference_id, pdc.company_id ?? cid]);
        if (!b) throw Object.assign(new Error('The bill this cheque references is not a bill of this company'), { status: 422 });
        if (amount > parseFloat(b.due) + 0.005) throw Object.assign(new Error(`${b.bill_number} has only ₹${parseFloat(b.due).toFixed(2)} due`), { status: 422 });
        await billRepo.updatePayment(client, b.id, amount);
      }
      const payable = await resolvePayable(client, pdc.company_id ?? cid);
      posted = await postTwoLine(client, {
        companyId: pdc.company_id ?? cid, date: clearedDate, entryType: 'Payment',
        referenceType: 'pdc', referenceId: pdc.id,
        description: `Issued cheque #${pdc.cheque_number} cleared`,
        debit: payable, credit: bankLedger, amount, userId: uid,
      });
      await recordBankLine(client, {
        bankAccountId: bankId, date: clearedDate, direction: 'Debit', amount,
        reference: `CHQ ${pdc.cheque_number}`, description: `Issued cheque #${pdc.cheque_number}`,
        journalEntryId: posted.journal_entry_id,
      });
    }

    const { rows: [row] } = await client.query(
      `UPDATE pdc_register SET status = 'cleared', cleared_date = $1, bank_account_id = $2, updated_at = CURRENT_TIMESTAMP
        WHERE id = $3 RETURNING *`, [clearedDate, bankId, pdc.id]);
    await client.query('COMMIT');
    res.json({ ...row, ...posted });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    pdcError(res, error);
  } finally {
    client.release();
  }
});

// Mark PDC as bounced. Nothing was posted for it yet (posting happens at
// clearing), so there is nothing to reverse; bank charges levied for the
// bounce are posted Dr 5030 Bank Charges / Cr the bank's ledger (01 Dec 26 —
// they were stored and never accounted for).
router.post('/pdc/:id/bounce', requirePermission('finance', 'approve'), async (req, res) => {
  const cid = getCompanyId(req);
  const uid = req.user?.userId ?? req.user?.id ?? null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pdc = await lockPdc(client, req.params.id, cid);
    if (!pdc) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'PDC not found' }); }
    if (!['deposited', 'pending'].includes(pdc.status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: `This cheque is ${pdc.status}; it cannot bounce now` }); }
    const reason = String(req.body?.bounce_reason || '').trim();
    if (!reason) throw Object.assign(new Error('A bounce reason is required'), { status: 422 });
    const charges = Math.max(0, Math.round((parseFloat(req.body?.bounce_charges) || 0) * 100) / 100);
    const bankId = req.body?.bank_account_id || pdc.bank_account_id;
    if (charges > 0) {
      if (!bankId) throw Object.assign(new Error('Choose the bank account that levied the charges'), { status: 422, code: 'BANK_ACCOUNT_REQUIRED' });
      const date = localDateStr();
      const bankLedger = await resolveCashLedger(client, pdc.company_id ?? cid, bankId);
      const posted = await postTwoLine(client, {
        companyId: pdc.company_id ?? cid, date, entryType: 'Payment',
        referenceType: 'pdc_bounce', referenceId: pdc.id,
        description: `Bank charges — cheque #${pdc.cheque_number} bounced`,
        debit: BANK_CHARGES_CODE, credit: bankLedger, amount: charges, userId: uid,
      });
      await recordBankLine(client, {
        bankAccountId: bankId, date, direction: 'Debit', amount: charges,
        reference: `BOUNCE ${pdc.cheque_number}`, description: `Cheque return charges #${pdc.cheque_number}`,
        journalEntryId: posted.journal_entry_id,
      });
    }
    if (pdc.cheque_type === 'payable' && pdc.payment_request_line_id) {
      await releasePayment(client, { companyId: pdc.company_id ?? cid, lineId: pdc.payment_request_line_id, amount: parseFloat(pdc.amount) });
    }
    const { rows: [row] } = await client.query(
      `UPDATE pdc_register SET status = 'bounced', bounce_reason = $1, bounce_charges = $2,
              bank_account_id = COALESCE($3, bank_account_id), updated_at = CURRENT_TIMESTAMP
        WHERE id = $4 RETURNING *`, [reason, charges, bankId || null, pdc.id]);
    await client.query('COMMIT');
    res.json(row);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    pdcError(res, error);
  } finally {
    client.release();
  }
});

// Cancel PDC
router.post('/pdc/:id/cancel', requirePermission('finance', 'approve'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const cidFilter = cid != null ? ` AND company_id = ${parseInt(cid, 10)}` : '';
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE pdc_register
         SET status = 'cancelled', notes = COALESCE(notes,'') || ' [Cancelled: ' || $1 || ']', updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND status = 'pending'${cidFilter} RETURNING *`,
        [req.body.reason || '', req.params.id]
      );
      const row = result.rows[0];
      if (!row) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'PDC not found or already processed' }); }
      if (row.cheque_type === 'payable' && row.payment_request_line_id) {
        await releasePayment(client, { companyId: row.company_id ?? cid, lineId: row.payment_request_line_id, amount: parseFloat(row.amount) });
      }
      await client.query('COMMIT');
      res.json(row);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PDC History/Report — cleared, bounced, cancelled cheques
router.get('/pdc/history', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const { from_date, to_date, cheque_type, status, party_id } = req.query;
    const params = [];
    let where = `p.status IN ('cleared','bounced','cancelled')`;

    if (cid != null) {
      params.push(parseInt(cid, 10));
      where += ` AND p.company_id = $${params.length}`;
    }
    if (from_date)   { params.push(from_date);              where += ` AND p.cheque_date >= $${params.length}`; }
    if (to_date)     { params.push(to_date);                where += ` AND p.cheque_date <= $${params.length}`; }
    if (cheque_type) { params.push(cheque_type);            where += ` AND p.cheque_type = $${params.length}`; }
    if (status)      { params.push(status);                 where += ` AND p.status = $${params.length}`; }
    if (party_id)    { params.push(parseInt(party_id, 10)); where += ` AND p.party_id = $${params.length}`; }

    const { rows } = await pool.query(
      `SELECT p.*,
              pt.name AS party_name,
              ba.account_name,
              ba.bank_name AS account_bank
       FROM pdc_register p
       LEFT JOIN parties pt ON p.party_id = pt.id
       LEFT JOIN bank_accounts ba ON p.bank_account_id = ba.id
       WHERE ${where}
       ORDER BY p.cheque_date DESC`,
      params
    );

    const cleared = rows.filter(r => r.status === 'cleared');
    const bounced = rows.filter(r => r.status === 'bounced');
    const cleared_total = cleared.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const bounced_total = bounced.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    const bounce_rate = rows.length > 0
      ? ((bounced.length / rows.length) * 100).toFixed(1)
      : '0.0';
    const clearable = cleared.filter(r => r.cleared_date && r.cheque_date);
    const avg_days_to_clear = clearable.length > 0
      ? Math.round(
          clearable.reduce((s, r) => s + Math.abs((new Date(r.cleared_date) - new Date(r.cheque_date)) / 86400000), 0)
          / clearable.length
        )
      : 0;

    res.json({
      cheques: rows,
      stats: { cleared_total, bounced_total, bounce_rate, avg_days_to_clear },
    });
  } catch (e) {
    res.json({ cheques: [], stats: { cleared_total: 0, bounced_total: 0, bounce_rate: '0.0', avg_days_to_clear: 0 } });
  }
});

// =====================================================
// EXPENSE CATEGORIES
// =====================================================
//
// ⚠ This used to read the `expense_categories` TABLE — 11 curated rows written
// only by the seed script and read by nothing, while two different hardcoded
// lists in the frontend wrote the actual claim categories. §173 folded all
// three into the two-level EXPENSE_TYPE / EXPENSE_CATEGORY master, so this now
// answers from there. It returns id, name, parent_name, sort_order, is_active.
// `description` is NOT carried over: the master holds no descriptions, and
// filling that key with the parent name to preserve the old shape would be a
// field that lies. Nothing calls this endpoint, so there is nothing to break.
//
// The table itself is left in place, unread. Dropping it is a separate call.
router.get('/expense-categories', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = req.scope?.company_id ?? null;
    const result = await pool.query(
      `SELECT m.id, m.value AS name, p.value AS parent_name, m.sort_order, m.is_active
         FROM master_values m
         LEFT JOIN master_values p ON p.id = m.parent_id
        WHERE m.type = 'EXPENSE_CATEGORY' AND m.is_active = true
          AND (m.company_id IS NULL OR m.company_id = $1)
        ORDER BY p.value, m.sort_order NULLS LAST, m.value`,
      [companyId]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// COMPLIANCE ANALYTICS
// =====================================================
router.get('/analytics/without-bill', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const result = await pool.query(
      `SELECT 
        ec.name as category,
        COUNT(*) as count,
        SUM(eci.amount) as total_amount
       FROM expense_claim_items eci
       JOIN expense_categories ec ON eci.category_id = ec.id
       JOIN expense_claims ecl ON eci.expense_claim_id = ecl.id
       WHERE eci.bill_status = 'without_bill'
       AND ecl.claim_date BETWEEN $1 AND $2
       GROUP BY ec.name
       ORDER BY total_amount DESC`,
      [start_date, end_date]
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/analytics/gst-claimable', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    // `is_gst_claimable` has never existed; the claimable flag is expense_claims
    // .gst_verified. gst_amount also lives on the claim, not the item — joining
    // expense_claim_items multiplied every claim's GST by its line count.
    const result = await pool.query(
      `SELECT
        COALESCE(SUM(CASE WHEN ecl.gst_verified THEN ecl.gst_amount ELSE 0 END), 0)        AS claimable_gst,
        COALESCE(SUM(CASE WHEN NOT COALESCE(ecl.gst_verified, false)
                          THEN ecl.gst_amount ELSE 0 END), 0)                              AS non_claimable_gst,
        COALESCE(SUM(ecl.gst_amount), 0)                                                   AS total_gst
       FROM expense_claims ecl
       WHERE ecl.deleted_at IS NULL
         AND ($3::int IS NULL OR ecl.company_id = $3)
         AND ($1::date IS NULL OR ecl.claim_date >= $1::date)
         AND ($2::date IS NULL OR ecl.claim_date <= $2::date)`,
      [start_date || null, end_date || null, getCompanyId(req)]
    );
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// FINANCIAL RATIOS
// =====================================================
router.get('/ratios', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const { as_of_date } = req.query;
    const ratios = await financialRatiosService.calculateRatios(as_of_date || new Date().toISOString().split('T')[0], getCompanyId(req));
    res.json(ratios);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/ratios/comparative', requirePermission('finance', 'view'), async (req, res) => {
  try {
    // Undefined dates reached the service as `undefined` and blew up with
    // "Invalid time value". Default the same way GET /ratios does.
    const today = new Date();
    const priorYear = new Date(today);
    priorYear.setFullYear(priorYear.getFullYear() - 1);
    const currentDate  = req.query.current_date  || today.toISOString().split('T')[0];
    const previousDate = req.query.previous_date || priorYear.toISOString().split('T')[0];
    const comparison = await financialRatiosService.getComparativeRatios(currentDate, previousDate, getCompanyId(req));
    res.json(comparison);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// TICKETING SYSTEM
// =====================================================
router.post('/tickets', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const ticketNumber = await ticketRepo.getNextTicketNumber();
    const ticket = await ticketRepo.create({
      ...req.body,
      ticket_number: ticketNumber
    });
    res.status(201).json(ticket);
  } catch (error) {
    // The repository refuses an unknown category with statusCode 400. A blanket
    // 500 here reported a caller's bad input as a server fault, which is the
    // difference between "pick a real category" and "the helpdesk is down".
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

router.get('/tickets', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const tickets = await ticketRepo.findAll(req.query);
    res.json(tickets);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/tickets/:id', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const ticket = await ticketRepo.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }
    ticket.conversations = await ticketRepo.getConversations(req.params.id);
    res.json(ticket);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/tickets/:id/status', requirePermission('finance', 'edit'), captureBefore('support_tickets'), async (req, res) => {
  try {
    const ticket = await ticketRepo.updateStatus(req.params.id, req.body.status, req.user.userId ?? req.user.id);
    res.json(ticket);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/tickets/:id/assign', requirePermission('finance', 'edit'), captureBefore('support_tickets'), async (req, res) => {
  try {
    const ticket = await ticketRepo.assignTicket(req.params.id, req.body.assigned_to);
    res.json(ticket);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/tickets/:id/conversations', requirePermission('finance', 'edit'), async (req, res) => {
  try {
    const conversation = await ticketRepo.addConversation({
      ticket_id: req.params.id,
      ...req.body,
      created_by: req.user.userId ?? req.user.id
    });
    res.status(201).json(conversation);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/tickets/dashboard/stats', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const stats = await ticketRepo.getDashboardStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Ticket categories ────────────────────────────────────────────────────────
//
// Until §173 this was a GET and nothing else: `ticket_categories` could not be
// changed from a module page OR from Master Data Setup, so adding a category
// meant a database insert. The writes below are what make it a master rather
// than a fixture.
//
// Names are unique case-insensitively (ux_ticket_categories_name). That index
// is load-bearing beyond tidiness: support_tickets stores the category as TEXT
// as well as by id, and the migration's backfill matches the two on name.
router.get('/ticket-categories', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM ticket_categories WHERE is_active = true ORDER BY name'
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/ticket-categories', requirePermission('finance', 'add'), async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  const description = String(req.body?.description ?? '').trim() || null;
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  if (name.length > 100) return res.status(400).json({ error: 'Category name must be 100 characters or fewer' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO ticket_categories (name, description, is_active)
       VALUES ($1, $2, true) RETURNING *`,
      [name, description]
    );
    res.status(201).json(rows[0]);
  } catch (error) {
    // A retired category still occupies the unique name, so say which case it
    // is — "already exists" sends someone hunting a row that is not in the list.
    if (error.code === '23505') {
      const { rows } = await pool.query(
        'SELECT id, is_active FROM ticket_categories WHERE LOWER(BTRIM(name)) = LOWER(BTRIM($1))', [name]
      );
      return res.status(409).json({
        error: rows[0] && rows[0].is_active === false
          ? `"${name}" exists but was removed. Restore it instead of adding a second one.`
          : `"${name}" is already a ticket category.`,
        existing: rows[0] ?? null,
      });
    }
    res.status(500).json({ error: error.message });
  }
});

router.put('/ticket-categories/:id', requirePermission('finance', 'edit'), captureBefore('ticket_categories'), async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  try {
    const { rows } = await pool.query(
      `UPDATE ticket_categories
          SET name = $1, description = COALESCE($2, description)
        WHERE id = $3 RETURNING *`,
      [name, String(req.body?.description ?? '').trim() || null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    // The tickets carry the category as text too, so a rename that only touched
    // the master would leave every existing ticket showing the old name and no
    // longer matching its own category row.
    await pool.query(
      'UPDATE support_tickets SET category = $1 WHERE category_id = $2', [name, req.params.id]
    );
    res.json(rows[0]);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: `"${name}" is already a ticket category.` });
    res.status(500).json({ error: error.message });
  }
});

// Soft delete. Tickets already filed under it keep their category text — a
// retired category stops being offered, it does not rewrite history.
router.delete('/ticket-categories/:id', requirePermission('finance', 'delete'), captureBefore('ticket_categories'), async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      'UPDATE ticket_categories SET is_active = false WHERE id = $1', [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/sla-policies', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM sla_policies WHERE is_active = true ORDER BY priority'
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── Credit limits — read from the party, the one store (2 Dec 26) ────────────
// This read the retired credit_limits table, across every company, and
// answered [] on any error.
router.get('/credit-limits', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const rows = await partyCredit.creditPositions(companyOf(req));
    res.json(rows.filter(r => r.credit_limit != null || r.credit_hold).map(r => ({
      ...r, customer_id: r.party_id, customer_name: r.name,
      credit_terms_days: r.payment_terms, current_outstanding: r.exposure, hold_reason: r.credit_hold_reason,
    })));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Journal entries (migrated from financeNewRoutes) ─────────────────────────
router.get('/journal-entries', requirePermission('finance', 'view'), getJournalEntries);
router.post('/journal-entries', requirePermission('finance', 'approve'), createJournalEntry);

// ── Accounting periods (migrated from financeNewRoutes) ───────────────────────
router.get('/periods', requirePermission('finance', 'view'), getPeriods);
router.post('/periods/:id/close',   requirePermission('finance', 'approve'), closePeriod);
router.post('/periods/:id/reopen',  requirePermission('finance', 'approve'), reopenPeriod);
// Monthly periods for a financial year, and the saved close checklist (1 Dec 26).
router.post('/periods/create-monthly', requirePermission('finance', 'approve'), createMonthlyPeriodsHandler);
router.put('/periods/:id/checklist',   requirePermission('finance', 'edit'), saveChecklistItemHandler);
// Real figures for the close decision, replacing PeriodClosing.jsx's hardcoded
// CURRENT_SUMMARY. Read-only, so it takes finance:view like the listing above.
router.get('/periods/:id/summary',  requirePermission('finance', 'view'), getPeriodSummary);

// ── CFO dashboard (migrated from financeNewRoutes) ────────────────────────────
router.get('/cfo-dashboard', requirePermission('finance', 'view'), getCFODashboard);

// ── PDC Outstanding (legacy compat — redirects to /pdc?status=pending) ───────
router.get('/pdc-outstanding', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const cidFilter = cid != null ? ` AND p.company_id = ${parseInt(cid, 10)}` : '';
    const { rows } = await pool.query(
      `SELECT p.*, pt.name AS party_name, ba.account_name,
              (p.cheque_date::date - CURRENT_DATE) AS days_until_due
       FROM pdc_register p
       LEFT JOIN parties pt ON p.party_id = pt.id
       LEFT JOIN bank_accounts ba ON p.bank_account_id = ba.id
       WHERE p.status IN ('pending','deposited')${cidFilter}
       ORDER BY p.cheque_date`
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  } catch { res.json([]); }
});

// ── Purchase Dashboard / Payables ─────────────────────────────────────────────
router.get('/purchase-dashboard/payable', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const params    = companyId != null ? [companyId] : [];
    const cidSQL    = companyId != null ? ' AND b.company_id = $1' : '';

    const amtCol = `COALESCE(b.total_amount, b.net_payable, b.amount, 0)`;

    const [totalRow, overdueRow, dueRow, recentRows] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(${amtCol}),0) AS total FROM bills b WHERE b.status NOT IN ('paid','cancelled','void') AND b.deleted_at IS NULL${cidSQL}`,
        params
      ).catch(() => ({ rows: [{ total: 0 }] })),
      pool.query(
        `SELECT COALESCE(SUM(${amtCol}),0) AS total FROM bills b WHERE b.status NOT IN ('paid','cancelled','void') AND b.deleted_at IS NULL AND b.due_date < CURRENT_DATE${cidSQL}`,
        params
      ).catch(() => ({ rows: [{ total: 0 }] })),
      pool.query(
        `SELECT COALESCE(SUM(${amtCol}),0) AS total FROM bills b WHERE b.status NOT IN ('paid','cancelled','void') AND b.deleted_at IS NULL AND b.due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 30${cidSQL}`,
        params
      ).catch(() => ({ rows: [{ total: 0 }] })),
      pool.query(
        `SELECT b.id, b.bill_number, b.bill_date, b.due_date, b.status,
                ${amtCol} AS amount,
                COALESCE(p.name, b.party_name) AS vendor_name
         FROM bills b LEFT JOIN parties p ON b.supplier_id = p.id
         WHERE b.status NOT IN ('paid','cancelled','void') AND b.deleted_at IS NULL${cidSQL}
         ORDER BY b.due_date NULLS LAST LIMIT 20`,
        params
      ).catch(() => ({ rows: [] })),
    ]);
    res.json({
      total_payable:  parseFloat(totalRow.rows[0]?.total || 0),
      overdue:        parseFloat(overdueRow.rows[0]?.total || 0),
      due_in_30_days: parseFloat(dueRow.rows[0]?.total || 0),
      bills:          recentRows.rows,
    });
  } catch (e) { res.json({ total_payable: 0, overdue: 0, due_in_30_days: 0, bills: [] }); }
});

// ── Report PDC (legacy compat — history tab uses /pdc with status filter) ────
router.get('/report-pdc', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const { cheque_type, status, from_date, to_date } = req.query;
    const params = [];
    let where = '1=1';
    if (cid != null) { params.push(parseInt(cid, 10)); where += ` AND p.company_id=$${params.length}`; }
    if (cheque_type) { params.push(cheque_type); where += ` AND p.cheque_type=$${params.length}`; }
    if (status)      { params.push(status);       where += ` AND p.status=$${params.length}`; }
    if (from_date)   { params.push(from_date);    where += ` AND p.cheque_date>=$${params.length}`; }
    if (to_date)     { params.push(to_date);      where += ` AND p.cheque_date<=$${params.length}`; }
    const { rows } = await pool.query(
      `SELECT p.*, pt.name AS party_name, ba.account_name
       FROM pdc_register p
       LEFT JOIN parties pt ON p.party_id = pt.id
       LEFT JOIN bank_accounts ba ON p.bank_account_id = ba.id
       WHERE ${where} ORDER BY p.cheque_date DESC`,
      params
    ).catch(() => ({ rows: [] }));
    res.json(rows);
  } catch { res.json([]); }
});

// ── Report Purchase ──────────────────────────────────────────────────────────
router.get('/report-purchase', requirePermission('finance', 'view'), async (req, res) => {
  try {
    const cid = getCompanyId(req);
    const { date_from, date_to, supplier_id, status, q } = req.query;
    const params = [];
    // 2 Dec 26: soft-deleted bills were included (no deleted_at filter), and
    // with no status chosen the "purchase value" counted drafts and REJECTED
    // bills — purchases that never happened. Default = booked purchases
    // (approved / paid); a status filter shows exactly that status.
    let where = 'b.deleted_at IS NULL';

    if (cid != null) {
      params.push(parseInt(cid, 10));
      where += ` AND b.company_id=$${params.length}`;
    }
    if (date_from) { params.push(date_from); where += ` AND b.bill_date>=$${params.length}`; }
    if (date_to)   { params.push(date_to);   where += ` AND b.bill_date<=$${params.length}`; }
    if (supplier_id && /^[0-9a-f-]{36}$/i.test(String(supplier_id))) { params.push(supplier_id); where += ` AND b.supplier_id=$${params.length}`; }
    if (q) { params.push(`%${String(q).trim()}%`); where += ` AND (b.bill_number ILIKE $${params.length} OR COALESCE(p.name, b.party_name) ILIKE $${params.length})`; }
    if (status === 'overdue') {
      where += ` AND b.due_date < CURRENT_DATE AND b.balance > 0 AND LOWER(b.status) NOT IN ('draft','pending','rejected','paid','cancelled','void')`;
    } else if (status === 'part_paid') {
      where += ` AND COALESCE(b.paid_amount,0) > 0 AND b.balance > 0 AND LOWER(b.status) NOT IN ('draft','pending','rejected','paid','cancelled','void')`;
    } else if (status === 'all') {
      where += ` AND LOWER(b.status) NOT IN ('cancelled','void')`;
    } else if (status) {
      params.push(String(status).toLowerCase());
      where += ` AND LOWER(b.status)=$${params.length}`;
    } else {
      where += ` AND LOWER(b.status) NOT IN ('draft','pending','rejected','cancelled','void')`;
    }

    const OPEN = `LOWER(b.status) NOT IN ('draft','pending','rejected','paid','cancelled','void') AND b.balance > 0`;
    const [rowsRes, summaryRes] = await Promise.all([
      pool.query(
        `SELECT
           b.id, b.bill_number, b.bill_date, b.due_date, b.supplier_id, b.po_id, po.po_number,
           COALESCE(p.name, b.party_name)                                 AS supplier_name,
           p.gstin                                                        AS supplier_gstin,
           COALESCE(b.subtotal, 0)                                        AS taxable_amount,
           COALESCE(b.tax_amount, 0)                                      AS gst_amount,
           COALESCE(b.cgst, 0) AS cgst, COALESCE(b.sgst, 0) AS sgst, COALESCE(b.igst, 0) AS igst,
           COALESCE(b.tds_amount, 0)                                      AS tds_amount,
           COALESCE(b.total_amount, b.amount, 0)                          AS total_amount,
           COALESCE(b.paid_amount, 0)                                     AS paid_amount,
           COALESCE(b.balance, 0)                                         AS balance,
           b.status,
           CASE
             WHEN LOWER(b.status) = 'paid' THEN 'paid'
             WHEN ${OPEN} AND b.due_date < CURRENT_DATE THEN 'overdue'
             WHEN ${OPEN} AND COALESCE(b.paid_amount, 0) > 0 THEN 'part_paid'
             ELSE LOWER(b.status)
           END                                                            AS display_status
         FROM bills b
         LEFT JOIN parties p ON b.supplier_id = p.id
         LEFT JOIN purchase_orders po ON po.id = b.po_id
         WHERE ${where}
         ORDER BY b.bill_date DESC NULLS LAST, b.id DESC
         LIMIT 2000`,
        params
      ),

      pool.query(
        `SELECT
           COUNT(*)                                                       AS total_bills,
           COUNT(DISTINCT b.supplier_id)                                  AS unique_suppliers,
           COALESCE(SUM(COALESCE(b.total_amount, b.amount, 0)), 0)        AS total_purchase_value,
           COALESCE(SUM(COALESCE(b.subtotal, 0)), 0)                      AS total_taxable,
           COALESCE(SUM(COALESCE(b.tax_amount, 0)), 0)                    AS total_gst_paid,
           COALESCE(AVG(COALESCE(b.total_amount, b.amount, 0)), 0)        AS avg_bill_value,
           COALESCE(SUM(CASE WHEN b.po_id IS NULL THEN b.total_amount ELSE 0 END), 0) AS non_po_value,
           COALESCE(SUM(CASE WHEN ${OPEN} THEN b.balance ELSE 0 END), 0) AS outstanding_amount,
           COALESCE(SUM(CASE WHEN ${OPEN} AND b.due_date < CURRENT_DATE THEN b.balance ELSE 0 END), 0) AS overdue_amount
         FROM bills b
         LEFT JOIN parties p ON b.supplier_id = p.id
         WHERE ${where}`,
        params
      ),
    ]);

    res.json({
      rows:    rowsRes.rows,
      summary: summaryRes.rows[0] || null,
    });
  } catch (e) {
    // An error used to come back as an empty report ("no purchases").
    res.status(500).json({ error: e.message });
  }
});

export default router;

