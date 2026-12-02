import pool from '../db.js';
import { monthlyPnl, sumRows, dimsSql } from './ledgerFigures.service.js';
import journalRepo from '../repositories/journal.repository.js';
import invoiceRepo from '../repositories/invoice.repository.js';
import billRepo from '../repositories/bill.repository.js';
import partiesRepo from '../repositories/parties.repository.js';
import { hasChartAccountLink } from '../repositories/bankAccount.repository.js';

class ReportsService {
  /**
   * @param {number|null} companyId  from companyOf(req). These reports had no
   *   company parameter at all, so every tenant's postings were summed into one
   *   P&L. Null still means a genuine global scope (super admin, no company).
   */
  async getProfitAndLoss(startDate, endDate, companyId = null) {
    const trialBalance = await journalRepo.getTrialBalance(startDate, endDate, companyId);
    
    const revenue = trialBalance
      .filter(acc => acc.account_type === 'Revenue')
      .reduce((sum, acc) => sum + parseFloat(acc.total_credit) - parseFloat(acc.total_debit), 0);
    
    const expenses = trialBalance
      .filter(acc => acc.account_type === 'Expense')
      .reduce((sum, acc) => sum + parseFloat(acc.total_debit) - parseFloat(acc.total_credit), 0);
    
    return {
      revenue_accounts: trialBalance.filter(acc => acc.account_type === 'Revenue'),
      expense_accounts: trialBalance.filter(acc => acc.account_type === 'Expense'),
      total_revenue: revenue,
      total_expenses: expenses,
      net_profit: revenue - expenses,
      period: { start_date: startDate, end_date: endDate }
    };
  }

  async getBalanceSheet(asOfDate, companyId = null) {
    const trialBalance = await journalRepo.getTrialBalance('1900-01-01', asOfDate, companyId);
    
    const assets = trialBalance
      .filter(acc => acc.account_type === 'Asset')
      .reduce((sum, acc) => sum + parseFloat(acc.total_debit) - parseFloat(acc.total_credit), 0);
    
    const liabilities = trialBalance
      .filter(acc => acc.account_type === 'Liability')
      .reduce((sum, acc) => sum + parseFloat(acc.total_credit) - parseFloat(acc.total_debit), 0);
    
    const equity = trialBalance
      .filter(acc => acc.account_type === 'Equity')
      .reduce((sum, acc) => sum + parseFloat(acc.total_credit) - parseFloat(acc.total_debit), 0);
    
    return {
      asset_accounts: trialBalance.filter(acc => acc.account_type === 'Asset'),
      liability_accounts: trialBalance.filter(acc => acc.account_type === 'Liability'),
      equity_accounts: trialBalance.filter(acc => acc.account_type === 'Equity'),
      total_assets: assets,
      total_liabilities: liabilities,
      total_equity: equity,
      as_of_date: asOfDate
    };
  }

  async getCashFlow(startDate, endDate, companyId = null, dims = null) {
    // Cash & bank accounts are classified under Asset type with sub_type 'bank' or 'cash',
    // or explicitly account_code starting with '1001' (Cash & Bank in seeded CoA),
    // or any ledger a bank account is linked to (1 Dec 26 — a bank ledger with
    // another code/sub_type was invisible here).
    // `dims` (cost centre / project) narrows the lines, as on the dashboard.
    const d = dimsSql(dims, 4);
    const result = await pool.query(
      `SELECT
        coa.id      AS account_id,
        coa.code    AS account_code,
        coa.name    AS account_name,
        COALESCE(SUM(jel.debit),  0) AS cash_in,
        COALESCE(SUM(jel.credit), 0) AS cash_out,
        COALESCE(SUM(jel.debit), 0) - COALESCE(SUM(jel.credit), 0) AS net_movement
       FROM journal_lines jel
       JOIN journal_entries je  ON jel.entry_id = je.id
       JOIN chart_of_accounts coa ON jel.account_id = coa.id
       WHERE coa.account_type = 'Asset'
         AND (coa.sub_type IN ('bank', 'cash') OR coa.code LIKE '1001%'
              OR coa.id IN (SELECT chart_account_id FROM bank_accounts
                             WHERE chart_account_id IS NOT NULL AND deleted_at IS NULL))
         AND je.entry_date BETWEEN $1 AND $2
         AND (je.is_posted = true OR je.status = 'posted')
         AND je.deleted_at IS NULL
         AND ($3::int IS NULL OR je.company_id = $3::int)${d.sql.replace(/jl\./g, 'jel.')}
       GROUP BY coa.id, coa.code, coa.name
       ORDER BY coa.code`,
      [startDate, endDate, companyId, ...d.params]
    );

    const cash_in  = result.rows.reduce((s, r) => s + parseFloat(r.cash_in  || 0), 0);
    const cash_out = result.rows.reduce((s, r) => s + parseFloat(r.cash_out || 0), 0);
    return { accounts: result.rows, total_cash_in: cash_in, total_cash_out: cash_out, net_change: cash_in - cash_out };
  }

  async getCustomerOutstanding(companyId, asOfDate) {
    const d         = asOfDate || new Date().toISOString().split('T')[0];
    const cidClause = companyId != null ? 'AND inv.company_id = $2' : '';
    const params    = companyId != null ? [d, companyId] : [d];

    // Invoice-level rows with ageing bucket tags (matches CustomerOutstanding.jsx invoice view)
    const result = await pool.query(
      `SELECT
         inv.id,
         inv.invoice_number,
         inv.invoice_date::text,
         inv.due_date::text,
         inv.total_amount::numeric  AS total_amount,
         COALESCE(inv.paid_amount, 0)::numeric AS paid_amount,
         inv.balance::numeric,
         p.id   AS customer_id,
         COALESCE(p.name, NULLIF(TRIM(inv.party_name), ''), 'Customer not set') AS customer_name,
         ($1::date - inv.due_date)  AS ageing_days,
         CASE
           WHEN inv.due_date >= $1::date                         THEN 'current'
           WHEN ($1::date - inv.due_date) BETWEEN 1  AND 30     THEN '1-30'
           WHEN ($1::date - inv.due_date) BETWEEN 31 AND 60     THEN '31-60'
           WHEN ($1::date - inv.due_date) BETWEEN 61 AND 90     THEN '61-90'
           ELSE '90+'
         END AS ageing_bucket
       FROM invoices inv
       -- LEFT JOIN (30 Nov 26): an invoice without a linked party still owes money.
       LEFT JOIN parties p ON p.id = inv.customer_id
       WHERE inv.status NOT IN ('Paid','Cancelled','paid','cancelled')
         AND inv.deleted_at IS NULL
         AND inv.invoice_date <= $1::date
         AND inv.balance > 0
         ${cidClause}
       ORDER BY ($1::date - inv.due_date) DESC`,
      params
    );

    const rows = result.rows;
    const summary = rows.reduce(
      (acc, r) => {
        const b   = parseFloat(r.balance || 0);
        const bkt = r.ageing_bucket;
        return {
          total:       acc.total       + b,
          current:     acc.current     + (bkt === 'current' ? b : 0),
          days_1_30:   acc.days_1_30   + (bkt === '1-30'    ? b : 0),
          days_31_60:  acc.days_31_60  + (bkt === '31-60'   ? b : 0),
          days_61_90:  acc.days_61_90  + (bkt === '61-90'   ? b : 0),
          days_90plus: acc.days_90plus + (bkt === '90+'     ? b : 0),
        };
      },
      { total: 0, current: 0, days_1_30: 0, days_31_60: 0, days_61_90: 0, days_90plus: 0 }
    );
    return { rows, summary, as_of_date: d };
  }

  async getSupplierOutstanding(companyId, asOfDate) {
    const d = asOfDate || new Date().toLocaleDateString('en-CA');
    // 2 Dec 26 (Payables): a payable is an APPROVED bill — the one the ledger
    // holds. Draft, pending and REJECTED bills were all counted here, so AP
    // ageing (and the dashboard's AP, which reads this) was more than the
    // ledger's 2001. An issued debit note not taken off a bill (no bill, or
    // more than the bill's balance) is a credit against the supplier and
    // reduces what they are owed — the ledger already debited AP for it.
    const params = [d, companyId ?? null];

    const result = await pool.query(
      `WITH bl AS (
         SELECT b.supplier_id,
                COALESCE(p.name, NULLIF(TRIM(b.party_name), ''), 'Supplier not set') AS supplier_name,
                p.gstin,
                COALESCE(b.net_payable, b.total_amount) AS total, COALESCE(b.paid_amount, 0) AS paid, b.balance, b.due_date
           FROM bills b
           -- LEFT JOIN (30 Nov 26): a bill with no supplier party used to vanish.
           LEFT JOIN parties p ON p.id = b.supplier_id
          WHERE LOWER(b.status) NOT IN ('draft','pending','rejected','paid','cancelled','void')
            AND b.deleted_at IS NULL AND b.bill_date <= $1::date AND b.balance > 0
            AND ($2::int IS NULL OR b.company_id = $2)
       ), cr AS (
         SELECT dn.party_id AS supplier_id, SUM(dn.total_amount - COALESCE(dn.bill_adjusted, 0)) AS credit
           FROM debit_notes dn
          WHERE dn.status = 'issued' AND dn.deleted_at IS NULL AND dn.debit_note_date <= $1::date
            AND ($2::int IS NULL OR dn.company_id = $2) AND dn.party_id IS NOT NULL
          GROUP BY dn.party_id HAVING SUM(dn.total_amount - COALESCE(dn.bill_adjusted, 0)) > 0
       ), g AS (
         SELECT supplier_id, supplier_name, gstin,
                SUM(total) AS total, SUM(paid) AS paid, SUM(balance) AS bill_balance,
                SUM(CASE WHEN due_date IS NULL OR due_date >= $1::date THEN balance ELSE 0 END) AS not_yet_due,
                SUM(CASE WHEN ($1::date - due_date) BETWEEN 1  AND 30 THEN balance ELSE 0 END) AS due_1_30,
                SUM(CASE WHEN ($1::date - due_date) BETWEEN 31 AND 60 THEN balance ELSE 0 END) AS due_31_60,
                SUM(CASE WHEN ($1::date - due_date) BETWEEN 61 AND 90 THEN balance ELSE 0 END) AS due_61_90,
                SUM(CASE WHEN ($1::date - due_date) > 90 THEN balance ELSE 0 END) AS due_90plus,
                COUNT(*)::int AS bill_count,
                MAX($1::date - due_date) AS max_days_overdue
           FROM bl GROUP BY supplier_id, supplier_name, gstin
       )
       SELECT g.supplier_id, g.supplier_name, g.gstin, g.bill_count, GREATEST(g.max_days_overdue, 0) AS max_days_overdue,
              g.total::numeric, g.paid::numeric,
              g.not_yet_due::numeric, g.due_1_30::numeric, g.due_31_60::numeric, g.due_61_90::numeric, g.due_90plus::numeric,
              COALESCE(cr.credit, 0)::numeric AS unapplied_credit,
              (g.bill_balance - COALESCE(cr.credit, 0))::numeric AS balance
         FROM g LEFT JOIN cr ON cr.supplier_id = g.supplier_id
        ORDER BY (g.bill_balance - COALESCE(cr.credit, 0)) DESC`,
      params
    );

    const rows = result.rows;
    const summary = rows.reduce(
      (acc, r) => ({
        total:       acc.total       + parseFloat(r.total      || 0),
        paid:        acc.paid        + parseFloat(r.paid       || 0),
        balance:     acc.balance     + parseFloat(r.balance    || 0),
        not_yet_due: acc.not_yet_due + parseFloat(r.not_yet_due|| 0),
        due_1_30:    acc.due_1_30    + parseFloat(r.due_1_30   || 0),
        due_31_60:   acc.due_31_60   + parseFloat(r.due_31_60  || 0),
        due_61_90:   acc.due_61_90   + parseFloat(r.due_61_90  || 0),
        due_90plus:  acc.due_90plus  + parseFloat(r.due_90plus || 0),
        unapplied_credit: acc.unapplied_credit + parseFloat(r.unapplied_credit || 0),
      }),
      { total: 0, paid: 0, balance: 0, not_yet_due: 0, due_1_30: 0, due_31_60: 0, due_61_90: 0, due_90plus: 0, unapplied_credit: 0 }
    );

    // Ledger check: Accounts Payable (2001, or the approved mapping's payable)
    // as of the date, and what reached it without a supplier bill — e.g. a
    // fixed-asset purchase posted straight to AP. Such a liability can be
    // neither aged nor paid from Payables, so the screen says so instead of
    // claiming the two agree.
    let ledger = null;
    try {
      const { rows: [acc] } = await pool.query(
        `SELECT id FROM chart_of_accounts WHERE code = '2001' AND is_active = true AND (company_id = $1 OR company_id IS NULL)
          ORDER BY (company_id IS NULL) LIMIT 1`, [companyId ?? null]);
      if (acc) {
        const { rows: parts } = await pool.query(
          // A journal a bill points at (an asset bought on credit: the bill's
          // journal is the asset purchase voucher) and a cost correction on
          // such an asset are on bills too.
          `SELECT CASE WHEN je.reference_type IN ('bill','payment','debit_note','debit_note_cancel','pdc')
                         OR EXISTS (SELECT 1 FROM bills b WHERE b.journal_entry_id = je.id AND b.deleted_at IS NULL)
                         OR (je.reference_type = 'fixed_asset' AND je.entry_type = 'AssetAdjustment'
                             AND EXISTS (SELECT 1 FROM fixed_assets fa WHERE fa.id::text = je.reference_id AND fa.bill_id IS NOT NULL))
                       THEN 'bills' ELSE COALESCE(je.entry_type, je.reference_type, 'Manual') END AS source,
                  COALESCE(SUM(jl.credit - jl.debit), 0)::numeric AS amount
             FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
            WHERE jl.account_id = $1 AND je.status = 'posted' AND je.deleted_at IS NULL
              AND je.entry_date <= $2::date AND ($3::int IS NULL OR je.company_id = $3)
            GROUP BY 1`, [acc.id, d, companyId ?? null]);
        const total = parts.reduce((s, p) => s + parseFloat(p.amount), 0);
        ledger = {
          ap_balance: Math.round(total * 100) / 100,
          difference: Math.round((total - summary.balance) * 100) / 100,
          not_on_bills: parts.filter(p => p.source !== 'bills' && Math.abs(parseFloat(p.amount)) > 0.005)
            .map(p => ({ source: p.source, amount: parseFloat(p.amount) })),
        };
      }
    } catch { ledger = null; }
    return { rows, summary, ledger, as_of_date: d };
  }

  async getFinanceDashboard(opts = {}) {
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    const fyScoped = isDate(opts.fyStart) && isDate(opts.fyEnd);

    const today = new Date().toISOString().split('T')[0];
    const firstDayOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0];

    // When an FY range is supplied, revenue/expenses cover that whole FY;
    // otherwise they fall back to month-to-date. Overdue/due-soon/pending
    // stay live — they are actionable relative to today regardless of FY.
    const periodStart = fyScoped ? opts.fyStart : firstDayOfMonth;
    const periodEnd   = fyScoped ? opts.fyEnd   : today;

    // 27 Nov 26: every figure here is the caller's company (it summed every
    // company), and revenue / expenses are the LEDGER's — the same numbers as
    // the P&L, the Growth tab and the CFO view. Invoice and bill totals include
    // GST, which is neither revenue nor expense.
    const companyId = opts.companyId ?? null;
    const overdueInvoices = await invoiceRepo.getOverdue(companyId);
    const dueSoonInvoices = await invoiceRepo.getDueSoon(7, companyId);
    const dueSoonBills = await billRepo.getDueSoon(7, companyId);

    // opts.dims (cost centre / department / project) narrows the LEDGER figures
    // only - invoices, bills, cash and approvals carry no such tag.
    const pnl = sumRows(await monthlyPnl({ companyId, fromMonth: `${periodStart.slice(0, 7)}-01`, toMonth: `${periodEnd.slice(0, 7)}-01`, dims: opts.dims || null }));
    const monthlyRevenue  = { rows: [{ revenue: pnl.revenue }] };
    const monthlyExpenses = { rows: [{ expenses: Math.round((pnl.cost_of_goods + pnl.operating_expense + pnl.depreciation + pnl.finance_cost) * 100) / 100 }] };

    const pendingBills = await billRepo.findAll({ approval_status: 'Pending', company_id: companyId });
    // Journals waiting for a checker (maker-checker, 27 Nov 26): a draft is
    // posted by someone other than its creator, so it is approval work too.
    const pendingJournals = await pool.query(
      `SELECT COUNT(*)::int AS n FROM journal_entries
        WHERE status = 'draft' AND deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1::int)`,
      [companyId]
    ).then(r => r.rows[0].n).catch(() => 0);

    // ── Enrichment: AR/AP snapshots + ageing (live) and cash movement (FY) ──
    // Wrapped defensively so the core dashboard still returns if any of these fail.
    let accountsReceivable = 0, accountsPayable = 0;
    let arAging = [], apAging = [];
    let cashBalance = 0, cashInflow = 0, cashOutflow = 0;
    // Where the cash figure came from, so the card can say "not linked"
    // instead of showing a confident ₹0: 'ledger' | 'bank_record' | 'none'.
    let cashSource = 'none', activeBankAccounts = 0, unlinkedBankAccounts = 0;
    try {
      const [arData, apData, cashRow, inflowRow, outflowRow] = await Promise.all([
        this.getCustomerOutstanding(companyId, today),
        this.getSupplierOutstanding(companyId, today),
        // B-03 D4: company-scoped (null = a global caller, every company).
        pool.query(`SELECT COALESCE(SUM(current_balance), 0) AS total,
                            COUNT(*)::int AS active,
                            COUNT(*) FILTER (WHERE chart_account_id IS NULL)::int AS unlinked
                       FROM bank_accounts
                     WHERE is_active = true AND deleted_at IS NULL AND ($1::int IS NULL OR company_id = $1::int)`, [opts.companyId ?? null]),
        pool.query(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM receipts WHERE receipt_date >= $1 AND receipt_date <= $2 AND ($3::int IS NULL OR company_id = $3::int)`,
          [periodStart, periodEnd, companyId]
        ),
        pool.query(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE payment_date >= $1 AND payment_date <= $2 AND ($3::int IS NULL OR company_id = $3::int)`,
          [periodStart, periodEnd, companyId]
        ),
      ]);

      const arS = arData.summary;
      const apS = apData.summary;
      accountsReceivable = arS.total;
      accountsPayable    = apS.balance;
      arAging = [
        { bucket: 'Current',    amount: arS.current     },
        { bucket: '1-30 days',  amount: arS.days_1_30   },
        { bucket: '31-60 days', amount: arS.days_31_60  },
        { bucket: '61-90 days', amount: arS.days_61_90  },
        { bucket: '90+ days',   amount: arS.days_90plus },
      ];
      apAging = [
        { bucket: 'Current',    amount: apS.not_yet_due },
        { bucket: '1-30 days',  amount: apS.due_1_30    },
        { bucket: '31-60 days', amount: apS.due_31_60   },
        { bucket: '61-90 days', amount: apS.due_61_90   },
        { bucket: '90+ days',   amount: apS.due_90plus  },
      ];
      // Cash balance: bank_accounts.current_balance is only maintained by
      // payment-batch disbursement and manual bank transactions, so it is
      // usually stale (stuck at opening balance). We instead compute cash the
      // SAME way GET /balance-sheet does — opening_balance + net posted movement
      // from the `journal_lines` ledger (the single canonical ledger as of the
      // 2026-07-21 dual-ledger consolidation) — so this figure agrees with the
      // Balance Sheet. Scoped to the GL accounts linked to bank accounts.
      // current_balance is only a last resort when no GL mapping exists.
      if (await hasChartAccountLink()) {
        // B-03 D4: activated by the uuid link (migration 20261104000004), so it
        // is company-scoped — the linked accounts are the caller's company's bank
        // accounts, and the movement is that company's postings only (a shared
        // account such as 1002 carries every company's lines).
        const cashGL = await pool.query(
          `SELECT COALESCE(SUM(coa.opening_balance), 0)
                + COALESCE(SUM(mv.debit - mv.credit), 0) AS total,
                  COUNT(*) AS mapped
           FROM chart_of_accounts coa
           LEFT JOIN LATERAL (
             SELECT COALESCE(SUM(jl.debit), 0) AS debit,
                    COALESCE(SUM(jl.credit), 0) AS credit
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
             WHERE jl.account_id = coa.id
               AND ($1::int IS NULL OR je.company_id = $1::int)
               AND je.status = 'posted'
               AND je.entry_date <= CURRENT_DATE
           ) mv ON true
           WHERE coa.id IN (
             SELECT DISTINCT chart_account_id FROM bank_accounts
             WHERE chart_account_id IS NOT NULL AND deleted_at IS NULL
               AND ($1::int IS NULL OR company_id = $1::int)
           )`, [opts.companyId ?? null]
        );
        const mapped = parseInt(cashGL.rows[0].mapped, 10) > 0;
        cashBalance = mapped ? parseFloat(cashGL.rows[0].total) : parseFloat(cashRow.rows[0].total);
        cashSource  = mapped ? 'ledger' : 'bank_record';
      } else {
        cashBalance = parseFloat(cashRow.rows[0].total);
        cashSource  = 'bank_record';
      }
      activeBankAccounts   = cashRow.rows[0].active || 0;
      unlinkedBankAccounts = cashRow.rows[0].unlinked || 0;
      if (activeBankAccounts === 0 && cashSource === 'bank_record') cashSource = 'none';
      cashInflow  = parseFloat(inflowRow.rows[0].total);
      cashOutflow = parseFloat(outflowRow.rows[0].total);
    } catch (err) {
      console.error('getFinanceDashboard enrichment failed:', err.message);
    }

    return {
      overdue_invoices: overdueInvoices.length,
      overdue_amount: overdueInvoices.reduce((sum, inv) => sum + parseFloat(inv.balance ?? (inv.total_amount - (inv.paid_amount ?? 0))), 0),
      due_soon_invoices: dueSoonInvoices.length,
      due_soon_bills: dueSoonBills.length,
      monthly_revenue: parseFloat(monthlyRevenue.rows[0].revenue),
      monthly_expenses: parseFloat(monthlyExpenses.rows[0].expenses),
      fy_scoped: fyScoped,
      period_start: periodStart,
      period_end: periodEnd,
      accounts_receivable: accountsReceivable,
      accounts_payable: accountsPayable,
      arAging,
      apAging,
      cash_balance: cashBalance,
      cash_inflow: cashInflow,
      cash_outflow: cashOutflow,
      dims_applied: !!(opts.dims && (opts.dims.costCenterIds?.length || opts.dims.projectId)),
      pending_approvals: pendingBills.length + pendingJournals,
      pending_bill_approvals: pendingBills.length,
      pending_journal_posts: pendingJournals,
      cash_source: cashSource,
      active_bank_accounts: activeBankAccounts,
      unlinked_bank_accounts: unlinkedBankAccounts,
      alerts: [
        ...overdueInvoices.map(inv => ({
          type: 'overdue_invoice',
          message: `Invoice ${inv.invoice_number} is overdue by ${Math.floor((new Date() - new Date(inv.due_date)) / (1000 * 60 * 60 * 24))} days`,
          amount: inv.balance ?? (inv.total_amount - (inv.paid_amount ?? 0)),
          customer: inv.customer_name
        })),
        ...dueSoonInvoices.map(inv => ({
          type: 'due_soon_invoice',
          message: `Invoice ${inv.invoice_number} due in ${Math.floor((new Date(inv.due_date) - new Date()) / (1000 * 60 * 60 * 24))} days`,
          amount: inv.balance ?? (inv.total_amount - (inv.paid_amount ?? 0)),
          customer: inv.customer_name
        })),
        ...dueSoonBills.map(bill => ({
          type: 'due_soon_bill',
          message: `Bill ${bill.bill_number} due in ${Math.floor((new Date(bill.due_date) - new Date()) / (1000 * 60 * 60 * 24))} days`,
          amount: bill.balance ?? (bill.total_amount - (bill.paid_amount ?? 0)),
          supplier: bill.supplier_name
        }))
      ]
    };
  }
}

export default new ReportsService();
