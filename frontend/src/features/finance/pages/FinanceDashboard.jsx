import { useState, useEffect, useCallback, useRef } from 'react';
import {
  AreaChart, Area, BarChart, Bar,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  Legend, Cell, PieChart, Pie
} from 'recharts';
import {
  TrendingUp, TrendingDown, IndianRupee, FileText, AlertTriangle,
  CheckCircle, Clock, RefreshCw, ArrowUpRight, ArrowDownRight,
  Banknote, Receipt, Building2, ChevronRight, Maximize2, X,
  Calendar, LayoutDashboard, Download, Printer,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import {
  getFinanceDashboard, getInvoices,
} from '../services/financeService';
import { fmt, fmtN } from '../financeUtils';
import api from '@/services/api/client';
import { useFY } from '@/context/FYContext';
import FYSelector from '@/components/core/FYSelector';
import './FinanceDashboard.css';
import { PageHero, PageShell } from '@/components/pulse-ui';
import { useAuth } from '@/context/AuthContext';
import GrowthPanel from '../components/GrowthPanel';
import ExecutivePanel from '../components/ExecutivePanel';
import {
  FilterBar, Compare, OpenItemsPanel, BankCashCard, CloseStatusCard,
  ComplianceCalendar, buildCalendar, exportDashboardCsv,
} from '../components/DashboardExtras';

const COLORS = ['#6366f1','#10b981','#7c5cf0','#ef4444','#3b82f6','#8b5cf6','#ec4899'];
const MON_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * The window the Month / Quarter / Year buttons pick, inside the chosen FY
 * (30 Nov 26 — the buttons used to change a value nothing read).
 * Running FY: this month / this FY quarter / the whole FY.
 * Past FY:    its last month (March) / its last quarter (Jan–Mar) / the whole FY.
 */
const fmtD = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });

function periodRange(period, fyParams, fyLabel, custom) {
  const now = new Date();
  if (period === 'custom' && custom?.from && custom?.to) {
    const [from, to] = custom.from <= custom.to ? [custom.from, custom.to] : [custom.to, custom.from];
    return { from, to, label: `${fmtD(from)} – ${fmtD(to)}` };
  }
  const fyStartYear = parseInt(String(fyParams.fyStart).slice(0, 4), 10);
  const liveFY = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const isLive = fyStartYear === liveFY;
  if (period === 'month') {
    const start = isLive ? new Date(now.getFullYear(), now.getMonth(), 1) : new Date(fyStartYear + 1, 2, 1);
    const end   = isLive ? now : new Date(fyStartYear + 1, 2, 31);
    return { from: ymd(start), to: ymd(end), label: `${MON_SHORT[start.getMonth()]} ${start.getFullYear()}` };
  }
  if (period === 'quarter') {
    const m = isLive ? now.getMonth() : 0;                 // Jan..Mar = FY Q4
    const qStartMonth = m >= 3 ? 3 + 3 * Math.floor((m - 3) / 3) : 0;
    const qYear = isLive ? now.getFullYear() : fyStartYear + 1;
    const qNum  = qStartMonth === 0 ? 4 : (qStartMonth - 3) / 3 + 1;
    const start = new Date(qYear, qStartMonth, 1);
    const end   = isLive ? now : new Date(qYear, qStartMonth + 3, 0);
    return { from: ymd(start), to: ymd(end), label: `Q${qNum} ${fyLabel}` };
  }
  return { from: fyParams.fyStart, to: fyParams.fyEnd, label: fyLabel };
}

/**
 * What the chosen window is compared with (1 Dec 26):
 *   month → the same days of the previous month, quarter → of the previous
 *   quarter, year → the same span of the previous FY, custom → the equal-length
 *   period just before. The window is first clamped to today, so a running FY
 *   compares Apr–today with Apr–same-day last year.
 */
function compareRange(period, range) {
  const today = ymd(new Date());
  const to = range.to > today ? today : range.to;
  const from = range.from > to ? to : range.from;
  const shiftM = (iso, n) => {
    const [y, m, d] = iso.split('-').map(Number);
    const last = new Date(y, m - 1 - n + 1, 0).getDate();
    return ymd(new Date(y, m - 1 - n, Math.min(d, last)));
  };
  const days = Math.round((new Date(`${to}T00:00:00`) - new Date(`${from}T00:00:00`)) / 86400000) + 1;
  if (period === 'month') {
    const pf = shiftM(from, 1);
    return { from, to, days, prevFrom: pf, prevTo: shiftM(to, 1), label: `${MON_SHORT[Number(pf.slice(5, 7)) - 1]} ${pf.slice(0, 4)}` };
  }
  if (period === 'quarter') return { from, to, days, prevFrom: shiftM(from, 3), prevTo: shiftM(to, 3), label: 'previous quarter' };
  if (period === 'year')    return { from, to, days, prevFrom: shiftM(from, 12), prevTo: shiftM(to, 12), label: 'same period last FY' };
  const prevToD = new Date(`${from}T00:00:00`); prevToD.setDate(prevToD.getDate() - 1);
  const prevFromD = new Date(prevToD); prevFromD.setDate(prevFromD.getDate() - (days - 1));
  return { from, to, days, prevFrom: ymd(prevFromD), prevTo: ymd(prevToD), label: `previous ${days} days` };
}

const TrendBadge = ({ value, suffix='%' }) => {
  const up = value >= 0;
  return (
    <span className={`fd-trend ${up?'up':'down'}`}>
      {up ? <TrendingUp size={11}/> : <TrendingDown size={11}/>}
      {Math.abs(value)}{suffix}
    </span>
  );
};

const KPI = ({ icon:IconComp, label, value, sub, trend, color, alert, onClick }) => (
  <div className={`fd-kpi${alert?' fd-kpi-alert':''}`}
    style={{'--c':color}} onClick={onClick}
    role={onClick?'button':undefined} tabIndex={onClick?0:undefined}>
    <div className="fd-kpi-icon"><IconComp size={19}/></div>
    <div className="fd-kpi-body">
      <p className="fd-kpi-label">{label}</p>
      <h3 className="fd-kpi-val">{value}</h3>
      {sub && <p className="fd-kpi-sub">{sub}</p>}
    </div>
    {trend !== undefined && <TrendBadge value={trend}/>}
  </div>
);

const Card = ({ title, children, action, expand, badge }) => (
  <div className="fd-card">
    <div className="fd-card-hd">
      <div style={{display:'flex',alignItems:'center',gap:8}}>
        <span className="fd-card-title">{title}</span>
        {badge && <span className="fd-badge">{badge}</span>}
      </div>
      <div style={{display:'flex',gap:6}}>
        {action && <button className="fd-text-btn" onClick={action.fn}>{action.label}</button>}
        {expand && <button className="fd-icon-btn" onClick={expand}><Maximize2 size={13}/></button>}
      </div>
    </div>
    <div className="fd-card-body">{children}</div>
  </div>
);

const ExpandModal = ({ title, onClose, children }) => (
  <div className="fd-overlay" onClick={onClose}>
    <div className="fd-modal" onClick={e=>e.stopPropagation()}>
      <div className="fd-modal-hd">
        <h3>{title}</h3>
        <button className="fd-icon-btn" onClick={onClose}><X size={16}/></button>
      </div>
      <div className="fd-modal-body">{children}</div>
    </div>
  </div>
);

const statusColor = (s) => {
  if (!s) return '#9ca3af';
  const m = s.toLowerCase();
  if (m.includes('paid')||m.includes('approved')) return '#10b981';
  if (m.includes('overdue')) return '#ef4444';
  if (m.includes('pending')) return '#7c5cf0';
  if (m.includes('draft')) return '#9ca3af';
  return '#6366f1';
};

export default function FinanceDashboard({ setPage }) {
  const { fyParams, fyLabel } = useFY();
  // Growth & Performance is company-level profit: owner and finance managers only
  // (the API enforces the same list).
  const { hasAnyRole } = useAuth();
  const canSeeGrowth = hasAnyRole('super_admin', 'superadmin', 'finance_manager', 'cfo');
  const growthFy = (() => { const y = parseInt(String(fyParams.fy).replace(/[^0-9]/g, '').slice(0, 4), 10); return y ? `${y}-${String((y + 1) % 100).padStart(2, '0')}` : undefined; })();
  const [data,          setData]         = useState({});
  // Due days for the compliance calendar — Tax & Compliance → Settings (1 Dec 26).
  const [taxDueDays,    setTaxDueDays]   = useState({});
  useEffect(() => { api.get('/settings/tax_compliance').then(r => setTaxDueDays(r.data || {})).catch(() => setTaxDueDays({})); }, []);
  const [loading,       setLoading]      = useState(false);
  const [expand,        setExpand]       = useState(null);
  // month | quarter | year — drives revenue, expenses, profit, cash in/out,
  // the charts and the expense breakdown. Balances, overdue and alerts stay "as of today".
  const [period,        setPeriod]       = useState('year');
  const [bankAcctCount, setBankAcctCount] = useState(null); // null = loading, 0 = no accounts
  const [travelGl,      setTravelGl]      = useState(null); // travel claim ledger mapping status
  // Custom date range (period === 'custom') and ledger dimension filters.
  const [custom, setCustom] = useState(() => { const t = ymd(new Date()); return { from: `${t.slice(0, 7)}-01`, to: t }; });
  const [dims, setDims] = useState({ cost_center_id: '', department: '', project_id: '' });
  const [filterOptions, setFilterOptions] = useState(null);

  // The tab lives in the URL (?tab=) so /CFODashboard can land on ?tab=executive.
  const [sp, setSp] = useSearchParams();
  const urlTab = sp.get('tab');
  const [activeTab, setActiveTabState] = useState(urlTab || 'overview');
  useEffect(() => {
    if (urlTab && urlTab !== activeTab) setActiveTabState(urlTab);
  }, [urlTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const setActiveTab = (id) => { setActiveTabState(id); setSp({ tab: id }, { replace: true }); };

  const range = periodRange(period, fyParams, fyLabel, custom);
  const cmp = compareRange(period, range);
  const dimParams = Object.fromEntries(Object.entries(dims).filter(([, v]) => v !== '' && v != null));
  const dimKey = JSON.stringify(dimParams);

  useEffect(() => {
    let live = true;
    api.get('/travel-audit/gl-mapping').then(r => { if (live) setTravelGl(r.data); }).catch(() => {});
    api.get('/finance/dashboard/filters').then(r => { if (live) setFilterOptions(r.data); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const now = new Date();
    // GST returns filed this month are for LAST month's supplies.
    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    // MMYYYY — the format /gst expects (it used to get YYYY-MM and read month 20).
    const gstPeriod = `${String(prevMonth.getMonth() + 1).padStart(2,'0')}${prevMonth.getFullYear()}`;
    const liveFY = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const selFYStart = parseInt(String(fyParams.fyStart).slice(0, 4), 10) || liveFY;
    // Budgets and TDS store the year as '2026-2027' (they used to get 2026 / '2026-27').
    const fyLong = `${selFYStart}-${selFYStart + 1}`;
    // The elapsed FY quarter for the running FY, else Q4 of a closed FY.
    const m = now.getMonth();
    const currentQtr = selFYStart === liveFY ? (m >= 3 ? Math.floor((m - 3) / 3) + 1 : 4) : 4;
    try {
      const dp = JSON.parse(dimKey);
      const [dash, charts, budgets, inv, gstr3b, tdsSummary, dueSoonBills, bankSummary, f1, f3b, insights, openAR, openAP] = await Promise.allSettled([
        getFinanceDashboard({ fyStart: range.from, fyEnd: range.to, ...dp }),
        api.get('/finance/dashboard/charts', { params: { from: range.from, to: range.to, ...dp } }),
        api.get('/budgets', { params: { financial_year: fyLong } }),
        getInvoices({ limit: 50 }),
        api.get('/gst/gstr3b', { params: { period: gstPeriod } }),
        api.get('/tds/quarterly-summary', { params: { financial_year: fyLong } }),
        api.get('/finance/bills/due-soon', { params: { days: 30 } }),
        api.get('/finance/bank-accounts/summary'),
        api.get('/gst/filing-status', { params: { period: gstPeriod, type: 'gstr1' } }),
        api.get('/gst/filing-status', { params: { period: gstPeriod, type: 'gstr3b' } }),
        api.get('/finance/dashboard/insights', { params: { from: cmp.from, to: cmp.to, prev_from: cmp.prevFrom, prev_to: cmp.prevTo, ...dp } }),
        api.get('/finance/dashboard/open-items', { params: { side: 'ar' } }),
        api.get('/finance/dashboard/open-items', { params: { side: 'ap' } }),
      ]);
      if (!isMounted.current) return;
      const val = (r, pick) => (r.status === 'fulfilled' ? pick(r.value) : null);
      setData({
        dash        : val(dash, v => v) || {},
        charts      : val(charts, v => v.data),
        // Approved / closed budgets only — the same figures as Budget Management (1 Dec 26).
        budgets     : val(budgets, v => (Array.isArray(v.data?.budgets) ? v.data.budgets.filter(b => b.counted) : [])) || [],
        inv         : val(inv, v => v) || [],
        gstr3b      : val(gstr3b, v => v.data),
        tdsSummary  : val(tdsSummary, v => v.data),
        tdsQuarter  : `Q${currentQtr}`,
        dueSoonBills: val(dueSoonBills, v => v.data?.bills || v.data || []) || [],
        filing      : {
          gstr1 : val(f1,  v => v.data?.status) || 'draft',
          gstr3b: val(f3b, v => v.data?.status) || 'draft',
        },
        insights    : val(insights, v => v.data),
        openAR      : val(openAR, v => v.data?.items) || [],
        openAP      : val(openAP, v => v.data?.items) || [],
      });
      if (bankSummary.status === 'fulfilled') {
        setBankAcctCount(parseInt(bankSummary.value.data?.account_count ?? 0));
      }
    } catch(e) { console.error(e); }
    finally { if (isMounted.current) setLoading(false); }
  }, [range.from, range.to, fyParams.fyStart, dimKey, cmp.from, cmp.to, cmp.prevFrom, cmp.prevTo]);

  useEffect(() => { load(); }, [load]);

  // ── derived ────────────────────────────────────────────────────────────
  const dash    = data.dash    || {};
  const charts  = data.charts  || null;

  const monthRev  = dash.monthly_revenue  ?? 0;
  const monthExp  = dash.monthly_expenses ?? 0;
  const netProfit = monthRev - monthExp;
  const profitPct = monthRev ? Math.round((netProfit/monthRev)*100) : 0;
  const overdueAmt   = dash.overdue_amount    ?? 0;
  const overdueCount = dash.overdue_invoices  ?? 0;
  const dueSoon      = dash.due_soon_invoices ?? 0;
  const pendingAppr  = dash.pending_approvals ?? 0;
  const pendingBillsN = dash.pending_bill_approvals ?? pendingAppr;
  const pendingJournalsN = dash.pending_journal_posts ?? 0;
  const ar = dash.accounts_receivable ?? 0;
  const ap = dash.accounts_payable    ?? 0;
  const insights = data.insights || null;
  const prev = insights?.previous || null;
  const dimsOn = !!dash.dims_applied;

  // Revenue vs Expenses — posted ledger for the chosen window
  const revChart = charts?.revenueExpenses?.length > 0 ? charts.revenueExpenses : [];
  const revBasisNote = charts?.revenue_basis === 'documents' ? 'from invoices & bills — ledger not posted' : undefined;

  // Expense Breakdown — ledger expense accounts, same lines as the Expenses KPI
  const expChart = charts?.expenseBreakdown?.length > 0 ? charts.expenseBreakdown : [];
  const totalExp = expChart.reduce((s,e)=>s+e.value,0);

  // Cash Flow — receipts and payments by their own dates. Empty means empty.
  const cashFlowData = charts?.cashFlow || [];

  const agingAP = (dash.apAging || []).map(r => ({ bucket: r.bucket, amount: r.amount }));

  // ── GST & TDS — every status comes from data, never from the calendar alone ──
  //   GSTR-1 / GSTR-3B: Filed when gst_filings says so (marked on the Tax page);
  //   otherwise Pending until the due date (11th / 20th), Overdue after it.
  //   GSTR-2B is the portal's statement — here we only know ITC from purchase bills.
  //   TDS: due / overdue only while deducted TDS is still waiting to be deposited.
  const _now          = new Date();
  const _filingMon    = _now.toLocaleString('en-IN', { month: 'short' });
  const _prevMonYear  = new Date(_now.getFullYear(), _now.getMonth() - 1, 1)
                          .toLocaleString('en-IN', { month: 'short', year: 'numeric' });
  const filing = data.filing || { gstr1: 'draft', gstr3b: 'draft' };
  const isFiled = (st) => ['filed', 'nil_filed'].includes(String(st || '').toLowerCase());
  const returnStatus = (st, dueDay) => (isFiled(st) ? 'Filed' : (_now.getDate() > dueDay ? 'Overdue' : 'Pending'));

  const gstr3bData = data.gstr3b || {};
  const tdsData    = data.tdsSummary || {};

  const _outputGST = parseFloat(gstr3bData?.outward_supplies?.total_tax ?? 0) || 0;
  const _itcAvail  = parseFloat(gstr3bData?.itc_available?.total_itc ?? 0) || 0;
  const _netGST    = parseFloat(gstr3bData?.net_tax_payable ?? Math.max(0, _outputGST - _itcAvail)) || 0;
  // ITC set off against output tax this period (GSTR-3B nets the two).
  const _itcUsed   = Math.min(_itcAvail, _outputGST);

  // TDS for the current FY quarter
  const _tdsQ       = data.tdsQuarter || 'Q1';
  const _tdsQRow    = (tdsData.by_quarter || []).find(r => String(r.quarter).toUpperCase() === _tdsQ) || {};
  const _tdsTotal   = parseFloat(_tdsQRow.total_tds_deducted || 0);
  const _tdsPending = parseFloat(_tdsQRow.pending_deposit || 0);
  const _tdsSections = (tdsData.by_section || [])
    .filter(r => String(r.quarter).toUpperCase() === _tdsQ)
    .map(r => ({ section: r.section || '—', payment: parseFloat(r.total_payment || 0), amount: parseFloat(r.total_tds || 0) }));
  const _tdsStatus = _tdsPending > 0 ? (_now.getDate() > 7 ? 'Overdue' : 'Due') : 'Clear';

  const gstData = {
    gstr1:  { status: returnStatus(filing.gstr1, 11),  period: _prevMonYear, due: `11 ${_filingMon}`, liability: _outputGST },
    gstr3b: { status: returnStatus(filing.gstr3b, 20), period: _prevMonYear, due: `20 ${_filingMon}`, liability: _netGST },
    gstr2b: { status: 'From bills', period: _prevMonYear, due: '—', itc: _itcAvail },
    tds:    { status: _tdsStatus, period: `${_tdsQ} ${fyLabel}`, due: `7 ${_filingMon}`, amount: _tdsTotal, pending: _tdsPending },
    itc:    { available: _itcAvail, utilized: _itcUsed, balance: Math.max(0, _itcAvail - _itcUsed) },
    summary: [
      { label: 'Output GST (Sales)',    amount: _outputGST, type: 'liability' },
      { label: 'Input ITC (Purchases)', amount: _itcAvail,  type: 'credit' },
      { label: 'Net GST Payable',       amount: _netGST,    type: 'payable' },
      { label: `TDS Deducted (${_tdsQ})`, amount: _tdsTotal, type: 'liability' },
    ],
  };
  // Guarded: with no ITC this divided by zero and drew "NaN%".
  const itcPct = gstData.itc.available > 0 ? gstData.itc.utilized / gstData.itc.available : 0;
  const unfiledReturns = [['GSTR-1', gstData.gstr1], ['GSTR-3B', gstData.gstr3b]].filter(([, g]) => g.status !== 'Filed');

  // ── Invoices ──
  const rawInv = data.inv?.rows || data.inv?.invoices || data.inv?.data || data.inv;
  const allInvoices = Array.isArray(rawInv) ? rawInv : [];
  const topInvoices = allInvoices.slice(0, 6);
  // ── Cash — say where the number comes from instead of a confident ₹0 ──
  const cashSource = dash.cash_source;
  const cashValue  = cashSource === 'none' ? '—' : (dash.cash_balance != null ? fmt(dash.cash_balance) : '—');
  const cashSub = cashSource === 'none'
    ? 'No active bank account'
    : cashSource === 'bank_record'
      ? 'Bank record — not linked to a ledger account'
      : (ar || ap ? `AR: ${fmt(ar)} · AP: ${fmt(ap)}` : 'From the ledger');
  const pendingSub = `${pendingBillsN} bill${pendingBillsN === 1 ? '' : 's'} · ${pendingJournalsN} journal${pendingJournalsN === 1 ? '' : 's'} to post`;

  // Budget vs Actuals — this FY's approved budgets. "Actual" = posted spend +
  // open POs, the same "used" figure Budget Management shows.
  const budgetData = (data.budgets || [])
    .filter(b => b.department && parseFloat(b.total_amount) > 0)
    .slice(0, 6)
    .map(b => ({
      dept:   b.department,
      budget: parseFloat(b.total_amount) || 0,
      actual: (parseFloat(b.actual) || 0) + (parseFloat(b.committed) || 0),
    }));
  const overBudget = budgetData.filter(b => b.budget > 0 && b.actual / b.budget > 1);
  const overdueBillsAmt = agingAP.filter(a => a.bucket !== 'Current').reduce((s, a) => s + a.amount, 0);

  const tabs = [
    {id:'overview',    label:'Overview'},
    {id:'receivables', label:'Receivables'},
    {id:'payables',    label:'Payables'},
    {id:'gst',         label:'GST & Tax'},
    {id:'executive',   label:'Executive'},
    ...(canSeeGrowth ? [{id:'growth', label:'Growth & Performance'}] : []),
  ];
  const shownTab = tabs.some(t => t.id === activeTab) ? activeTab : 'overview';
  const usesPeriod = ['overview', 'receivables', 'payables'].includes(shownTab);

  const RevExpChart = ({height=220}) => (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={revChart} margin={{top:10,right:10,left:0,bottom:0}}>
        <defs>
          <linearGradient id="revG" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%"  stopColor="#6366f1" stopOpacity={0.3}/>
            <stop offset="95%" stopColor="#6366f1" stopOpacity={0}/>
          </linearGradient>
          <linearGradient id="expG" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%"  stopColor="#ef4444" stopOpacity={0.2}/>
            <stop offset="95%" stopColor="#ef4444" stopOpacity={0}/>
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0"/>
        <XAxis dataKey="month" tick={{fontSize:12}}/>
        <YAxis tickFormatter={v=>`₹${(v/1000).toFixed(0)}K`} tick={{fontSize:11}}/>
        <Tooltip formatter={(v,n)=>[fmt(v), n==='revenue'?'Revenue':'Expenses']}/>
        <Legend wrapperStyle={{fontSize:12}}/>
        <Area type="monotone" dataKey="revenue"  stroke="#6366f1" strokeWidth={2.5} fill="url(#revG)" dot={{r:3}}/>
        <Area type="monotone" dataKey="expenses" stroke="#ef4444" strokeWidth={2}   fill="url(#expG)" dot={{r:3}}/>
      </AreaChart>
    </ResponsiveContainer>
  );

  const calendarRows = buildCalendar({
    gstr1Status: gstData.gstr1.status, gstr3bStatus: gstData.gstr3b.status, gstPeriodLabel: _prevMonYear,
    tdsPending: gstData.tds.pending, tdsQuarterLabel: gstData.tds.period, dueDays: taxDueDays,
  });

  const doExport = () => {
    const dimText = [dims.department && `Department ${dims.department}`,
      dims.cost_center_id && `Cost centre ${filterOptions?.cost_centers?.find(c => String(c.id) === String(dims.cost_center_id))?.name || dims.cost_center_id}`,
      dims.project_id && `Project ${filterOptions?.projects?.find(x => String(x.id) === String(dims.project_id))?.project_name || dims.project_id}`]
      .filter(Boolean).join('; ') || 'All';
    const items = (rows, isAR) => rows.map(i => [i.number, i.party, i.doc_date, i.due_date, i.total, i.balance, i.days_overdue, i.bucket, isAR ? i.status : `${i.status} / ${i.approval_status || ''}`]);
    exportDashboardCsv(`finance-dashboard-${range.from}-to-${range.to}.csv`, [
      ['Finance Dashboard', [['Period', range.label], ['Compared with', `${cmp.label} (${cmp.prevFrom} to ${cmp.prevTo})`], ['Filters (ledger figures)', dimText], ['Exported', new Date().toLocaleString('en-IN')]]],
      ['Summary', [['Metric', 'Value', 'Previous'],
        ['Revenue', monthRev, prev?.revenue ?? ''], ['Expenses', monthExp, prev?.expenses ?? ''], ['Net profit', netProfit, prev?.net_profit ?? ''],
        ['Cash collected', dash.cash_inflow ?? 0, prev?.cash_inflow ?? ''], ['Cash paid', dash.cash_outflow ?? 0, prev?.cash_outflow ?? ''],
        ['Cash balance', cashSource === 'none' ? '' : (dash.cash_balance ?? ''), ''], ['Accounts receivable', ar, ''], ['Accounts payable', ap, ''],
        ['Overdue invoices', overdueCount, ''], ['Overdue invoice amount', overdueAmt, ''], ['GST payable', gstData.summary[2].amount, ''],
        ['Pending approvals', pendingAppr, '']]],
      ['Expense breakdown', [['Account', 'Amount'], ...expChart.map(e => [e.name, e.value])]],
      ['Open invoices', [['Invoice', 'Customer', 'Date', 'Due', 'Total', 'Balance', 'Days overdue', 'Bucket', 'Status'], ...items(data.openAR || [], true)]],
      ['Open bills', [['Bill', 'Supplier', 'Date', 'Due', 'Total', 'Balance', 'Days overdue', 'Bucket', 'Status / approval'], ...items(data.openAP || [], false)]],
      ['GST & TDS', gstData.summary.map(r => [r.label, r.amount])],
      ['Banks', [['Account', 'Balance', 'Source', 'Unreconciled'], ...(insights?.banks || []).map(b => [b.name, b.balance, b.source, b.unreconciled])]],
      ['Budgets', [['Department', 'Budget', 'Actual'], ...budgetData.map(b => [b.dept, b.budget, b.actual])]],
    ]);
  };

  const cashFlowTitle = cashFlowData.length
    ? `Cash Flow — ${cashFlowData[0].month} to ${cashFlowData[cashFlowData.length - 1].month}`
    : 'Cash Flow';

  return (
    <PageShell className="fd-root" dock={
      <PageHero
        icon={LayoutDashboard}
        eyebrow="Finance"
        title="Finance Dashboard"
        subtitle={usesPeriod
          ? `Showing ${range.label} · balances, overdue and alerts are as of today`
          : shownTab === 'gst' ? `Returns for ${_prevMonYear} · TDS for ${_tdsQ} ${fyLabel}` : undefined}
        actions={<>
          <FYSelector compact />
          {usesPeriod && ['month','quarter','year','custom'].map(p=>(
            <button key={p}
              className={`plh-cta${period===p ? '' : ' plh-cta--ghost'}`}
              aria-pressed={period===p}
              onClick={()=>setPeriod(p)}>
              {p.charAt(0).toUpperCase()+p.slice(1)}
            </button>
          ))}
          <button className="plh-cta plh-cta--ghost" onClick={doExport} title="Download what this dashboard shows as CSV">
            <Download size={14}/> Export
          </button>
          <button className="plh-cta plh-cta--ghost" onClick={() => window.print()} title="Print or save as PDF">
            <Printer size={14}/> Print
          </button>
          <button className="plh-cta" onClick={load} disabled={loading}>
            <RefreshCw size={14} style={loading ? { animation: 'spin 1s linear infinite' } : {}}/> {loading ? 'Loading…' : 'Refresh'}
          </button>
        </>}
      />
    }>

      {expand && (
        <ExpandModal title={expand==='revexp'?'Revenue vs Expenses':cashFlowTitle} onClose={()=>setExpand(null)}>
          {expand==='revexp'   && <RevExpChart height={400}/>}
          {expand==='cashflow' && (
            <ResponsiveContainer width="100%" height={400}>
              <BarChart data={cashFlowData} margin={{top:10,right:10,left:0,bottom:0}}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0"/>
                <XAxis dataKey="month" tick={{fontSize:12}}/>
                <YAxis tickFormatter={v=>`₹${(v/1000).toFixed(0)}K`} tick={{fontSize:11}}/>
                <Tooltip formatter={(v,n)=>[fmt(v),n==='inflow'?'Inflow':'Outflow']}/>
                <Legend wrapperStyle={{fontSize:12}}/>
                <Bar dataKey="inflow"  fill="#10b981" radius={[4,4,0,0]} name="inflow"/>
                <Bar dataKey="outflow" fill="#ef4444" radius={[4,4,0,0]} name="outflow"/>
              </BarChart>
            </ResponsiveContainer>
          )}
        </ExpandModal>
      )}

      {/* No bank accounts banner */}
      {bankAcctCount === 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 12, padding: '10px 16px', marginBottom: 12,
          background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: 8,
          fontSize: 13, color: '#5b21b6',
        }}>
          <span>
            <strong>⚠ No bank accounts configured</strong> — Cash Position and Payment Batches are unavailable until you add one.
          </span>
          <button
            onClick={() => setPage?.('BankAccounts')}
            style={{
              padding: '5px 14px', borderRadius: 6, border: 'none', cursor: 'pointer',
              background: '#6B3FDB', color: '#fff', fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap',
            }}>
            Add Bank Account
          </button>
        </div>
      )}

      {/* Bank accounts exist but are not tied to a ledger account — cash is the stale bank record */}
      {cashSource === 'bank_record' && dash.unlinked_bank_accounts > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 12, padding: '10px 16px', marginBottom: 12,
          background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: 8,
          fontSize: 13, color: '#5b21b6',
        }}>
          <span>
            <strong>⚠ {dash.unlinked_bank_accounts} bank account{dash.unlinked_bank_accounts > 1 ? 's are' : ' is'} not linked to a ledger account</strong> — Cash Balance shows the bank record, not the books.
          </span>
          <button onClick={() => setPage?.('BankAccounts')}
            style={{ padding: '5px 14px', borderRadius: 6, border: 'none', cursor: 'pointer', background: '#6B3FDB', color: '#fff', fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap' }}>
            Link accounts
          </button>
        </div>
      )}

      {/* Travel claims cannot reach the books until Finance approves their accounts once */}
      {travelGl && travelGl.status !== 'approved' && (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 12, padding: '10px 16px', marginBottom: 12,
          background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8,
          fontSize: 13, color: '#92400e',
        }}>
          <span>
            <strong>⚠ Travel claims are not posting to the books</strong> — choose their ledger accounts once (the usual ones are pre-filled).
          </span>
          {travelGl.can_edit && (
            <button onClick={() => setPage?.('TravelAudit')}
              style={{ padding: '5px 14px', borderRadius: 6, border: 'none', cursor: 'pointer', background: '#6B3FDB', color: '#fff', fontWeight: 600, fontSize: 12, whiteSpace: 'nowrap' }}>
              Set travel accounts
            </button>
          )}
        </div>
      )}

      {usesPeriod && (
        <FilterBar options={filterOptions} dims={dims} setDims={setDims}
          period={period} custom={custom} setCustom={setCustom} />
      )}

      {/* KPI Strip */}
      <div className="fd-kpis">
        <KPI icon={TrendingUp}   label={dimsOn ? 'Revenue (filtered)' : 'Revenue'}  value={fmt(monthRev)}
          color="#6366f1" sub={<>{range.label} <Compare current={monthRev} previous={prev?.revenue} label={cmp.label}/></>}
          onClick={()=>setPage&&setPage('FinanceReports')}/>
        <KPI icon={TrendingDown} label={dimsOn ? 'Expenses (filtered)' : 'Expenses'} value={fmt(monthExp)}
          color="#ef4444" sub={<>{monthRev > 0 ? `${((monthExp/monthRev)*100).toFixed(0)}% of revenue` : range.label} <Compare current={monthExp} previous={prev?.expenses} label={cmp.label} invert/></>}/>
        <KPI icon={IndianRupee}   label="Net Profit" value={fmt(netProfit)}
          color="#10b981"
          sub={<>{monthRev ? `Margin: ${profitPct}%` : 'No revenue in this period'} <Compare current={netProfit} previous={prev?.net_profit} label={cmp.label}/></>}/>
        <KPI icon={Banknote}     label="Cash Balance"     value={cashValue}
          color="#3b82f6" sub={cashSub} alert={cashSource === 'bank_record'}
          onClick={()=>setPage&&setPage('BankAccounts')}/>
        <KPI icon={AlertTriangle} label="Overdue Invoices" value={overdueCount}
          color="#ef4444" alert={overdueCount>0}
          sub={`${fmt(overdueAmt)} at risk`}
          onClick={()=>setActiveTab('receivables')}/>
        <KPI icon={Clock}        label="Due in 7 Days"    value={`${dueSoon} invoice${dueSoon===1?'':'s'}`}
          color="#7c5cf0" sub={dueSoon ? 'Customers to follow up' : 'Nothing due this week'}
          onClick={()=>setActiveTab('receivables')}/>
        <KPI icon={Receipt}      label="GST Payable"      value={fmt(gstData.summary[2].amount)}
          color="#8b5cf6" sub={`${_prevMonYear} · GSTR-3B ${gstData.gstr3b.status === 'Filed' ? 'filed' : `due ${gstData.gstr3b.due}`}`}
          onClick={()=>setActiveTab('gst')}/>
        <KPI icon={CheckCircle}  label="Pending Approvals" value={pendingAppr||0}
          color="#7c5cf0" sub={pendingSub}
          onClick={()=>setPage&&setPage('ApprovalCenter')}/>
      </div>

      {/* Tab navigation */}
      <div className="fd-tabs">
        {tabs.map(t=>(
          <button key={t.id} className={`fd-tab${shownTab===t.id?' active':''}`}
            onClick={()=>setActiveTab(t.id)}>
            {t.label}
            {t.id==='gst' && (unfiledReturns.length > 0 || gstData.tds.pending > 0) &&
              <span className="fd-tab-dot"/>}
          </button>
        ))}
      </div>

      {shownTab==='growth' && canSeeGrowth && <GrowthPanel fy={growthFy} />}

      {/* ── EXECUTIVE TAB — was the separate CFO Dashboard (merged 30 Nov 26) ── */}
      {shownTab==='executive' && <ExecutivePanel setPage={setPage} />}

      {/* ── OVERVIEW TAB ─────────────────────────────────────────── */}
      {shownTab==='overview' && (
        <div className="fd-grid">

          {/* Revenue vs Expenses */}
          <div className="fc8">
            <Card title="Revenue vs Expenses" badge={revBasisNote} expand={()=>setExpand('revexp')}>
              <div className="fd-chart-meta">
                <div className="fd-cm-item">
                  <span className="fd-cm-dot" style={{background:'#6366f1'}}/>
                  <span>Revenue</span>
                  <strong>{fmt(monthRev)}</strong>
                </div>
                <div className="fd-cm-item">
                  <span className="fd-cm-dot" style={{background:'#ef4444'}}/>
                  <span>Expenses</span>
                  <strong>{fmt(monthExp)}</strong>
                </div>
                <div className="fd-cm-item">
                  <span className="fd-cm-dot" style={{background:'#10b981'}}/>
                  <span>Net Profit</span>
                  <strong>{fmt(netProfit)}</strong>
                  {monthRev > 0 && <TrendBadge value={profitPct}/>}
                </div>
              </div>
              <RevExpChart height={190}/>
            </Card>
          </div>

          {/* P&L Summary */}
          <div className="fc4">
            <Card title={`P&L Summary — ${range.label}`}>
              <div className="fd-pl">
                <div className="fd-pl-section">
                  <p className="fd-pl-heading">Income</p>
                  <div className="fd-pl-row"><span>Sales Revenue</span><span className="green">{fmt(monthRev)}</span></div>
                  <div className="fd-pl-row total"><span>Gross Income</span><span className="green">{fmt(monthRev)}</span></div>
                </div>
                <div className="fd-pl-section">
                  <p className="fd-pl-heading">Expenses</p>
                  <div className="fd-pl-row total"><span>Total Expenses</span><span className="red">{fmt(monthExp)}</span></div>
                </div>
                <div className="fd-pl-net">
                  <span>Net Profit</span>
                  <span className={netProfit>=0?'green':'red'}>{fmt(netProfit)}</span>
                </div>
                <div className="fd-pl-margin">
                  <span>Profit Margin</span>
                  <strong className={netProfit>=0?'green':'red'}>{monthRev ? `${profitPct}%` : '—'}</strong>
                </div>
              </div>
            </Card>
          </div>

          {/* Cash Flow */}
          <div className="fc6">
            <Card title={cashFlowTitle} expand={cashFlowData.length ? ()=>setExpand('cashflow') : undefined}>
              <div className="fd-cf-summary">
                <div className="fd-cf-item">
                  <ArrowUpRight size={16} color="#10b981"/>
                  <span>Total Inflow</span>
                  <strong className="green">{fmt(cashFlowData.reduce((s,r)=>s+r.inflow,0))}</strong>
                </div>
                <div className="fd-cf-item">
                  <ArrowDownRight size={16} color="#ef4444"/>
                  <span>Total Outflow</span>
                  <strong className="red">{fmt(cashFlowData.reduce((s,r)=>s+r.outflow,0))}</strong>
                </div>
                <div className="fd-cf-item">
                  <IndianRupee size={16} color="#6366f1"/>
                  <span>Cash Balance</span>
                  <strong className="blue">{cashValue}</strong>
                </div>
              </div>
              <ResponsiveContainer width="100%" height={165}>
                <BarChart data={cashFlowData} margin={{top:5,right:10,left:0,bottom:0}}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0"/>
                  <XAxis dataKey="month" tick={{fontSize:11}}/>
                  <YAxis tickFormatter={v=>`₹${(v/1000).toFixed(0)}K`} tick={{fontSize:11}}/>
                  <Tooltip formatter={(v,n)=>[fmt(v),n==='inflow'?'Inflow':'Outflow']}/>
                  <Bar dataKey="inflow"  fill="#10b981" radius={[3,3,0,0]} name="inflow"/>
                  <Bar dataKey="outflow" fill="#ef4444" radius={[3,3,0,0]} name="outflow"/>
                </BarChart>
              </ResponsiveContainer>
            </Card>
          </div>

          {/* Expense Breakdown — ledger accounts, adds up to the Expenses KPI */}
          <div className="fc6">
            <Card title={`Expense Breakdown — ${range.label}`} badge={expChart.length ? 'by ledger account' : undefined}>
              {expChart.length > 0 ? (
                <div className="fd-exp-wrap">
                  <ResponsiveContainer width="45%" height={160}>
                    <PieChart>
                      <Pie data={expChart} cx="50%" cy="50%" innerRadius={45} outerRadius={70}
                        dataKey="value" paddingAngle={3}>
                        {expChart.map((_,i)=><Cell key={i} fill={COLORS[i%COLORS.length]}/>)}
                      </Pie>
                      <Tooltip formatter={v=>[fmt(v),'']}/>
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="fd-exp-legend">
                    {expChart.map((e,i)=>(
                      <div key={i} className="fd-exp-row">
                        <span className="fd-exp-dot" style={{background:COLORS[i%COLORS.length]}}/>
                        <span className="fd-exp-name">{e.name}</span>
                        <span className="fd-exp-pct">{totalExp>0?((e.value/totalExp)*100).toFixed(1):'0.0'}%</span>
                        <span className="fd-exp-amt">{fmt(e.value)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="fd-empty">
                  <Receipt size={24} color="#9ca3af"/>
                  <p>No expenses posted to the ledger for {range.label}</p>
                </div>
              )}
            </Card>
          </div>

          {/* Budget vs Actual */}
          <div className="fc6">
            <Card title={`Budget vs Actual — ${fyLabel}`}
              action={{label:'Manage Budgets', fn:()=>setPage&&setPage('BudgetManagement')}}>
              {budgetData.length > 0 ? budgetData.map((b,i)=>{
                const pct = b.budget > 0 ? Math.round((b.actual/b.budget)*100) : 0;
                const over = pct > 100;
                return (
                  <div key={i} className="fd-budget-row">
                    <span className="fd-budget-dept">{b.dept}</span>
                    <div className="fd-budget-track">
                      <div className="fd-budget-bar" style={{
                        width:`${Math.min(pct,100)}%`,
                        background: over?'#ef4444':'#6366f1'
                      }}/>
                      {over && <div className="fd-budget-over" style={{left:'100%'}}/>}
                    </div>
                    <span className={`fd-budget-pct${over?' over':''}`}>{pct}%</span>
                    <span className="fd-budget-vals">{fmt(b.actual)} / {fmt(b.budget)}</span>
                  </div>
                );
              }) : (
                <div className="fd-empty">
                  <Receipt size={24} color="#9ca3af"/>
                  <p>No budgets configured for {fyLabel}</p>
                  <button className="fd-text-btn"
                    onClick={()=>setPage&&setPage('BudgetManagement')}>
                    Set up budgets
                  </button>
                </div>
              )}
            </Card>
          </div>

          {/* Recent Invoices */}
          <div className="fc6">
            <Card title="Recent Invoices" badge={topInvoices.length||undefined}
              action={{label:'View All', fn:()=>setPage&&setPage('InvoicesNew')}}>
              {topInvoices.length > 0 ? (
                <div className="fd-inv-list">
                  {topInvoices.map((inv,i)=>(
                    <div key={i} className="fd-inv-row">
                      <div className="fd-inv-icon"><FileText size={14}/></div>
                      <div className="fd-inv-info">
                        <span className="fd-inv-num">{inv.invoice_number}</span>
                        <span className="fd-inv-party">{inv.party_name || inv.customer_name || '—'}</span>
                      </div>
                      <div className="fd-inv-right">
                        <span className="fd-inv-amt">{fmt(inv.total_amount)}</span>
                        <span className="fd-status-badge"
                          style={{background:statusColor(inv.status)+'18',
                                  color:statusColor(inv.status)}}>
                          {inv.status}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="fd-empty">
                  <FileText size={24} color="#9ca3af"/>
                  <p>No invoices yet</p>
                </div>
              )}
            </Card>
          </div>

          {/* Alerts */}
          <div className="fc6">
            <Card title="Finance Alerts">
              {overdueCount > 0 && (
                <div className="fd-alert fd-alert-high">
                  <AlertTriangle size={14}/>
                  <span>{overdueCount} overdue invoice{overdueCount>1?'s':''} — {fmt(overdueAmt)} at risk</span>
                </div>
              )}
              {dueSoon > 0 && (
                <div className="fd-alert fd-alert-med">
                  <Clock size={14}/>
                  <span>{dueSoon} invoice{dueSoon>1?'s':''} due within 7 days</span>
                </div>
              )}
              {overdueBillsAmt > 0 && (
                <div className="fd-alert fd-alert-high" role="button" tabIndex={0} onClick={()=>setActiveTab('payables')}>
                  <AlertTriangle size={14}/>
                  <span>{fmt(overdueBillsAmt)} of supplier bills are past their due date</span>
                </div>
              )}
              {unfiledReturns.map(([form, g]) => (
                <div key={form} className={`fd-alert fd-alert-${g.status==='Overdue'?'high':'med'}`}>
                  <AlertTriangle size={14}/>
                  <span>
                    {form} for {g.period} {g.status==='Overdue' ? `not marked filed — was due ${g.due}` : `due ${g.due}`}
                    {g.liability > 0 ? ` — ₹${fmtN(g.liability)}` : ' (nil return)'}
                  </span>
                </div>
              ))}
              {gstData.tds.pending > 0 && (
                <div className={`fd-alert fd-alert-${gstData.tds.status==='Overdue'?'high':'med'}`}>
                  <Calendar size={14}/>
                  <span>
                    TDS deducted but not deposited — ₹{fmtN(gstData.tds.pending)} ({gstData.tds.period})
                    {gstData.tds.status==='Overdue' ? `, deposit was due ${gstData.tds.due}` : `, deposit by ${gstData.tds.due}`}
                  </span>
                </div>
              )}
              {overBudget.map((b,i)=>(
                <div key={i} className="fd-alert fd-alert-high">
                  <AlertTriangle size={14}/>
                  <span>{b.dept} has used {fmt(b.actual)} (spent + open POs) against a {fyLabel} budget of {fmt(b.budget)} ({Math.round((b.actual/b.budget)*100)}% used)</span>
                </div>
              ))}
              {pendingAppr > 0 && (
                <div className="fd-alert fd-alert-low">
                  <CheckCircle size={14}/>
                  <span>{pendingSub} awaiting approval</span>
                </div>
              )}
              {overdueCount===0 && dueSoon===0 && pendingAppr===0 && unfiledReturns.length===0 && overdueBillsAmt===0
                && gstData.tds.pending===0 && overBudget.length===0 && (
                <div className="fd-empty">
                  <CheckCircle size={24} color="#10b981"/>
                  <p>All clear — no urgent alerts</p>
                </div>
              )}
            </Card>
          </div>

          <div className="fc4"><BankCashCard banks={insights?.banks} setPage={setPage}/></div>
          <div className="fc4"><CloseStatusCard close={insights?.close} setPage={setPage}/></div>
          <div className="fc4"><ComplianceCalendar rows={calendarRows} setPage={setPage}/></div>

        </div>
      )}

      {/* ── RECEIVABLES TAB — open invoices: customer filter, clickable buckets, top debtors, DSO ── */}
      {shownTab==='receivables' && (
        <>
          <div className="fd-period-strip">
            <span>Collected in {range.label}: <strong>{fmt(dash.cash_inflow ?? 0)}</strong></span>
            <Compare current={dash.cash_inflow ?? 0} previous={prev?.cash_inflow} label={cmp.label}/>
            <span className="fd-ps-sep"/>
            <span>Cash balance: <strong>{cashValue}</strong></span>
            <button className="fd-text-btn" onClick={()=>setPage&&setPage('InvoicesNew')}>Create Invoice</button>
          </div>
          <OpenItemsPanel side="ar" items={data.openAR || []} loading={loading && !data.openAR}
            periodRevenueOrCost={monthRev} periodDays={cmp.days} rangeLabel={range.label} setPage={setPage}/>
        </>
      )}

      {/* ── PAYABLES TAB — open bills: supplier filter, clickable buckets, top creditors, DPO ── */}
      {shownTab==='payables' && (
        <>
          <div className="fd-period-strip">
            <span>Paid in {range.label}: <strong>{fmt(dash.cash_outflow ?? 0)}</strong></span>
            <Compare current={dash.cash_outflow ?? 0} previous={prev?.cash_outflow} label={cmp.label} invert/>
            <span className="fd-ps-sep"/>
            <span>Bills awaiting approval: <strong>{pendingBillsN}</strong></span>
            <button className="fd-text-btn" onClick={()=>setPage&&setPage('PaymentBatch')}>Payment Batches</button>
          </div>
          <OpenItemsPanel side="ap" items={data.openAP || []} loading={loading && !data.openAP}
            periodRevenueOrCost={monthExp} periodDays={cmp.days} rangeLabel={range.label} setPage={setPage}/>
        </>
      )}

      {/* ── GST & TAX TAB ────────────────────────────────────────── */}
      {shownTab==='gst' && (
        <div className="fd-grid">

          {/* GST Filing Status — Filed only when marked filed on the Tax page */}
          <div className="fc8">
            <Card title="GST Filing Status" action={{label:'Open Tax & Compliance', fn:()=>setPage&&setPage('TaxManagement')}}>
              <div className="fd-gst-grid">
                {[
                  {form:'GSTR-1', desc:'Outward Supplies', ...gstData.gstr1},
                  {form:'GSTR-3B',desc:'Monthly Return',   ...gstData.gstr3b},
                  {form:'GSTR-2B',desc:'ITC per purchase bills', status:gstData.gstr2b.status, period:gstData.gstr2b.period, due:gstData.gstr2b.due, liability:gstData.gstr2b.itc, isCredit:true},
                ].map((g,i)=>{
                  const cls = g.status.toLowerCase().replace(/\s+/g,'-');
                  return (
                    <div key={i} className={`fd-gst-card fd-gst-${cls}`}>
                      <div className="fd-gst-form">{g.form}</div>
                      <div className="fd-gst-desc">{g.desc}</div>
                      <div className="fd-gst-period">{g.period}</div>
                      <div className="fd-gst-amount">
                        {fmt(g.liability)}
                        <span className="fd-gst-amtlbl">{g.isCredit?'ITC Available':'Liability'}</span>
                      </div>
                      <div className={`fd-gst-status fd-gst-s-${cls}`}>
                        {g.status==='Filed' && <CheckCircle size={12}/>}
                        {(g.status==='Pending'||g.status==='Overdue') && <AlertTriangle size={12}/>}
                        {g.status}
                      </div>
                      {g.due !== '—' && <div className="fd-gst-due">Due: {g.due}</div>}
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>

          {/* ITC Summary */}
          <div className="fc4">
            <Card title="Input Tax Credit (ITC)">
              <div className="fd-itc">
                <div className="fd-itc-circle">
                  <svg viewBox="0 0 100 100" width="120" height="120">
                    <circle cx="50" cy="50" r="40" fill="none" stroke="#f3f4f6" strokeWidth="10"/>
                    {itcPct > 0 && (
                      <circle cx="50" cy="50" r="40" fill="none" stroke="#6366f1" strokeWidth="10"
                        strokeDasharray={`${itcPct*251} 251`}
                        strokeLinecap="round" transform="rotate(-90 50 50)"/>
                    )}
                    <text x="50" y="46" textAnchor="middle" fontSize="13" fontWeight="600" fill="#111827">
                      {gstData.itc.available > 0 ? `${Math.round(itcPct*100)}%` : '—'}
                    </text>
                    <text x="50" y="60" textAnchor="middle" fontSize="9" fill="#9ca3af">set off</text>
                  </svg>
                </div>
                <div className="fd-itc-stats">
                  <div className="fd-itc-stat">
                    <span className="fd-itc-label">Available ITC</span>
                    <span className="fd-itc-val">{fmt(gstData.itc.available)}</span>
                  </div>
                  <div className="fd-itc-stat">
                    <span className="fd-itc-label">Set off vs output tax</span>
                    <span className="fd-itc-val">{fmt(gstData.itc.utilized)}</span>
                  </div>
                  <div className="fd-itc-stat green">
                    <span className="fd-itc-label">Carried forward</span>
                    <span className="fd-itc-val green">{fmt(gstData.itc.balance)}</span>
                  </div>
                </div>
              </div>
            </Card>
          </div>

          {/* GST Summary Table */}
          <div className="fc6">
            <Card title={`GST Summary — ${_prevMonYear}`}>
              <table className="fd-table">
                <thead>
                  <tr><th>Description</th><th>Amount</th><th>Type</th></tr>
                </thead>
                <tbody>
                  {gstData.summary.map((s,i)=>(
                    <tr key={i} className={i===gstData.summary.length-1?'fd-tr-total':''}>
                      <td>{s.label}</td>
                      <td className="fd-td-amt">₹{fmtN(s.amount)}</td>
                      <td>
                        <span className="fd-status-badge"
                          style={{
                            background:s.type==='credit'?'#dcfce7':s.type==='payable'?'#fee2e2':'#ede9fe',
                            color:s.type==='credit'?'#16a34a':s.type==='payable'?'#dc2626':'#5b21b6'
                          }}>
                          {s.type}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </div>

          {/* TDS Summary — current FY quarter */}
          <div className="fc6">
            <Card title={`TDS — ${gstData.tds.period}`} action={{label:'Open TDS', fn:()=>setPage&&setPage('TaxManagement')}}>
              <div className="fd-tds">
                <div className={`fd-tds-status fd-tds-${gstData.tds.status.toLowerCase()}`}>
                  {gstData.tds.status==='Clear' ? <CheckCircle size={16}/> : <AlertTriangle size={16}/>}
                  <div>
                    <strong>
                      {gstData.tds.status==='Clear'
                        ? 'Nothing waiting to be deposited'
                        : `TDS ${gstData.tds.status} — ${fmt(gstData.tds.pending)} not deposited`}
                    </strong>
                    <p>
                      {gstData.tds.status==='Clear'
                        ? 'All TDS deducted this quarter has been deposited'
                        : `Deposit by the 7th of the month after deduction (${gstData.tds.due})`}
                    </p>
                  </div>
                </div>
                {(_tdsSections.length > 0
                  ? _tdsSections
                  : [{ section: '—', payment: 0, amount: 0, empty: true }]
                ).map((t,i)=>(
                  <div key={i} className="fd-tds-row">
                    <span className="fd-tds-section">{t.section}</span>
                    <span className="fd-tds-desc">{t.empty ? 'No TDS deducted this quarter' : `on payments of ${fmt(t.payment)}`}</span>
                    <span className="fd-tds-rate"></span>
                    <span className="fd-tds-amt">{fmt(t.amount)}</span>
                  </div>
                ))}
                <div className="fd-tds-total">
                  <span>Total TDS deducted</span>
                  <strong>{fmt(gstData.tds.amount)}</strong>
                </div>
              </div>
            </Card>
          </div>

        </div>
      )}

    </PageShell>
  );
}
