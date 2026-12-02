import { useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '@/services/api/client';
import {
  Lock, Unlock, CheckCircle, AlertTriangle, Clock, RefreshCw,
  ChevronRight, ChevronDown, X, Calendar, FileText, Shield,
  TrendingUp, IndianRupee, Users, BarChart2, AlertCircle,
  Play, RotateCcw, Download
} from 'lucide-react';
import './PeriodClosing.css';
import { fmt } from '../financeUtils';
import { PageHero, PageShell } from '@/components/pulse-ui';

const MONTHS = [
  'January','February','March','April','May','June',
  'July','August','September','October','November','December'
];

// Period dates arrive as 'YYYY-MM-DD'. new Date() on them is UTC midnight and
// getMonth() then reads local time — compare the text instead.
const ymd = (v) => String(v || '').slice(0, 10);
const pad2 = (n) => String(n).padStart(2, '0');
const lastDay = (y, m0) => new Date(y, m0 + 1, 0).getDate();
const monthRange = (y, m0) => [`${y}-${pad2(m0 + 1)}-01`, `${y}-${pad2(m0 + 1)}-${pad2(lastDay(y, m0))}`];
const fyRange = (y) => [`${y}-04-01`, `${y + 1}-03-31`];
/** Monthly / Year-end / Custom, from the period's own dates. */
const periodKind = (p) => {
  const [s, e] = [ymd(p.start_date), ymd(p.end_date)];
  const y = +s.slice(0, 4), m0 = +s.slice(5, 7) - 1;
  if (s === monthRange(y, m0)[0] && e === monthRange(y, m0)[1]) return 'month';
  if (s === fyRange(y)[0] && e === fyRange(y)[1]) return 'year';
  return 'custom';
};
const periodName = (p) => {
  const k = periodKind(p), s = ymd(p.start_date), y = +s.slice(0, 4);
  if (k === 'month') return `${MONTHS[+s.slice(5, 7) - 1]} ${y}`;
  if (k === 'year') return `FY ${y}-${String(y + 1).slice(2)}`;
  return p.name || `${s} – ${ymd(p.end_date)}`;
};

// ── Checklist items per closing type ─────────────────────────────────────────
const MONTH_CHECKLIST = [
  {
    id:'rec_bank',    category:'Reconciliation',
    title:'Bank Reconciliation',
    desc:'All bank accounts reconciled with statements',
    icon: IndianRupee, critical:true,
  },
  {
    id:'rec_ar',      category:'Reconciliation',
    title:'Accounts Receivable Review',
    desc:'AR aging reviewed, bad debts provisioned',
    icon: FileText, critical:true,
  },
  {
    id:'rec_ap',      category:'Reconciliation',
    title:'Accounts Payable Review',
    desc:'All vendor invoices entered and reconciled',
    icon: FileText, critical:true,
  },
  {
    id:'acc_payroll', category:'Accruals',
    title:'Payroll Accrual',
    desc:'Salary and wage expenses accrued for the period',
    icon: Users, critical:true,
  },
  {
    id:'acc_prepaid', category:'Accruals',
    title:'Prepaid Expenses',
    desc:'Prepaid expenses amortized correctly',
    icon: Calendar, critical:false,
  },
  {
    id:'acc_depr',    category:'Accruals',
    title:'Depreciation Entry',
    desc:'Monthly depreciation posted for all assets',
    icon: BarChart2, critical:true,
  },
  {
    id:'acc_gst',     category:'Tax',
    title:'GST Reconciliation',
    desc:'Output GST, Input ITC, and net payable verified',
    icon: Shield, critical:true,
  },
  {
    id:'tax_tds',     category:'Tax',
    title:'TDS Entries',
    desc:'TDS deducted and payable entries posted',
    icon: Shield, critical:true,
  },
  {
    id:'rev_invoices',category:'Review',
    title:'Invoice Review',
    desc:'All customer invoices raised and sent',
    icon: FileText, critical:false,
  },
  {
    id:'rev_expenses',category:'Review',
    title:'Expense Claims',
    desc:'All approved expense claims reimbursed',
    icon: IndianRupee, critical:false,
  },
  {
    id:'rev_tb',      category:'Review',
    title:'Trial Balance Check',
    desc:'Trial balance is balanced (Debits = Credits)',
    icon: BarChart2, critical:true,
  },
  {
    id:'rev_pl',      category:'Review',
    title:'P&L Review',
    desc:'Profit & Loss statement reviewed and approved',
    icon: TrendingUp, critical:true,
  },
];

const YEAR_EXTRA = [
  {
    id:'yr_audit',    category:'Year-End',
    title:'Audit Preparation',
    desc:'All documents compiled for statutory audit',
    icon: Shield, critical:true,
  },
  {
    id:'yr_tax',      category:'Year-End',
    title:'Income Tax Computation',
    desc:'Annual tax liability computed and provisioned',
    icon: Shield, critical:true,
  },
  {
    id:'yr_retain',   category:'Year-End',
    title:'Retained Earnings Transfer',
    desc:'Net profit transferred to retained earnings — posted by Year-End Close itself',
    icon: TrendingUp, critical:false, auto:true,
  },
  {
    id:'yr_closing',  category:'Year-End',
    title:'Closing Entries',
    desc:'The closing journal is posted by Year-End Close itself',
    icon: Lock, critical:false, auto:true,
  },
  {
    id:'yr_budget',   category:'Year-End',
    title:'Budget vs Actual Analysis',
    desc:'Annual performance vs budget reviewed',
    icon: BarChart2, critical:false,
  },
];

// The page previously carried a PERIOD_HISTORY array and a CURRENT_SUMMARY
// object of invented figures -- revenue, net profit, AR/AP outstanding, JV count
// and a fixed "3 unreconciled transactions" warning. A Finance Manager decides
// whether to close an accounting period on this screen, so every one of those is
// now read from GET /finance/periods/:id/summary, which derives them from the
// same invoices/bills/journal/bank tables the CFO dashboard uses.

export default function PeriodClosing({ embedded = false }) {
  const navigate = useNavigate();
  const now = new Date();
  const [selectedMonth, setSelectedMonth] = useState(now.getMonth());
  // In Year-End mode the year is the FY's starting year (Apr–Mar).
  const [selectedYear,  setSelectedYear]  = useState(now.getFullYear());
  const [closingType,   setClosingType]   = useState('month'); // month | year
  const [typePicked,    setTypePicked]    = useState(false);
  const [expandedCats,  setExpandedCats]  = useState({ Reconciliation:true, Accruals:true, Tax:true, Review:true, 'Year-End':true });
  const [confirmModal,  setConfirmModal]  = useState(false);
  const [reopenModal,   setReopenModal]   = useState(null); // { id, label }
  const [toast,         setToast]         = useState(null);
  const [closing,       setClosing]       = useState(false);
  const [activeTab,     setActiveTab]     = useState('checklist'); // checklist | history | locked
  const [periods,       setPeriods]       = useState([]);

  const [summary,       setSummary]       = useState(null);
  const [summaryState,  setSummaryState]  = useState('idle'); // idle | loading | ready | none | error

  const refreshPeriods = useCallback(() => {
    api.get('/finance/periods').then(r => setPeriods(Array.isArray(r.data) ? r.data : []))
      .catch(() => showToast('Could not load accounting periods.', 'error'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Periods here are set up per financial year (Apr–Mar). When no monthly
  // period exists, open on Year-End Close for the current FY rather than a
  // monthly screen that can never find its period.
  useEffect(() => {
    if (typePicked || !periods.length) return;
    if (!periods.some(p => periodKind(p) === 'month')) {
      setClosingType('year');
      setSelectedYear(now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
    }
  }, [periods, typePicked]); // eslint-disable-line react-hooks/exhaustive-deps

  // Years offered: every year a period touches, plus this one and the next.
  const YEARS = [...new Set([
    ...periods.flatMap(p => [+ymd(p.start_date).slice(0, 4), +ymd(p.end_date).slice(0, 4)]),
    now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1,
  ].filter(Boolean))].sort((a, b) => a - b);

  useEffect(() => { refreshPeriods(); }, [refreshPeriods]);

  const showToast = (msg, type='success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  };

  const checklist = (closingType === 'year'
    ? [...MONTH_CHECKLIST, ...YEAR_EXTRA]
    : MONTH_CHECKLIST).filter(i => !i.auto);
  const autoItems = closingType === 'year' ? YEAR_EXTRA.filter(i => i.auto) : [];

  const categories = [...new Set(checklist.map(i => i.category))];



  const periodLabel = closingType === 'year'
    ? `FY ${selectedYear}-${String(selectedYear+1).slice(2)}`
    : `${MONTHS[selectedMonth]} ${selectedYear}`;

  // Ticks are saved on the period (who and when), so they survive a refresh
  // and the close is refused on the server until the critical ones are done.
  const [savingTick, setSavingTick] = useState(null);
  const toggleCheck = async (id) => {
    if (!selectedPeriod || selectedPeriod.status !== 'open' || savingTick) return;
    const done = !checkedItems[id];
    setSavingTick(id);
    try {
      const r = await api.put(`/finance/periods/${selectedPeriod.id}/checklist`, { item_id: id, done });
      setPeriods(ps => ps.map(p => (p.id === selectedPeriod.id ? { ...p, close_checklist: r.data.close_checklist } : p)));
    } catch (e) {
      showToast(e.response?.data?.error || 'Could not save the tick', 'error');
    } finally { setSavingTick(null); }
  };

  const toggleCategory = (cat) => {
    setExpandedCats(p => ({ ...p, [cat]: !p[cat] }));
  };


  // The period this screen closes must be EXACTLY the selected month or FY.
  // It used to match any period STARTING in the selected month — so "Close
  // April 2026" found the Apr 2026–Mar 2027 period and locked the whole year,
  // every other month found nothing, and Year-End Close closed a month.
  const findPeriodId = useCallback(() => {
    const [s, e] = closingType === 'year' ? fyRange(selectedYear) : monthRange(selectedYear, selectedMonth);
    return periods.find(p => ymd(p.start_date) === s && ymd(p.end_date) === e);
  }, [periods, selectedYear, selectedMonth, closingType]);
  // The status of a calendar month = the period(s) covering it.
  const monthStatus = (y, m0) => {
    const [s, e] = monthRange(y, m0);
    const covering = periods.filter(p => ymd(p.start_date) <= s && ymd(p.end_date) >= e);
    if (!covering.length) return { state: 'none' };
    const closed = covering.find(p => p.status === 'closed');
    return closed ? { state: 'closed', period: closed } : { state: 'open', period: covering[0] };
  };

  // Summary follows whichever period the month/year selectors resolve to. When
  // no accounting period exists for that month there is nothing to summarise,
  // and the cards say so rather than showing a confident zero.
  const selectedPeriod = findPeriodId();
  const selectedPeriodId = selectedPeriod?.id ?? null;
  const ticks = selectedPeriod?.close_checklist || {};
  const checkedItems = Object.fromEntries(Object.entries(ticks).map(([k, v]) => [k, !!v?.done]));

  // FY (start year) the selection belongs to — for "Create monthly periods".
  const fyOfSelection = closingType === 'year' ? selectedYear : (selectedMonth >= 3 ? selectedYear : selectedYear - 1);
  const fyMonthsMissing = Array.from({ length: 12 }, (_, i) => {
    const m0 = (3 + i) % 12, y = i < 9 ? fyOfSelection : fyOfSelection + 1;
    const [s0, e0] = monthRange(y, m0);
    return !periods.some(p => ymd(p.start_date) === s0 && ymd(p.end_date) === e0);
  }).filter(Boolean).length;
  const totalItems    = checklist.length;
  const checkedCount  = checklist.filter(i => checkedItems[i.id]).length;
  const criticalItems = checklist.filter(i => i.critical);
  const criticalDone  = criticalItems.filter(i => checkedItems[i.id]).length;
  const allCriticalDone = criticalDone === criticalItems.length;
  const completionPct = Math.round((checkedCount / totalItems) * 100);
  const canClose      = allCriticalDone;
  const [creating, setCreating] = useState(false);
  const createMonthly = async () => {
    setCreating(true);
    try {
      const r = await api.post('/finance/periods/create-monthly', { fy_start_year: fyOfSelection });
      showToast(`${r.data.created} monthly period${r.data.created === 1 ? '' : 's'} created for FY ${fyOfSelection}-${String(fyOfSelection + 1).slice(2)}`);
      setTypePicked(true);
      refreshPeriods();
    } catch (e) {
      showToast(e.response?.data?.error || 'Could not create the periods', 'error');
    } finally { setCreating(false); }
  };

  useEffect(() => {
    if (selectedPeriodId == null) {
      setSummary(null);
      setSummaryState(periods.length ? 'none' : 'idle');
      return;
    }
    let alive = true;
    setSummaryState('loading');
    api.get(`/finance/periods/${selectedPeriodId}/summary`)
      .then(r => { if (alive) { setSummary(r.data); setSummaryState('ready'); } })
      .catch(() => { if (alive) { setSummary(null); setSummaryState('error'); } });
    return () => { alive = false; };
  }, [selectedPeriodId, periods.length]);

  const handleClose = useCallback(async () => {
    const period = findPeriodId();
    if (!period) {
      showToast(`There is no ${closingType === 'year' ? 'financial-year' : 'monthly'} accounting period for ${periodLabel}.`, 'error');
      return;
    }
    setClosing(true);
    try {
      if (closingType === 'year') {
        const r = await api.post('/accounting/year-end-close', { financial_year: `${selectedYear}-${String(selectedYear + 1).slice(2)}` });
        showToast(r.data?.message || `${periodLabel} closed`);
      } else {
        await api.post(`/finance/periods/${period.id}/close`);
        showToast(`${periodLabel} closed and locked`);
      }
      setClosing(false);
      setConfirmModal(false);
      setActiveTab('history');
      refreshPeriods();
    } catch (e) {
      setClosing(false);
      showToast(e.response?.data?.error || 'Failed to close period', 'error');
    }
  }, [periodLabel, findPeriodId, refreshPeriods, closingType, selectedYear]); // eslint-disable-line react-hooks/exhaustive-deps

  const [reopenReason, setReopenReason] = useState('');
  const handleReopen = useCallback(async ({ id, label }) => {
    try {
      const r = await api.post(`/finance/periods/${id}/reopen`, { reason: reopenReason.trim() });
      setReopenModal(null);
      setReopenReason('');
      showToast(r.data?.note ? `${label} reopened. ${r.data.note}` : `${label} reopened — entries now editable`, 'warning');
      refreshPeriods();
    } catch (e) {
      showToast(e.response?.data?.error || 'Failed to reopen period', 'error');
    }
  }, [refreshPeriods, reopenReason]); // eslint-disable-line react-hooks/exhaustive-deps

  const exportChecklist = useCallback(() => {
    const rows = [['Task', 'Category', 'Critical', 'Status']];
    checklist.forEach(item => {
      const t = ticks[item.id];
      rows.push([item.title, item.category, item.critical ? 'Yes' : 'No', t?.done ? `Done by ${t.by_name || 'user #' + t.by} on ${String(t.at).slice(0, 10)}` : 'Pending']);
    });
    const csv = rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `period-close-checklist-${periodLabel.replace(' ', '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }, [checklist, ticks, periodLabel]); // eslint-disable-line react-hooks/exhaustive-deps

  const getCategoryStatus = (cat) => {
    const items = checklist.filter(i => i.category === cat);
    const done  = items.filter(i => checkedItems[i.id]).length;
    if (done === items.length) return 'complete';
    if (done > 0) return 'partial';
    return 'pending';
  };

  return (
    <PageShell embedded={embedded} dock={
      <PageHero
        icon={IndianRupee}
        eyebrow="Finance"
        title="Period Closing"
        subtitle="Month-end and year-end financial close process"
        actions={<button className="plh-cta" onClick={exportChecklist}><Download size={14}/> Export Checklist</button>}
      />
    }>

      {/* Toast */}
      {toast && (
        <div className={`pc-toast pc-toast-${toast.type}`}>
          {toast.type==='success'  ? <CheckCircle size={14}/> :
           toast.type==='warning'  ? <AlertTriangle size={14}/> :
           <AlertCircle size={14}/>}
          {toast.msg}
        </div>
      )}

      {/* Header */}


      {/* Period selector */}
      <div className="pc-period-bar">
        <div className="pc-period-selector">
          <div className="pc-type-toggle">
            <button
              className={`pc-type-btn${closingType==='month'?' active':''}`}
              onClick={() => { setTypePicked(true); setClosingType('month'); }}>
              Monthly Close
            </button>
            <button
              className={`pc-type-btn${closingType==='year'?' active':''}`}
              onClick={() => { setTypePicked(true); setClosingType('year'); }}>
              Year-End Close
            </button>
          </div>

          {closingType === 'month' && (
            <select className="pc-select"
              value={selectedMonth}
              onChange={e=>setSelectedMonth(parseInt(e.target.value))}>
              {MONTHS.map((m,i)=>(
                <option key={i} value={i}>{m}</option>
              ))}
            </select>
          )}

          <select className="pc-select"
            value={selectedYear}
            onChange={e=>setSelectedYear(parseInt(e.target.value))}>
            {YEARS.map(y=>(
              <option key={y} value={y}>{closingType === 'year' ? `FY ${y}-${String(y + 1).slice(2)}` : y}</option>
            ))}
          </select>

          <div className="pc-period-label">
            <Calendar size={14}/>
            <span>{periodLabel}</span>
            {selectedPeriod && (
              <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 600, color: selectedPeriod.status === 'closed' ? '#16a34a' : '#6B3FDB' }}>
                {selectedPeriod.status === 'closed' ? 'Closed' : 'Open'}
              </span>
            )}
          </div>
          {fyMonthsMissing > 0 && (
            <button className="pc-btn-sm" onClick={createMonthly} disabled={creating}
              title={`Adds the ${fyMonthsMissing} missing monthly period${fyMonthsMissing === 1 ? '' : 's'} of FY ${fyOfSelection}-${String(fyOfSelection + 1).slice(2)}`}>
              {creating ? 'Creating…' : `+ Create monthly periods for FY ${fyOfSelection}-${String(fyOfSelection + 1).slice(2)}`}
            </button>
          )}
        </div>

        {/* Progress */}
        <div className="pc-progress-wrap">
          <div className="pc-progress-info">
            <span>{checkedCount}/{totalItems} tasks</span>
            <span className="pc-progress-pct">{completionPct}%</span>
          </div>
          <div className="pc-progress-bar">
            <div className="pc-progress-fill"
              style={{ width:`${completionPct}%`,
                background: completionPct===100 ? '#10b981' : completionPct>50 ? '#7c5cf0' : '#6366f1' }}/>
          </div>
          <div className="pc-critical-info">
            <span className={criticalDone===criticalItems.length?'pc-crit-done':'pc-crit-pend'}>
              {criticalDone}/{criticalItems.length} critical tasks done
            </span>
          </div>
        </div>
      </div>

      {/* Summary cards — live figures for the selected period */}
      {summaryState === 'loading' && (
        <div className="pc-summary-note">Loading figures for {periodLabel}…</div>
      )}
      {summaryState === 'none' && (
        <div className="pc-summary-note">
          There is no {closingType === 'year' ? 'financial-year' : 'monthly'} accounting period for {periodLabel}, so there is nothing to close.
          {closingType === 'month' ? ' Use “Create monthly periods” above to add the months of this financial year.' : ''}
        </div>
      )}
      {summaryState === 'error' && (
        <div className="pc-summary-note pc-summary-note-error">
          Could not load the figures for {periodLabel}. They are intentionally left blank rather
          than shown as zero — do not close this period until they load.
        </div>
      )}
      {summaryState === 'ready' && summary && (
      <div className="pc-summary-grid">
        <div className="pc-sum-card">
          <span className="pc-sum-label">Net Profit</span>
          <span className={`pc-sum-val ${summary.netProfit >= 0 ? 'green' : 'red'}`}>{fmt(summary.netProfit)}</span>
          <span className="pc-sum-sub">For {periodLabel}</span>
        </div>
        <div className="pc-sum-card">
          <span className="pc-sum-label">AR Outstanding</span>
          <span className="pc-sum-val amber">{fmt(summary.arOutstanding)}</span>
          <span className="pc-sum-sub">Receivables pending</span>
        </div>
        <div className="pc-sum-card">
          <span className="pc-sum-label">AP Outstanding</span>
          <span className="pc-sum-val red">{fmt(summary.apOutstanding)}</span>
          <span className="pc-sum-sub">Payables due</span>
        </div>
        <div className="pc-sum-card">
          <span className="pc-sum-label">GST {summary.taxPayable < 0 ? 'Credit' : 'Payable'}</span>
          <span className="pc-sum-val purple">{fmt(Math.abs(summary.taxPayable))}</span>
          <span className="pc-sum-sub">{summary.taxPayable < 0 ? 'Net input credit' : 'Net payable'}</span>
        </div>
        <div className="pc-sum-card">
          <span className="pc-sum-label">Journal Entries</span>
          <span className="pc-sum-val">{summary.jvCount}</span>
          <span className="pc-sum-sub">
            {summary.draftJvCount > 0 ? `${summary.draftJvCount} still in draft` : 'All posted'}
          </span>
        </div>
        <div className={`pc-sum-card ${summary.unreconciledTxns>0?'pc-sum-warn':''}`}>
          <span className="pc-sum-label">Unreconciled Txns</span>
          <span className={`pc-sum-val ${summary.unreconciledTxns>0?'red':''}`}>
            {summary.unreconciledTxns}
          </span>
          <span className="pc-sum-sub">
            {summary.unreconciledTxns > 0 ? '⚠ Needs attention' : '✓ All clear'}
          </span>
        </div>
      </div>
      )}

      {/* Tabs */}
      <div className="pc-tabs">
        <button className={`pc-tab${activeTab==='checklist'?' active':''}`}
          onClick={()=>setActiveTab('checklist')}>
          <CheckCircle size={14}/> Closing Checklist
        </button>
        <button className={`pc-tab${activeTab==='history'?' active':''}`}
          onClick={()=>setActiveTab('history')}>
          <Clock size={14}/> Period History
        </button>
        <button className={`pc-tab${activeTab==='locked'?' active':''}`}
          onClick={()=>setActiveTab('locked')}>
          <Lock size={14}/> Locked Periods
        </button>
      </div>

      {/* ── CHECKLIST TAB ──────────────────────────────────────── */}
      {activeTab === 'checklist' && (
        <div className="pc-checklist-wrap">

          {/* Warnings */}
          {summaryState === 'ready' && summary && summary.unreconciledTxns > 0 && (
            <div className="pc-warning-banner">
              <AlertTriangle size={15}/>
              <span>
                <strong>{summary.unreconciledTxns} unreconciled transaction{summary.unreconciledTxns === 1 ? '' : 's'}</strong> found.
                Please reconcile before closing the period.
              </span>
              <button className="pc-warning-action" onClick={() => navigate('/BankAccounts')}>
                View Transactions
              </button>
            </div>
          )}
          {summaryState === 'ready' && summary && summary.draftJvCount > 0 && (
            <div className="pc-warning-banner">
              <AlertTriangle size={15}/>
              <span>
                <strong>{summary.draftJvCount} draft journal entr{summary.draftJvCount === 1 ? 'y' : 'ies'}</strong> in this period.
                The close will be rejected until they are posted or discarded.
              </span>
            </div>
          )}

          {/* Actions */}
          <div className="pc-checklist-actions">
            <div className="pc-check-actions-l" style={{ fontSize: 12.5, color: '#6b7280' }}>
              {selectedPeriod?.status === 'open'
                ? 'Tick each task as it is done — ticks are saved with your name.'
                : selectedPeriod ? 'This period is closed; its checklist is read-only.' : ''}
            </div>
            <button
              className={`pc-close-btn${canClose?' pc-close-ready':' pc-close-disabled'}`}
              onClick={() => canClose && selectedPeriod?.status === 'open' && setConfirmModal(true)}
              title={!canClose ? 'Complete all critical tasks first' : `Close ${periodLabel}`}>
              <Lock size={15}/>
              {selectedPeriod?.status === 'closed' ? `${periodLabel} is already closed`
                : !selectedPeriod ? `No period for ${periodLabel}`
                : canClose ? `Close ${periodLabel}` : `${criticalItems.length - criticalDone} critical tasks remaining`}
            </button>
          </div>

          {/* Checklist by category */}
          {categories.map(cat => {
            const items = checklist.filter(i => i.category === cat);
            const catStatus = getCategoryStatus(cat);
            return (
              <div key={cat} className="pc-category">
                <div className="pc-cat-header" onClick={() => toggleCategory(cat)}>
                  <div className="pc-cat-left">
                    {expandedCats[cat]
                      ? <ChevronDown size={15}/>
                      : <ChevronRight size={15}/>}
                    <span className="pc-cat-name">{cat}</span>
                    <span className={`pc-cat-badge pc-cat-${catStatus}`}>
                      {catStatus === 'complete' ? '✓ Complete'
                       : catStatus === 'partial' ? `${items.filter(i=>checkedItems[i.id]).length}/${items.length}`
                       : 'Pending'}
                    </span>
                  </div>
                  <span className="pc-cat-count">{items.length} tasks</span>
                </div>

                {expandedCats[cat] && (
                  <div className="pc-cat-items">
                    {items.map(item => {
                      const done = !!checkedItems[item.id];
                      const Icon = item.icon;
                      return (
                        <div key={item.id}
                          className={`pc-check-item ${done?'pc-item-done':''}`}
                          role="checkbox" aria-checked={done} tabIndex={0}
                          style={{ cursor: selectedPeriod?.status === 'open' ? 'pointer' : 'default', opacity: savingTick === item.id ? 0.6 : 1 }}
                          onKeyDown={e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggleCheck(item.id); } }}
                          onClick={() => toggleCheck(item.id)}>
                          <div className={`pc-checkbox ${done?'checked':''}`}>
                            {done && <CheckCircle size={14} color="#fff"/>}
                          </div>
                          <div className="pc-item-icon">
                            <Icon size={15} color={done?'#10b981':'#9ca3af'}/>
                          </div>
                          <div className="pc-item-body">
                            <div className="pc-item-title-row">
                              <span className={`pc-item-title ${done?'pc-item-title-done':''}`}>
                                {item.title}
                              </span>
                              {item.critical && !done && (
                                <span className="pc-critical-badge">Critical</span>
                              )}
                              {done && (
                                <span className="pc-done-badge">Done</span>
                              )}
                            </div>
                            <span className="pc-item-desc">{item.desc}</span>
                            {done && ticks[item.id]?.at && (
                              <span className="pc-item-desc" style={{ color: '#16a34a' }}>
                                Ticked by {ticks[item.id].by_name || `user #${ticks[item.id].by}`} · {String(ticks[item.id].at).slice(0, 10)}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {autoItems.length > 0 && (
            <div className="pc-category">
              <div className="pc-cat-header">
                <div className="pc-cat-left"><span className="pc-cat-name">Done by Year-End Close</span></div>
              </div>
              <div className="pc-cat-items">
                {autoItems.map(item => (
                  <div key={item.id} className="pc-check-item" style={{ cursor: 'default' }}>
                    <div className="pc-item-icon"><item.icon size={15} color="#6B3FDB"/></div>
                    <div className="pc-item-body">
                      <span className="pc-item-title">{item.title}</span>
                      <span className="pc-item-desc">{item.desc}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Bottom close button */}
          {checkedCount === totalItems && selectedPeriod?.status === 'open' && (
            <div className="pc-ready-banner">
              <CheckCircle size={18} color="#10b981"/>
              <div>
                <strong>All tasks complete!</strong>
                <p>{periodLabel} is ready to be closed and locked.</p>
              </div>
              <button className="pc-close-btn pc-close-ready"
                onClick={() => setConfirmModal(true)}>
                <Lock size={15}/> Close {periodLabel}
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── HISTORY TAB ────────────────────────────────────────── */}
      {activeTab === 'history' && (
        <div className="pc-history-wrap">
          <table className="pc-table">
            <thead>
              <tr>
                <th>Period</th>
                <th>Type</th>
                <th>Net Profit</th>
                <th>Closed By</th>
                <th>Closed On</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {periods.filter(p => p.status === 'closed').length === 0 ? (
                <tr>
                  <td colSpan={7} className="pc-empty-row">
                    No periods have been closed yet. Closed periods will be listed here.
                  </td>
                </tr>
              ) : (
                periods.filter(p => p.status === 'closed').map(p => {
                  const label = periodName(p);
                  const kind = periodKind(p);
                  // net_income is written into period_summary by the close
                  // endpoint, so a closed period carries its own real figure.
                  const ni = p.period_summary?.net_income;
                  return (
                    <tr key={p.id} className="pc-tr">
                      <td className="pc-td-period">{label}</td>
                      <td><span className={`pc-type-badge pc-type-${kind === 'month' ? 'month' : 'year'}`}>{kind === 'month' ? 'Monthly' : kind === 'year' ? 'Year-End' : 'Custom'}</span></td>
                      <td className={`pc-td-profit ${ni == null ? '' : ni >= 0 ? 'green' : 'red'}`}>
                        {ni == null ? '—' : fmt(ni)}
                      </td>
                      <td>{p.closed_by_name || (p.closed_by ? `User #${p.closed_by}` : '—')}</td>
                      <td className="pc-td-date">
                        {p.closed_at ? new Date(p.closed_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '—'}
                      </td>
                      <td><span className="pc-status-closed"><Lock size={11}/> Closed</span></td>
                      <td>
                        <div className="pc-hist-actions">
                          <button className="pc-action-btn pc-reopen-btn" title="Reopen Period"
                            onClick={() => setReopenModal({ id: p.id, label })}>
                            <Unlock size={13}/>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ── LOCKED PERIODS TAB ─────────────────────────────────── */}
      {activeTab === 'locked' && (
        <div className="pc-locked-wrap">
          <div className="pc-locked-info">
            <Shield size={20} color="#6366f1"/>
            <div>
              <h4>Period Lock Protection</h4>
              <p>Locked periods prevent backdated entries and unauthorized modifications. Only a Finance Manager or the Super Admin can reopen a closed period, with a reason. The Finance Settings lock date follows these periods automatically.</p>
            </div>
          </div>
          <div className="pc-locked-grid">
            {MONTHS.map((month, idx) => {
              // Real status from the accounting periods. This grid used to mark
              // every month before today "Locked" whatever the books said.
              const st = monthStatus(selectedYear, idx);
              const isClosed = st.state === 'closed';
              const isOpen = st.state === 'open';
              return (
                <div key={idx}
                  className={`pc-locked-card ${isClosed?'pc-locked-closed':isOpen?'pc-locked-current':'pc-locked-future'}`}>
                  <div className="pc-locked-card-header">
                    <span className="pc-locked-month">{month}</span>
                    <span className="pc-locked-year">{selectedYear}</span>
                  </div>
                  <div className="pc-locked-status">
                    {isClosed ? (
                      <><Lock size={14} color="#10b981"/> <span className="green">Locked</span></>
                    ) : isOpen ? (
                      <><Play size={14} color="#7c5cf0"/> <span className="amber">Open</span></>
                    ) : (
                      <><Clock size={14} color="#9ca3af"/> <span className="gray">No period</span></>
                    )}
                  </div>
                  {st.period && (
                    <div style={{ fontSize: 11, color: '#6b7280', marginTop: 4 }}>{periodName(st.period)}</div>
                  )}
                  {isClosed && (
                    <button className="pc-unlock-btn" onClick={() => setReopenModal({ id: st.period.id, label: periodName(st.period) })}>
                      <Unlock size={11}/> Reopen
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Confirm Close Modal ─────────────────────────────────── */}
      {confirmModal && (
        <div className="pc-overlay" onClick={() => !closing && setConfirmModal(false)}>
          <div className="pc-confirm-modal" onClick={e => e.stopPropagation()}>
            <div className="pc-confirm-icon">
              <Lock size={28} color="#6366f1"/>
            </div>
            <h3>Close {periodLabel}?</h3>
            <p className="pc-confirm-desc">
              This will lock <strong>{periodLabel}</strong>
              {selectedPeriod ? <> ({ymd(selectedPeriod.start_date)} to {ymd(selectedPeriod.end_date)})</> : null} and prevent any new journal entries or modifications for this period.
              {closingType === 'year' ? ' It also posts the closing entry that moves the year’s profit to Retained Earnings.' : ''}
            </p>

            <div className="pc-confirm-summary">
              <div className="pc-confirm-row">
                <span>Period</span><strong>{periodLabel}</strong>
              </div>
              <div className="pc-confirm-row">
                <span>Net Profit</span>
                <strong className={summary && summary.netProfit >= 0 ? 'green' : 'red'}>
                  {summary ? fmt(summary.netProfit) : '—'}
                </strong>
              </div>
              <div className="pc-confirm-row">
                <span>Total Revenue</span>
                <strong>{summary ? fmt(summary.revenue) : '—'}</strong>
              </div>
              <div className="pc-confirm-row">
                <span>Total Expenses</span>
                <strong>{summary ? fmt(summary.expenses) : '—'}</strong>
              </div>
              <div className="pc-confirm-row">
                <span>Checklist</span>
                <strong>{checkedCount}/{totalItems} tasks completed</strong>
              </div>
            </div>

            <div className="pc-confirm-warning">
              <AlertTriangle size={13}/>
              <span>Only a Finance Manager or the Super Admin can reopen it.</span>
            </div>

            <div className="pc-confirm-footer">
              <button className="pc-btn-outline"
                onClick={() => setConfirmModal(false)}
                disabled={closing}>
                Cancel
              </button>
              <button className="pc-confirm-btn"
                onClick={handleClose} disabled={closing}>
                {closing ? (
                  <><div className="pc-mini-spinner"/>{' '}Closing period…</>
                ) : (
                  <><Lock size={14}/> Confirm & Lock Period</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Reopen Confirmation Modal ───────────────────────────── */}
      {reopenModal && (
        <div className="pc-overlay" onClick={() => setReopenModal(null)}>
          <div className="pc-confirm-modal" onClick={e => e.stopPropagation()}>
            <div className="pc-confirm-icon pc-confirm-icon-warn">
              <Unlock size={28} color="#7c5cf0"/>
            </div>
            <h3>Reopen {reopenModal?.label}?</h3>
            <p className="pc-confirm-desc">
              Reopening this period will allow backdated journal entries and modifications.
              All changes will be logged in the audit trail.
            </p>
            <textarea value={reopenReason} onChange={e => setReopenReason(e.target.value)} rows={3}
              placeholder="Reason for reopening (required)" aria-label="Reason for reopening"
              style={{ width: '100%', boxSizing: 'border-box', border: '1px solid #e5e7eb', borderRadius: 8, padding: 10, fontFamily: 'inherit', fontSize: 13, margin: '4px 0 12px' }}/>
            <div className="pc-confirm-warning pc-warning-amber">
              <AlertTriangle size={13}/>
              <span>Finance Manager or Super Admin only. The reason is saved in the audit trail.</span>
            </div>
            <div className="pc-confirm-footer">
              <button className="pc-btn-outline" onClick={() => { setReopenModal(null); setReopenReason(''); }}>Cancel</button>
              <button className="pc-reopen-confirm-btn" disabled={reopenReason.trim().length < 5}
                style={{ opacity: reopenReason.trim().length < 5 ? 0.5 : 1 }}
                onClick={() => handleReopen(reopenModal)}>
                <Unlock size={14}/> Reopen Period
              </button>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}