import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis,
  CartesianGrid, Tooltip, ResponsiveContainer, Cell
} from 'recharts';
import {
  Download, RefreshCw, TrendingUp, TrendingDown, FileText,
  BarChart2, IndianRupee, Scale, Activity, ChevronRight, ChevronDown,
  Printer, Filter, BarChart3, X, Search, ExternalLink, Shuffle,
} from 'lucide-react';
import api from '@/services/api/client';
import { useFY } from '@/context/FYContext';
import FYSelector from '@/components/core/FYSelector';
import './Reports.css';
import { PageHero, PageShell } from '@/components/pulse-ui';

// ── dates ────────────────────────────────────────────────────────────────────
// LOCAL calendar dates. `toISOString()` is UTC, so in IST (+05:30) local
// midnight of 1 Nov became "31 Oct" and every period started a day early
// (1 Dec 26).
export const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtD = (iso, opts = { day: '2-digit', month: 'short', year: '2-digit' }) =>
  (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', opts) : '—');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The window each period button selects. India FY starts in April. */
export function rangeFor(p, now = new Date()) {
  if (p === 'month') {           // prior complete month
    return { start: ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
             end:   ymd(new Date(now.getFullYear(), now.getMonth(), 0)) };
  }
  const fyYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  if (p === 'quarter') {         // current FY quarter to date
    const fyOffset = now.getMonth() >= 3 ? now.getMonth() - 3 : now.getMonth() + 9;
    const qtr = Math.floor(fyOffset / 3);
    return { start: ymd(new Date(fyYear, 3 + qtr * 3, 1)), end: ymd(now) };
  }
  if (p === 'year') return { start: `${fyYear}-04-01`, end: ymd(now) };
  return null;
}

/**
 * What a window is compared with: month → the previous whole month,
 * quarter → the same days one quarter back, year → the same span of the
 * previous FY, custom → the equal-length period just before.
 */
export function prevRangeOf(period, start, end) {
  const shiftM = (iso, n) => {
    const [y, m, d] = iso.split('-').map(Number);
    const last = new Date(y, m - n, 0).getDate();
    return ymd(new Date(y, m - 1 - n, Math.min(d, last)));
  };
  if (period === 'month') {
    const [y, m] = start.split('-').map(Number);
    const s = new Date(y, m - 2, 1);
    return { start: ymd(s), end: ymd(new Date(y, m - 1, 0)), label: `${MON[s.getMonth()]} ${String(s.getFullYear()).slice(2)}` };
  }
  if (period === 'quarter') return { start: shiftM(start, 3), end: shiftM(end, 3), label: 'Prev. quarter' };
  if (period === 'year')    return { start: shiftM(start, 12), end: shiftM(end, 12), label: 'Last FY' };
  const days = Math.round((new Date(`${end}T00:00:00`) - new Date(`${start}T00:00:00`)) / 86400000) + 1;
  const pe = new Date(`${start}T00:00:00`); pe.setDate(pe.getDate() - 1);
  const ps = new Date(pe); ps.setDate(ps.getDate() - (days - 1));
  return { start: ymd(ps), end: ymd(pe), label: `Prev. ${days} days` };
}

/** FY start (1 Apr) for the FY a date falls in — a balance's ledger runs from it. */
const fyStartOf = (iso) => {
  const [y, m] = iso.split('-').map(Number);
  return `${m >= 4 ? y : y - 1}-04-01`;
};

// ── helpers ──────────────────────────────────────────────────────────────────
function exportCSV(rows, filename) {
  if (!rows?.length) return;
  const cols = Object.keys(rows[0]);
  const lines = [cols.join(','), ...rows.map(r => cols.map(c => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))];
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `${filename}-${ymd(new Date())}.csv` });
  a.click(); URL.revokeObjectURL(url);
}

const agingTotal = (r) => r.notDue + r.d1 + r.d31 + r.d61 + r.d90;

function buildExportData(tab, { pl, bs, cf, tb, arAging, apAging, ff, prev }) {
  // With Compare on, the CSV carries the comparison column the screen shows.
  const withPrev = (row, prevAmt) => (prev ? { ...row, Previous: prevAmt ?? 0 } : row);
  const pv = (map, item) => (map ? (map.get(item.id ?? item.name) ?? 0) : undefined);
  switch (tab) {
    case 'pl': {
      const m = prev?.plMap; const P = prev?.pl;
      return {
        rows: [
          ...pl.revenue.items.map(i => withPrev({ Section: 'Revenue', Item: i.name, Amount: i.amount }, pv(m, i))),
          withPrev({ Section: 'Total Revenue', Item: '', Amount: pl.revenue.total }, P?.revenue.total),
          ...pl.cogs.items.map(i => withPrev({ Section: 'COGS', Item: i.name, Amount: i.amount }, pv(m, i))),
          withPrev({ Section: 'Total COGS', Item: '', Amount: pl.cogs.total }, P?.cogs.total),
          withPrev({ Section: 'Gross Profit', Item: '', Amount: pl.grossProfit }, P?.grossProfit),
          ...pl.opex.items.map(i => withPrev({ Section: 'Operating Expenses', Item: i.name, Amount: i.amount }, pv(m, i))),
          withPrev({ Section: 'Total OpEx', Item: '', Amount: pl.opex.total }, P?.opex.total),
          withPrev({ Section: 'Operating Profit', Item: '', Amount: pl.operatingProfit }, P?.operatingProfit),
          withPrev({ Section: 'Other Income', Item: '', Amount: pl.otherIncome }, P?.otherIncome),
          withPrev({ Section: 'Net Profit', Item: '', Amount: pl.netProfit }, P?.netProfit),
        ],
        name: 'profit-loss',
      };
    }
    case 'bs': {
      const m = prev?.bsMap;
      const sec = (label, g) => g.items.map(i => withPrev({ Section: label, Item: i.name, Amount: i.amount }, pv(m, i)));
      return {
        rows: [
          ...sec('Current Assets', bs.assets.current),
          withPrev({ Section: 'Total Current Assets', Item: '', Amount: bs.assets.current.total }, prev?.bs.assets.current.total),
          ...sec('Fixed Assets', bs.assets.fixed),
          withPrev({ Section: 'Total Fixed Assets', Item: '', Amount: bs.assets.fixed.total }, prev?.bs.assets.fixed.total),
          withPrev({ Section: 'TOTAL ASSETS', Item: '', Amount: bs.assets.total }, prev?.bs.assets.total),
          ...sec('Current Liabilities', bs.liabilities.current),
          withPrev({ Section: 'Total Current Liabilities', Item: '', Amount: bs.liabilities.current.total }, prev?.bs.liabilities.current.total),
          ...sec('Long-term Liabilities', bs.liabilities.longterm),
          withPrev({ Section: 'Total Long-term Liabilities', Item: '', Amount: bs.liabilities.longterm.total }, prev?.bs.liabilities.longterm.total),
          ...sec('Equity', bs.equity),
          withPrev({ Section: 'Total Equity', Item: '', Amount: bs.equity.total }, prev?.bs.equity.total),
          withPrev({ Section: 'TOTAL LIABILITIES & EQUITY', Item: '', Amount: bs.liabilities.total + bs.equity.total },
            prev ? prev.bs.liabilities.total + prev.bs.equity.total : undefined),
        ],
        name: 'balance-sheet',
      };
    }
    // Exports the same per-account cash movement the Cash Flow tab renders —
    // the screen and the CSV must not be built from different figures.
    case 'cf': return {
      rows: [
        ...cf.accounts.map(a => withPrev({
          Account_Code: a.code, Account: a.name,
          Cash_In: a.cashIn, Cash_Out: a.cashOut, Net_Movement: a.net,
        }, prev?.cfMap?.get(a.id) ?? 0)),
        withPrev({ Account_Code: '', Account: 'TOTAL', Cash_In: cf.totalIn, Cash_Out: cf.totalOut, Net_Movement: cf.netChange }, prev?.cf.netChange),
      ],
      name: 'cash-movement',
    };
    case 'tb': return {
      rows: tb.rows.map(r => ({ Account_Code: r.code, Account: r.account, Debit: r.debit || 0, Credit: r.credit || 0 })),
      name: 'trial-balance',
    };
    case 'ar': return {
      rows: arAging.map(r => ({ Customer: r.party, Not_due: r.notDue, '1_30_days': r.d1, '31_60_days': r.d31, '61_90_days': r.d61, Over_90_days: r.d90, Total: agingTotal(r) })),
      name: 'ar-aging',
    };
    case 'ff': return ff ? {
      rows: [
        ...(ff.sources || []).map(x => ({ Section: 'Sources of funds', Item: x.name, Amount: x.value })),
        { Section: 'Total sources', Item: '', Amount: ff.totalSources },
        ...(ff.applications || []).map(x => ({ Section: 'Applications of funds', Item: x.name, Amount: x.value })),
        { Section: 'Total applications', Item: '', Amount: ff.totalApplications },
        ...(ff.workingCapital?.assets || []).map(x => ({ Section: 'Change in current assets', Item: x.name, Amount: x.change })),
        ...(ff.workingCapital?.liabilities || []).map(x => ({ Section: 'Change in current liabilities', Item: x.name, Amount: x.change })),
        { Section: 'Net change in working capital', Item: '', Amount: ff.workingCapital?.netIncrease },
      ],
      name: 'funds-flow',
    } : null;
    case 'ap': return {
      rows: apAging.map(r => ({ Supplier: r.party, Not_due: r.notDue, '1_30_days': r.d1, '31_60_days': r.d31, '61_90_days': r.d61, Over_90_days: r.d90, Total: agingTotal(r) })),
      name: 'ap-aging',
    };
    default: return null;
  }
}

const fmt = (n, showSign=false) => {
  const v = parseFloat(n||0);
  const abs = Math.abs(v);
  let str = abs >= 10000000 ? `₹${(abs/10000000).toFixed(2)} Cr`
          : abs >= 100000   ? `₹${(abs/100000).toFixed(2)} L`
          : abs >= 1000     ? `₹${(abs/1000).toFixed(0)}K`
          : `₹${abs.toFixed(0)}`;
  if (v < 0) str = showSign ? `(${str})` : `-${str}`;
  return str;
};

const fmtFull = (n) => {
  const v = parseFloat(n||0);
  const sign = v < 0 ? '-' : '';
  return `${sign}₹${Math.abs(v).toLocaleString('en-IN', {minimumFractionDigits:0})}`;
};

/** Change vs the comparison period. `invert` for costs, where up is bad. */
const Delta = ({ cur, prev, invert = false }) => {
  if (prev == null) return null;
  if (!prev) return <span className="rpt-delta flat">{cur ? 'new' : '—'}</span>;
  const pct = ((cur - prev) / Math.abs(prev)) * 100;
  if (Math.abs(pct) < 0.5) return <span className="rpt-delta flat">flat</span>;
  const good = invert ? pct < 0 : pct > 0;
  return <span className={`rpt-delta ${good ? 'good' : 'bad'}`}>{pct > 0 ? '+' : '−'}{Math.abs(pct).toFixed(0)}%</span>;
};

const REPORT_TABS = [
  { id:'pl',      label:'Profit & Loss',   icon: TrendingUp   },
  { id:'bs',      label:'Balance Sheet',   icon: Scale        },
  { id:'cf',      label:'Cash Flow',       icon: Activity     },
  { id:'tb',      label:'Trial Balance',   icon: BarChart2    },
  { id:'ar',      label:'AR Aging',        icon: FileText     },
  { id:'ap',      label:'AP Aging',        icon: IndianRupee   },
  // Moved here from Accounting Engine (1 Dec 26): it is a financial statement.
  { id:'ff',      label:'Funds Flow',      icon: Shuffle      },
];
const TAB_IDS = REPORT_TABS.map(t => t.id);

// Which reports each control actually changes — said on screen, not implied.
const FILTERABLE = new Set(['pl', 'cf']);        // ledger lines carry cost centre / project
const COMPARABLE = new Set(['pl', 'bs', 'cf']);

// ── Collapsible section ───────────────────────────────────────────────────────
const Section = ({ title, total, prevTotal, children, defaultOpen=true, accent='#6366f1', invert=false }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rpt-section">
      <div className="rpt-section-hd" onClick={() => setOpen(o=>!o)}
        style={{ borderLeftColor: accent }}>
        <div className="rpt-section-title-wrap">
          {open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
          <span className="rpt-section-title">{title}</span>
        </div>
        <span className="rpt-section-total" style={{ color: accent }}>
          {prevTotal !== undefined && (
            <span className="rpt-prev-val">{fmtFull(prevTotal)}</span>
          )}
          {fmtFull(total)}
          {prevTotal !== undefined && <Delta cur={Math.abs(total)} prev={Math.abs(prevTotal)} invert={invert}/>}
        </span>
      </div>
      {open && <div className="rpt-section-body">{children}</div>}
    </div>
  );
};

/** One statement line. `onOpen` makes it a link to the account's ledger. */
const LineRow = ({ label, value, prev, indent=0, bold=false, total=false, negative=false, invert=false, onOpen }) => (
  <div className={`rpt-line ${bold?'rpt-line-bold':''} ${total?'rpt-line-total':''} ${onOpen?'rpt-line-link':''}`}
    style={{ paddingLeft: `${16 + indent*20}px` }}
    {...(onOpen ? {
      role: 'link', tabIndex: 0, title: 'Open this account in the General Ledger',
      onClick: onOpen, onKeyDown: (e) => { if (e.key === 'Enter') onOpen(); },
    } : {})}>
    <span className="rpt-line-label">{label}{onOpen && <ExternalLink size={11} className="rpt-line-ico"/>}</span>
    <span className="rpt-line-vals">
      {prev !== undefined && <span className="rpt-prev-val">{fmtFull(prev)}</span>}
      <span className={`rpt-line-val ${negative||parseFloat(value)<0?'rpt-neg':''}`}>
        {fmtFull(value)}
      </span>
      {prev !== undefined && <Delta cur={Math.abs(value)} prev={Math.abs(prev)} invert={invert}/>}
    </span>
  </div>
);

// ── API → view-model adapters ────────────────────────────────────────────────
// Every figure maps from the real Accounting Engine responses. They return
// zeroed structures when there is no data and never invent a figure;
// `hasData` lets the UI say so explicitly rather than present zeros as a
// finished report. Items keep the account `id` so a line opens its ledger.
const num = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const groupOf = (rows, nameKey, amountKey) => {
  const items = (rows || [])
    .map(r => ({ id: r.id ?? null, code: r.account_code ?? r.code ?? '', name: r[nameKey] ?? r.account_name ?? '—', amount: num(r[amountKey]) }))
    .filter(i => i.amount !== 0);
  return { items, total: items.reduce((s, i) => s + i.amount, 0) };
};
const itemMap = (...groups) => {
  const m = new Map();
  groups.forEach(g => g.items.forEach(i => m.set(i.id ?? i.name, i.amount)));
  return m;
};

const EMPTY_PL = {
  revenue: { total: 0, items: [] }, cogs: { total: 0, items: [] },
  opex: { total: 0, items: [] }, grossProfit: 0, operatingProfit: 0,
  otherIncome: 0, netProfit: 0, hasData: false,
};

// Source: GET /finance/accounting/profit-loss (GL, company-scoped).
// The chart of accounts only models the `cogs` and `other` sub-types, so there
// is no ledger basis for an interest/tax/depreciation split — the page does
// not claim EBITDA, Interest Expense or Tax Provision lines it cannot derive.
export function adaptPL(d) {
  if (!d) return EMPTY_PL;
  const revenue = groupOf((d.revenue_accounts || []).filter(a => a.sub_type !== 'other'), 'account_name', 'net_amount');
  const cogs = groupOf(d.cogs_accounts || [], 'account_name', 'net_amount');
  const opex = groupOf(d.operating_expenses || [], 'account_name', 'net_amount');
  return {
    revenue: { items: revenue.items, total: num(d.total_revenue) || revenue.total },
    cogs:    { items: cogs.items,    total: num(d.cogs)          || cogs.total },
    opex:    { items: opex.items,    total: num(d.total_opex)    || opex.total },
    grossProfit:     num(d.gross_profit),
    operatingProfit: num(d.operating_profit),
    otherIncome:     num(d.other_income),
    netProfit:       num(d.net_profit),
    hasData: revenue.items.length + cogs.items.length + opex.items.length > 0 || num(d.other_income) !== 0,
  };
}

const EMPTY_BS = {
  assets: { current: { total: 0, items: [] }, fixed: { total: 0, items: [] }, total: 0 },
  liabilities: { current: { total: 0, items: [] }, longterm: { total: 0, items: [] }, total: 0 },
  equity: { total: 0, items: [] }, balanced: true, hasData: false,
};

// Source: GET /finance/accounting/balance-sheet (GL, company-scoped).
export function adaptBS(d) {
  if (!d) return EMPTY_BS;
  const cur  = groupOf(d.current_assets, 'name', 'balance');
  const fix  = groupOf(d.fixed_assets, 'name', 'balance');
  const cl   = groupOf(d.current_liabilities, 'name', 'balance');
  const ltl  = groupOf(d.long_term_liabilities, 'name', 'balance');
  const eq   = groupOf(d.equity_accounts, 'name', 'balance');
  const retained = num(d.retained_earnings);
  const cye = num(d.current_year_earnings);
  // Total Equity includes this FY's profit; leaving that line out made the
  // listed equity lines add up to a different number than the total shown.
  const equityItems = [
    ...eq.items,
    ...(retained !== 0 ? [{ id: null, name: 'Retained Earnings (prior years)', amount: retained }] : []),
    ...(cye !== 0 ? [{ id: null, name: 'Current year profit / (loss)', amount: cye }] : []),
  ];
  return {
    assets: {
      current: { items: cur.items, total: num(d.total_current_assets) },
      fixed:   { items: fix.items, total: num(d.total_fixed_assets) },
      total:   num(d.total_assets),
    },
    liabilities: {
      current:  { items: cl.items,  total: num(d.total_current_liabilities) },
      longterm: { items: ltl.items, total: num(d.total_long_term_liabilities) },
      total:    num(d.total_current_liabilities) + num(d.total_long_term_liabilities),
    },
    equity: { items: equityItems, total: num(d.total_equity) },
    balanced: d.balanced !== false,
    hasData: cur.items.length + fix.items.length + cl.items.length + ltl.items.length + equityItems.length > 0,
  };
}

// Source: GET /finance/reports/cash-flow — posted GL movement on the cash and
// bank accounts, per account. It does NOT classify activity into operating /
// investing / financing; a classified statement needs the accounts tagged first.
export function adaptCF(d) {
  const rows = (d?.accounts || []).map(a => ({
    id: a.account_id ?? null, code: a.account_code, name: a.account_name,
    cashIn: num(a.cash_in), cashOut: num(a.cash_out), net: num(a.net_movement),
  }));
  return {
    accounts: rows,
    totalIn:  num(d?.total_cash_in),
    totalOut: num(d?.total_cash_out),
    netChange: num(d?.net_change),
    hasData: rows.length > 0,
  };
}

// Source: GET /finance/accounting/trial-balance — closing DR/CR per account.
export function adaptTB(d) {
  const byType = d?.accounts_by_type || {};
  const rows = Object.values(byType).flat().map(a => ({
    id: a.id, code: a.account_code, account: a.account_name, type: a.account_type,
    debit: num(a.closing_dr), credit: num(a.closing_cr),
  })).filter(r => r.debit !== 0 || r.credit !== 0);
  rows.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  return {
    rows,
    debitTotal:  num(d?.grand_total_closing_debit),
    creditTotal: num(d?.grand_total_closing_credit),
    balanced: d?.balanced !== false,
    hasData: rows.length > 0,
  };
}

// AR: invoice-level rows from /finance/customer-outstanding, grouped per
// customer; the invoices are kept so a customer row can list them.
// Buckets are days PAST DUE: not due, 1–30, 31–60, 61–90, over 90. (The old
// table put "1–30 overdue" under a "31–60 days" heading, and so on down.)
export function adaptAR(d) {
  const map = {};
  (d?.rows || []).forEach(row => {
    const k = row.customer_name ?? 'Unknown';
    if (!map[k]) map[k] = { party: k, notDue: 0, d1: 0, d31: 0, d61: 0, d90: 0, invoices: [] };
    const b = num(row.balance);
    const key = { current: 'notDue', '1-30': 'd1', '31-60': 'd31', '61-90': 'd61' }[row.ageing_bucket] || 'd90';
    map[k][key] += b;
    map[k].invoices.push({
      id: row.id, number: row.invoice_number, date: row.invoice_date, due: row.due_date,
      balance: b, days: parseInt(row.ageing_days, 10) || 0,
    });
  });
  return Object.values(map).sort((a, b) => agingTotal(b) - agingTotal(a));
}

// AP: supplier-level rows from /finance/supplier-outstanding.
export function adaptAP(d) {
  return (d?.rows || []).map(row => ({
    party:  row.supplier_name ?? 'Unknown',
    notDue: num(row.not_yet_due),
    d1:     num(row.due_1_30),
    d31:    num(row.due_31_60),
    d61:    num(row.due_61_90),
    d90:    num(row.due_90plus),
  }));
}

const EMPTY_DIMS = { cost_center_id: '', department: '', project_id: '' };

// ── Main ──────────────────────────────────────────────────────────────────────
export default function FinancialReports() {
  const { fyParams } = useFY();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const fyMountRef = useRef(null);
  const reqRef = useRef(0);

  // The open tab lives in the URL (?tab=) so a report can be linked and
  // survives a refresh, like the Finance Dashboard.
  const urlTab = sp.get('tab');
  const activeTab = TAB_IDS.includes(urlTab) ? urlTab : 'pl';
  const setActiveTab = (id) => setSp(prev => { const n = new URLSearchParams(prev); n.set('tab', id); return n; }, { replace: true });

  const [loading,    setLoading]    = useState(false);
  const [data,       setData]       = useState({});
  const [period,     setPeriod]     = useState('month'); // month|quarter|year|custom
  const [dateRange,  setDateRange]  = useState(() => rangeFor('month'));
  const [compareMode, setCompareMode] = useState(false);
  const [dims,       setDims]       = useState(EMPTY_DIMS);
  const [filterOpts, setFilterOpts] = useState(null);
  const [partyQ,     setPartyQ]     = useState('');
  const [openParty,  setOpenParty]  = useState(null);

  const rangeInvalid = !dateRange.start || !dateRange.end || dateRange.start > dateRange.end;
  const prevRange = useMemo(
    () => (rangeInvalid ? null : prevRangeOf(period, dateRange.start, dateRange.end)),
    [period, dateRange.start, dateRange.end, rangeInvalid]);
  const dimParams = useMemo(() => Object.fromEntries(Object.entries(dims).filter(([, v]) => v)), [dims]);
  const dimsActive = Object.keys(dimParams).length > 0;

  useEffect(() => {
    api.get('/finance/dashboard/filters').then(r => setFilterOpts(r.data)).catch(() => setFilterOpts(null));
  }, []);

  // P&L, balance sheet and trial balance come from the Accounting Engine
  // (/finance/accounting/*), company-scoped, reading the posted GL. Ageing
  // reloads with the period too — it used to load once per visit and ignore
  // the date and Refresh.
  const load = useCallback(async () => {
    if (rangeInvalid) return;
    const id = ++reqRef.current;
    setLoading(true);
    const cmp = compareMode && prevRange;
    const [pl, bs, cf, tb, ar, ap, bsPrev, cfPrev, ff] = await Promise.allSettled([
      api.get('/finance/accounting/profit-loss', { params: {
        period_from: dateRange.start, period_to: dateRange.end, ...dimParams,
        ...(cmp ? { compare_from: prevRange.start, compare_to: prevRange.end } : {}),
      } }),
      api.get('/finance/accounting/balance-sheet', { params: { as_of_date: dateRange.end } }),
      api.get('/finance/reports/cash-flow',        { params: { start_date: dateRange.start, end_date: dateRange.end, ...dimParams } }),
      api.get('/finance/accounting/trial-balance', { params: { date_from: dateRange.start, date_to: dateRange.end } }),
      api.get('/finance/customer-outstanding',     { params: { as_of_date: dateRange.end } }),
      api.get('/finance/supplier-outstanding',     { params: { as_of_date: dateRange.end } }),
      cmp ? api.get('/finance/accounting/balance-sheet', { params: { as_of_date: prevRange.end } }) : Promise.resolve(null),
      cmp ? api.get('/finance/reports/cash-flow', { params: { start_date: prevRange.start, end_date: prevRange.end, ...dimParams } }) : Promise.resolve(null),
      api.get('/statements/funds-flow', { params: { from_date: dateRange.start, to_date: dateRange.end } }),
    ]);
    if (id !== reqRef.current) return;   // a newer request superseded this one
    // A failed request is reported, not silently rendered as zero.
    const errOf = (r) => r.status === 'rejected'
      ? (r.reason?.response?.data?.error || r.reason?.message || 'Request failed')
      : null;
    const val = (r) => (r.status === 'fulfilled' ? r.value?.data ?? null : null);
    setData({
      pl: val(pl), bs: val(bs), cf: val(cf), tb: val(tb), ar: val(ar), ap: val(ap), ff: val(ff),
      plPrev: cmp ? val(pl)?.comparison ?? null : null,
      bsPrev: cmp ? val(bsPrev) : null,
      cfPrev: cmp ? val(cfPrev) : null,
      errors: { pl: errOf(pl), bs: errOf(bs), cf: errOf(cf), tb: errOf(tb), ar: errOf(ar), ap: errOf(ap), ff: errOf(ff) },
    });
    setLoading(false);
  }, [dateRange.start, dateRange.end, rangeInvalid, compareMode, prevRange, dimParams]);

  useEffect(() => { load(); }, [load]);

  // When the global Financial Year CHANGES, snap the report period to that FY
  // (to date, for the running FY). Compared with the last FY seen rather than
  // a one-shot "first render" flag: StrictMode runs effects twice on mount,
  // which spent the flag and replaced the default prior-month view with the
  // whole FY, ending in the future.
  useEffect(() => {
    const key = `${fyParams.fyStart}|${fyParams.fyEnd}`;
    if (fyMountRef.current === key) return;
    const first = fyMountRef.current === null;
    fyMountRef.current = key;
    if (first) return;
    const today = ymd(new Date());
    setPeriod('year');
    setDateRange({ start: fyParams.fyStart, end: fyParams.fyEnd > today ? today : fyParams.fyEnd });
  }, [fyParams.fyStart, fyParams.fyEnd]);

  const handlePeriodChange = (p) => {
    setPeriod(p);
    const r = rangeFor(p);
    if (r) setDateRange(r);
  };

  const setDim = (k, v) => setDims(d => ({
    ...d, [k]: v,
    // cost centre and department are two views of one dimension — pick one
    ...(k === 'cost_center_id' && v ? { department: '' } : {}),
    ...(k === 'department' && v ? { cost_center_id: '' } : {}),
  }));

  // ── Links to the pages behind the figures ────────────────────────────────
  // A report is computed, not typed: the way to change a figure is to change
  // the journal, invoice or bill behind it, so every line leads there.
  const openLedger = (accountId, from = dateRange.start, to = dateRange.end) => {
    if (!accountId) return;
    navigate(`/FinanceAccounting?tab=ledger&gl=${encodeURIComponent(accountId)}&from=${from}&to=${to}`);
  };
  const balanceLedger = (accountId) => openLedger(accountId, fyStartOf(dateRange.end), dateRange.end);
  const openInvoices = (q) => navigate(`/InvoicesNew${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  const openBills    = (q) => navigate(`/SupplierBills${q ? `?q=${encodeURIComponent(q)}` : ''}`);

  // ── Live report data ────────────────────────────────────────────────────
  const pl = adaptPL(data.pl);
  const bs = adaptBS(data.bs);
  const cf = adaptCF(data.cf);
  const tb = adaptTB(data.tb);
  const trialBalance  = tb.rows;
  const ff = data.ff || null;

  const pq = partyQ.trim().toLowerCase();
  const byParty = (rows) => (pq ? rows.filter(r => r.party.toLowerCase().includes(pq)) : rows);
  const arAging = byParty(adaptAR(data.ar));
  const apAging = byParty(adaptAP(data.ap));

  // Comparison view-models (null when Compare is off or unavailable).
  const prev = compareMode && data.plPrev !== undefined ? (() => {
    const ppl = data.plPrev ? adaptPL(data.plPrev) : null;
    const pbs = data.bsPrev ? adaptBS(data.bsPrev) : null;
    const pcf = data.cfPrev ? adaptCF(data.cfPrev) : null;
    if (!ppl && !pbs && !pcf) return null;
    return {
      pl: ppl || EMPTY_PL, bs: pbs || EMPTY_BS, cf: pcf || adaptCF(null),
      plMap: ppl ? itemMap(ppl.revenue, ppl.cogs, ppl.opex) : new Map(),
      bsMap: pbs ? itemMap(pbs.assets.current, pbs.assets.fixed, pbs.liabilities.current, pbs.liabilities.longterm, pbs.equity) : new Map(),
      cfMap: new Map((pcf?.accounts || []).map(a => [a.id, a.net])),
    };
  })() : null;
  const showPrev = !!prev && COMPARABLE.has(activeTab);
  const pPL = (item) => (showPrev ? prev.plMap.get(item.id ?? item.name) ?? 0 : undefined);
  const pBS = (item) => (showPrev ? prev.bsMap.get(item.id ?? item.name) ?? 0 : undefined);
  const pv  = (v) => (showPrev ? v : undefined);

  const errors   = data.errors || {};
  const tabError = errors[activeTab] || null;
  const tabHasData = {
    pl: pl.hasData, bs: bs.hasData, cf: cf.hasData, tb: tb.hasData,
    ar: arAging.length > 0, ap: apAging.length > 0,
    ff: !!ff && ((ff.sources || []).length + (ff.applications || []).length > 0 || Math.abs(ff.workingCapital?.netIncrease || 0) > 0),
  }[activeTab];

  const plChartData = [
    { name:'Revenue',    value: pl.revenue.total, fill:'#6366f1' },
    { name:'COGS',       value: pl.cogs.total,    fill:'#ef4444' },
    { name:'OpEx',       value: pl.opex.total,    fill:'#7c5cf0' },
    { name:'Net Profit', value: pl.netProfit,     fill:'#10b981' },
  ];

  const cfChartData = cf.accounts.map(a => ({
    name: a.name, value: a.net, fill: a.net >= 0 ? '#10b981' : '#ef4444',
  }));

  // A ratio with no denominator is N/A, never a hardcoded reassuring number.
  const ratio = (n, d, digits = 2) => (d > 0 ? (n / d).toFixed(digits) : null);
  const pctOf = (n, d, digits = 1) => (d > 0 ? ((n / d) * 100).toFixed(digits) : null);
  const profitMargin = pctOf(pl.netProfit,   pl.revenue.total);
  const grossMargin  = pctOf(pl.grossProfit, pl.revenue.total);
  const currentRatio = ratio(bs.assets.current.total, bs.liabilities.current.total);
  const debtToEquity = ratio(bs.liabilities.total,    bs.equity.total);

  const kp = prev?.pl;   // KPI comparison (P&L figures)
  const fcc = filterOpts?.cost_centers || [];
  const fdepts = filterOpts?.departments || [];
  const fprojects = filterOpts?.projects || [];

  const agingTable = (rows, side) => {
    const isAR = side === 'ar';
    const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
    const buckets = [
      { label: 'Not yet due', k: 'notDue', color: '#10b981' },
      { label: '1–30 days',   k: 'd1',     color: '#7c5cf0' },
      { label: '31–60 days',  k: 'd31',    color: '#ef4444' },
      { label: '61–90 days',  k: 'd61',    color: '#b91c1c' },
      { label: '> 90 days',   k: 'd90',    color: '#7f1d1d' },
    ];
    return (
      <div className="rpt-report-wrap rpt-report-wide">
        <div className="rpt-report-hd">
          <h3>{isAR ? 'Accounts Receivable' : 'Accounts Payable'} — Aging Report</h3>
          <span className="rpt-report-period">
            Days past due, as of {fmtD(dateRange.end)}
          </span>
        </div>
        <div className="rpt-aging-tools no-print">
          <label className="rpt-search">
            <Search size={13}/>
            <input value={partyQ} onChange={e => setPartyQ(e.target.value)}
              placeholder={isAR ? 'Filter customers…' : 'Filter suppliers…'} aria-label={isAR ? 'Filter customers' : 'Filter suppliers'}/>
            {partyQ && <button type="button" aria-label="Clear filter" onClick={() => setPartyQ('')}><X size={12}/></button>}
          </label>
          <button className="rpt-link-btn" onClick={() => navigate(isAR ? '/CustomerOutstanding' : '/SupplierOutstanding')}>
            {isAR ? 'Customer Outstanding' : 'Supplier Outstanding'} <ExternalLink size={11}/>
          </button>
          <button className="rpt-link-btn" onClick={() => (isAR ? openInvoices() : openBills())}>
            {isAR ? 'All invoices' : 'All bills'} <ExternalLink size={11}/>
          </button>
          <button className="rpt-link-btn" onClick={() => navigate(isAR ? '/ReceivablesPage' : '/PayablesPage')}>
            {isAR ? 'Receivables' : 'Payables'} <ExternalLink size={11}/>
          </button>
        </div>
        <div className="rpt-aging-summary">
          {buckets.map(b => (
            <div key={b.k} className="rpt-aging-bucket" style={{ borderTopColor: b.color }}>
              <span className="rpt-aging-label">{b.label}</span>
              <span className="rpt-aging-val" style={{ color: b.color }}>{fmtFull(sum(b.k))}</span>
            </div>
          ))}
        </div>
        <table className="rpt-aging-table">
          <thead>
            <tr>
              <th>{isAR ? 'Customer' : 'Supplier'}</th>
              {buckets.map(b => <th key={b.k} className="rpt-th-r">{b.label}</th>)}
              <th className="rpt-th-r">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const expanded = isAR && openParty === row.party;
              return [
                <tr key={row.party} className="rpt-tb-row rpt-row-link" tabIndex={0}
                  title={isAR ? 'Show this customer\'s open invoices' : 'Open this supplier\'s bills'}
                  onClick={() => (isAR ? setOpenParty(expanded ? null : row.party) : openBills(row.party))}
                  onKeyDown={e => { if (e.key === 'Enter') (isAR ? setOpenParty(expanded ? null : row.party) : openBills(row.party)); }}>
                  <td>
                    {isAR && (expanded ? <ChevronDown size={12}/> : <ChevronRight size={12}/>)} {row.party}
                  </td>
                  <td className="rpt-td-r green">{row.notDue ? fmtFull(row.notDue) : '—'}</td>
                  <td className="rpt-td-r amber">{row.d1 ? fmtFull(row.d1) : '—'}</td>
                  <td className="rpt-td-r red">{row.d31 ? fmtFull(row.d31) : '—'}</td>
                  <td className="rpt-td-r red">{row.d61 ? fmtFull(row.d61) : '—'}</td>
                  <td className="rpt-td-r darkred">{row.d90 ? fmtFull(row.d90) : '—'}</td>
                  <td className="rpt-td-r rpt-td-bold">{fmtFull(agingTotal(row))}</td>
                </tr>,
                expanded && (
                  <tr key={`${row.party}-inv`} className="rpt-inv-row">
                    <td colSpan={7}>
                      <table className="rpt-inv-table">
                        <thead><tr><th>Invoice</th><th>Date</th><th>Due</th><th className="rpt-th-r">Days overdue</th><th className="rpt-th-r">Balance</th><th/></tr></thead>
                        <tbody>
                          {row.invoices.map(inv => (
                            <tr key={inv.id}>
                              <td>{inv.number}</td>
                              <td>{fmtD(inv.date)}</td>
                              <td>{fmtD(inv.due)}</td>
                              <td className="rpt-td-r">{inv.days > 0 ? inv.days : 'not due'}</td>
                              <td className="rpt-td-r">{fmtFull(inv.balance)}</td>
                              <td className="rpt-td-r">
                                <button className="rpt-link-btn" onClick={() => openInvoices(inv.number)}>Open <ExternalLink size={11}/></button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                ),
              ];
            })}
          </tbody>
          <tfoot>
            <tr className="rpt-tb-totals">
              <td>TOTAL</td>
              {buckets.map(b => <td key={b.k} className="rpt-td-r">{fmtFull(sum(b.k))}</td>)}
              <td className="rpt-td-r rpt-td-bold">{fmtFull(rows.reduce((s, r) => s + agingTotal(r), 0))}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    );
  };

  return (
    <PageShell dock={
      <PageHero
        icon={BarChart3}
        eyebrow="Finance"
        title="Financial Reports"
      />
    }>

      {/* Header */}
      <div className="rpt-header">
        <div>
          <p className="rpt-sub">
            {fmtD(dateRange.start)}{' — '}{fmtD(dateRange.end)}
            {showPrev && prevRange && <> · compared with {fmtD(prevRange.start)} — {fmtD(prevRange.end)}</>}
          </p>
        </div>
        <div className="rpt-header-r">
          <FYSelector />
          {/* Period picker */}
          <div className="rpt-period">
            {['month','quarter','year','custom'].map(p=>(
              <button key={p} className={`rpt-period-tab${period===p?' active':''}`}
                onClick={() => handlePeriodChange(p)}>
                {p.charAt(0).toUpperCase()+p.slice(1)}
              </button>
            ))}
          </div>
          {period === 'custom' && (
            <div className="rpt-date-range">
              <input type="date" aria-label="From date" value={dateRange.start} max={dateRange.end || undefined}
                onChange={e=>setDateRange(d=>({...d,start:e.target.value}))}/>
              <span>to</span>
              <input type="date" aria-label="To date" value={dateRange.end} min={dateRange.start || undefined}
                onChange={e=>setDateRange(d=>({...d,end:e.target.value}))}/>
            </div>
          )}
          <button className={`rpt-compare-btn${compareMode?' active':''}`}
            aria-pressed={compareMode}
            onClick={()=>setCompareMode(c=>!c)}
            title={prevRange ? `Compare with ${prevRange.label} (${fmtD(prevRange.start)} — ${fmtD(prevRange.end)})` : 'Compare with the previous period'}>
            <Filter size={13}/> Compare{compareMode && prevRange ? `: ${prevRange.label}` : ''}
          </button>
          <button className="rpt-btn-outline" onClick={() => window.print()}><Printer size={14}/> Print</button>
          <button className="rpt-btn-outline" onClick={() => { const d = buildExportData(activeTab, { pl, bs, cf, tb, arAging, apAging, ff, prev: showPrev ? prev : null }); if (d) exportCSV(d.rows, d.name); }}><Download size={14}/> Export CSV</button>
          <button className="rpt-refresh" onClick={load}>
            <RefreshCw size={14}/> Refresh
          </button>
        </div>
      </div>

      {/* Filters: department / cost centre / project narrow the posted ledger */}
      <div className="rpt-filterbar no-print">
        <Filter size={14} className="rpt-fb-ico"/>
        <label>Department
          <select value={dims.department} onChange={e => setDim('department', e.target.value)}>
            <option value="">All</option>
            {fdepts.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>Cost centre
          <select value={dims.cost_center_id} onChange={e => setDim('cost_center_id', e.target.value)}>
            <option value="">All</option>
            {fcc.map(c => <option key={c.id} value={c.id}>{c.name}{c.department && c.department.trim().toLowerCase() !== String(c.name || '').trim().toLowerCase() ? ` · ${c.department}` : ''}</option>)}
          </select>
        </label>
        <label>Project
          <select value={dims.project_id} onChange={e => setDim('project_id', e.target.value)}>
            <option value="">All</option>
            {fprojects.map(p => <option key={p.id} value={p.id}>{p.project_code ? `${p.project_code} — ` : ''}{p.project_name}</option>)}
          </select>
        </label>
        {dimsActive && (
          <button className="rpt-link-btn" onClick={() => setDims(EMPTY_DIMS)}><X size={12}/> Clear</button>
        )}
        <span className="rpt-fb-note">
          Filters apply to Profit &amp; Loss and Cash Flow (ledger lines carry cost centre and project). Balance Sheet, Trial Balance and ageing are company-wide.
        </span>
      </div>

      {rangeInvalid && (
        <div className="rpt-state rpt-state-error" role="alert">
          <strong>Check the dates.</strong>
          <span>The start date must be on or before the end date.</span>
        </div>
      )}

      {dimsActive && !FILTERABLE.has(activeTab) && (
        <div className="rpt-compare-notice">
          The department / cost centre / project filter does not apply to this report — it shows the whole company.
        </div>
      )}
      {compareMode && !COMPARABLE.has(activeTab) && (
        <div className="rpt-compare-notice">
          Comparison is shown on Profit &amp; Loss, Balance Sheet and Cash Flow.
        </div>
      )}

      {/* Summary KPIs */}
      <div className="rpt-kpis">
        <div className="rpt-kpi">
          <TrendingUp size={16} color="#6366f1"/>
          <div>
            <p className="rpt-kpi-label">Revenue</p>
            <p className="rpt-kpi-val">{fmt(pl.revenue.total)} {kp && <Delta cur={pl.revenue.total} prev={kp.revenue.total}/>}</p>
          </div>
        </div>
        <div className="rpt-kpi">
          <TrendingDown size={16} color="#ef4444"/>
          <div>
            <p className="rpt-kpi-label">Total Expenses</p>
            <p className="rpt-kpi-val">{fmt(pl.cogs.total + pl.opex.total)} {kp && <Delta cur={pl.cogs.total + pl.opex.total} prev={kp.cogs.total + kp.opex.total} invert/>}</p>
          </div>
        </div>
        <div className="rpt-kpi green">
          <IndianRupee size={16} color="#10b981"/>
          <div>
            <p className="rpt-kpi-label">Net Profit</p>
            <p className="rpt-kpi-val">{fmt(pl.netProfit)} {kp && <Delta cur={pl.netProfit} prev={kp.netProfit}/>}</p>
          </div>
        </div>
        <div className="rpt-kpi">
          <BarChart2 size={16} color="#8b5cf6"/>
          <div>
            <p className="rpt-kpi-label">Gross Margin</p>
            <p className="rpt-kpi-val">{grossMargin === null ? <span className="rpt-kpi-na">N/A</span> : `${grossMargin}%`}</p>
          </div>
        </div>
        <div className="rpt-kpi">
          <Activity size={16} color="#3b82f6"/>
          <div>
            <p className="rpt-kpi-label">Net Margin</p>
            <p className="rpt-kpi-val">{profitMargin === null ? <span className="rpt-kpi-na">N/A</span> : `${profitMargin}%`}</p>
          </div>
        </div>
        <div className="rpt-kpi">
          <Scale size={16} color="#7c5cf0"/>
          <div>
            <p className="rpt-kpi-label">Current Ratio</p>
            <p className="rpt-kpi-val">{currentRatio === null ? <span className="rpt-kpi-na">N/A</span> : `${currentRatio}x`}</p>
          </div>
        </div>
        <div className="rpt-kpi">
          <IndianRupee size={16} color="#ef4444"/>
          <div>
            <p className="rpt-kpi-label">Debt / Equity</p>
            <p className="rpt-kpi-val">{debtToEquity === null ? <span className="rpt-kpi-na">N/A</span> : debtToEquity}</p>
          </div>
        </div>
        <div className="rpt-kpi" title={!cf.hasData ? 'No posted movement on any cash or bank account in this period' : 'Net posted movement across cash and bank accounts'}>
          <Activity size={16} color="#10b981"/>
          <div>
            <p className="rpt-kpi-label">Net Cash Movement</p>
            <p className="rpt-kpi-val">
              {cf.hasData ? fmt(cf.netChange) : <span className="rpt-kpi-na">N/A</span>}
            </p>
          </div>
        </div>
      </div>

      {/* Related pages */}
      <div className="rpt-quicklinks no-print">
        <span>Go to:</span>
        <button className="rpt-link-btn" onClick={() => navigate('/FinanceAccounting?tab=journals')}>Journal entries</button>
        <button className="rpt-link-btn" onClick={() => navigate('/FinanceAccounting?tab=coa')}>Chart of accounts</button>
        <button className="rpt-link-btn" onClick={() => navigate('/FinanceAccounting?tab=close')}>Period closing</button>
        <button className="rpt-link-btn" onClick={() => navigate('/FinanceAccounting?tab=cc')}>Cost centres</button>
        <button className="rpt-link-btn" onClick={() => navigate('/FinanceDashboardNew')}>Finance dashboard</button>
        <span className="rpt-ql-hint">Click any account line to open its ledger and the entries behind it.</span>
      </div>

      {/* Report tabs */}
      <div className="rpt-tabs" role="tablist">
        {REPORT_TABS.map(t=>(
          <button key={t.id} role="tab" aria-selected={activeTab===t.id}
            className={`rpt-tab${activeTab===t.id?' active':''}`}
            onClick={()=>setActiveTab(t.id)}>
            <t.icon size={14}/>
            {t.label}
          </button>
        ))}
      </div>

      {loading && <div className="rpt-loading"><div className="rpt-spinner"/><p>Loading report…</p></div>}

      {/* An unavailable report and an empty one are different facts, and neither
          is "zero". Both are stated; the report still renders underneath so the
          period and headings stay visible. */}
      {!loading && tabError && (
        <div className="rpt-state rpt-state-error" role="alert">
          <strong>This report could not be loaded.</strong>
          <span>{tabError}</span>
          <button className="rpt-btn-outline" onClick={load}>
            <RefreshCw size={14}/> Retry
          </button>
        </div>
      )}

      {!loading && !tabError && !rangeInvalid && !tabHasData && (
        <div className="rpt-state rpt-state-empty">
          {activeTab === 'ar' || activeTab === 'ap' ? (
            <>
              <strong>{pq ? 'No party matches the filter.' : `No open ${activeTab === 'ar' ? 'invoices' : 'bills'} as of ${fmtD(dateRange.end)}.`}</strong>
              <span>Ageing counts unpaid {activeTab === 'ar' ? 'invoices' : 'bills'} dated on or before the end date.</span>
            </>
          ) : (
            <>
              <strong>No posted transactions in this period{dimsActive && FILTERABLE.has(activeTab) ? ' for this filter' : ''}.</strong>
              <span>
                Nothing has been posted to the ledger between {fmtD(dateRange.start)} and {fmtD(dateRange.end)}.
                Widen the period, or post entries first.
              </span>
            </>
          )}
        </div>
      )}

      {!loading && !rangeInvalid && (
        <div className="rpt-body">

          {/* ── P&L ────────────────────────────────────────────── */}
          {activeTab === 'pl' && (
            <div className="rpt-two-col">
              <div className="rpt-report-wrap">
                <div className="rpt-report-hd">
                  <h3>Profit & Loss Statement</h3>
                  <span className="rpt-report-period">
                    {fmtD(dateRange.start)} – {fmtD(dateRange.end)}
                    {dimsActive && ' · filtered'}
                  </span>
                </div>
                {showPrev && (
                  <div className="rpt-cmp-head"><span/><span>{prevRange.label}</span><span>This period</span><span>Change</span></div>
                )}

                <Section title="Revenue" total={pl.revenue.total} prevTotal={pv(prev?.pl.revenue.total)} accent="#6366f1">
                  {pl.revenue.items.map((item)=>(
                    <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pPL(item)} indent={1}
                      onOpen={item.id ? () => openLedger(item.id) : undefined}/>
                  ))}
                  <LineRow label="Total Revenue" value={pl.revenue.total} prev={pv(prev?.pl.revenue.total)} bold total/>
                </Section>

                <Section title="Cost of Goods Sold (COGS)" total={-pl.cogs.total} prevTotal={pv(prev && -prev.pl.cogs.total)} accent="#ef4444" invert>
                  {pl.cogs.items.map((item)=>(
                    <LineRow key={item.id ?? item.name} label={item.name} value={-item.amount} prev={showPrev ? -pPL(item) : undefined} indent={1} negative invert
                      onOpen={item.id ? () => openLedger(item.id) : undefined}/>
                  ))}
                  <LineRow label="Total COGS" value={-pl.cogs.total} prev={pv(prev && -prev.pl.cogs.total)} bold total negative invert/>
                </Section>

                <div className="rpt-gross-profit">
                  <span>Gross Profit</span>
                  <div>
                    {grossMargin !== null && (
                      <span className="rpt-margin-badge">{grossMargin}% margin</span>
                    )}
                    {showPrev && <span className="rpt-prev-val">{fmtFull(prev.pl.grossProfit)}</span>}
                    <span className="rpt-gp-val">{fmtFull(pl.grossProfit)}</span>
                    {showPrev && <Delta cur={pl.grossProfit} prev={prev.pl.grossProfit}/>}
                  </div>
                </div>

                <Section title="Operating Expenses" total={-pl.opex.total} prevTotal={pv(prev && -prev.pl.opex.total)} accent="#7c5cf0" invert>
                  {pl.opex.items.map((item)=>(
                    <LineRow key={item.id ?? item.name} label={item.name} value={-item.amount} prev={showPrev ? -pPL(item) : undefined} indent={1} negative invert
                      onOpen={item.id ? () => openLedger(item.id) : undefined}/>
                  ))}
                  <LineRow label="Total OpEx" value={-pl.opex.total} prev={pv(prev && -prev.pl.opex.total)} bold total negative invert/>
                </Section>

                {/* EBITDA, Interest Expense and Tax Provision are not shown:
                    the chart of accounts models only the `cogs` and `other`
                    sub-types, so there is no ledger basis for that split. */}
                <div className="rpt-ebitda">
                  <span>Operating Profit</span>
                  <span>
                    {showPrev && <span className="rpt-prev-val">{fmtFull(prev.pl.operatingProfit)}</span>}
                    {fmtFull(pl.operatingProfit)}
                    {showPrev && <Delta cur={pl.operatingProfit} prev={prev.pl.operatingProfit}/>}
                  </span>
                </div>

                {(pl.otherIncome !== 0 || (showPrev && prev.pl.otherIncome !== 0)) && (
                  <div className="rpt-below-ebitda">
                    <LineRow label="Other Income" value={pl.otherIncome} prev={pv(prev?.pl.otherIncome)}/>
                  </div>
                )}

                <div className="rpt-net-profit">
                  <div>
                    <span>Net Profit / (Loss)</span>
                    {profitMargin !== null && (
                      <span className="rpt-np-margin">{profitMargin}% net margin</span>
                    )}
                    {showPrev && <span className="rpt-np-margin">{prevRange.label}: {fmtFull(prev.pl.netProfit)}</span>}
                  </div>
                  <span className={pl.netProfit >= 0 ? 'rpt-np-pos' : 'rpt-np-neg'}>
                    {fmtFull(pl.netProfit)}
                  </span>
                </div>
              </div>

              <div className="rpt-side">
                <div className="rpt-chart-card">
                  <h4>Revenue & Cost Breakdown</h4>
                  <ResponsiveContainer width="100%" height={200}>
                    <BarChart data={plChartData} margin={{top:5,right:5,left:0,bottom:5}}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0"/>
                      <XAxis dataKey="name" tick={{fontSize:11}}/>
                      <YAxis tickFormatter={v=>fmt(v)} tick={{fontSize:11}}/>
                      <Tooltip formatter={v=>[fmtFull(v),'']}/>
                      <Bar dataKey="value" radius={[4,4,0,0]}>
                        {plChartData.map((d,i)=><Cell key={i} fill={d.fill}/>)}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <div className="rpt-ratios-card">
                  <h4>Key Metrics</h4>
                  {(() => {
                    const opMargin    = pctOf(pl.operatingProfit, pl.revenue.total);
                    const expenseRatio = pctOf(pl.cogs.total + pl.opex.total, pl.revenue.total, 0);
                    return [
                      {label:'Gross Margin',     value: grossMargin,   suffix:'%', good: parseFloat(grossMargin) > 30 },
                      {label:'Net Margin',       value: profitMargin,  suffix:'%', good: parseFloat(profitMargin) > 15 },
                      {label:'Operating Margin', value: opMargin,      suffix:'%', good: parseFloat(opMargin) > 10,
                        tooltip:'Operating Profit ÷ Revenue' },
                      {label:'Expense Ratio',    value: expenseRatio,  suffix:'%', good: parseFloat(expenseRatio) < 80,
                        tooltip:'Total Expenses (COGS + OpEx) as % of Revenue' },
                    ];
                  })().map((m,i)=>(
                    <div key={i} className="rpt-metric-row" title={m.tooltip}>
                      <span>{m.label}</span>
                      <span className={m.value === null ? 'rpt-metric-na' : (m.good ? 'rpt-metric-good' : 'rpt-metric-warn')}>
                        {m.value === null ? 'N/A' : `${m.value}${m.suffix ?? ''}`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ── Balance Sheet ───────────────────────────────────── */}
          {activeTab === 'bs' && (
            <div className="rpt-two-col">
              <div className="rpt-report-wrap">
                <div className="rpt-report-hd">
                  <h3>Balance Sheet</h3>
                  <span className="rpt-report-period">
                    As of {fmtD(dateRange.end)}{showPrev && ` · vs ${fmtD(prevRange.end)}`}
                  </span>
                </div>

                <div className="rpt-bs-columns">
                  {/* Assets */}
                  <div className="rpt-bs-col">
                    <div className="rpt-bs-heading" style={{color:'#3b82f6'}}>ASSETS</div>
                    <Section title="Current Assets" total={bs.assets.current.total} prevTotal={pv(prev?.bs.assets.current.total)} accent="#3b82f6">
                      {bs.assets.current.items.map((item)=>(
                        <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pBS(item)} indent={1}
                          onOpen={item.id ? () => balanceLedger(item.id) : undefined}/>
                      ))}
                      <LineRow label="Total Current Assets" value={bs.assets.current.total} prev={pv(prev?.bs.assets.current.total)} bold total/>
                    </Section>
                    <Section title="Fixed Assets" total={bs.assets.fixed.total} prevTotal={pv(prev?.bs.assets.fixed.total)} accent="#6366f1">
                      {bs.assets.fixed.items.map((item)=>(
                        <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pBS(item)} indent={1}
                          onOpen={item.id ? () => balanceLedger(item.id) : undefined}/>
                      ))}
                      <LineRow label="Total Fixed Assets" value={bs.assets.fixed.total} prev={pv(prev?.bs.assets.fixed.total)} bold total/>
                    </Section>
                    <div className="rpt-bs-grand-total" style={{borderColor:'#3b82f6'}}>
                      <span>TOTAL ASSETS</span>
                      <span>{showPrev && <span className="rpt-prev-val">{fmtFull(prev.bs.assets.total)}</span>}{fmtFull(bs.assets.total)}</span>
                    </div>
                  </div>

                  {/* Liabilities + Equity */}
                  <div className="rpt-bs-col">
                    <div className="rpt-bs-heading" style={{color:'#ef4444'}}>LIABILITIES & EQUITY</div>
                    <Section title="Current Liabilities" total={bs.liabilities.current.total} prevTotal={pv(prev?.bs.liabilities.current.total)} accent="#ef4444" invert>
                      {bs.liabilities.current.items.map((item)=>(
                        <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pBS(item)} indent={1} invert
                          onOpen={item.id ? () => balanceLedger(item.id) : undefined}/>
                      ))}
                      <LineRow label="Total Current Liabilities" value={bs.liabilities.current.total} prev={pv(prev?.bs.liabilities.current.total)} bold total invert/>
                    </Section>
                    <Section title="Long-term Liabilities" total={bs.liabilities.longterm.total} prevTotal={pv(prev?.bs.liabilities.longterm.total)} accent="#7c5cf0" invert>
                      {bs.liabilities.longterm.items.map((item)=>(
                        <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pBS(item)} indent={1} invert
                          onOpen={item.id ? () => balanceLedger(item.id) : undefined}/>
                      ))}
                      <LineRow label="Total Long-term Liabilities" value={bs.liabilities.longterm.total} prev={pv(prev?.bs.liabilities.longterm.total)} bold total invert/>
                    </Section>
                    <Section title="Equity" total={bs.equity.total} prevTotal={pv(prev?.bs.equity.total)} accent="#8b5cf6">
                      {bs.equity.items.map((item)=>(
                        <LineRow key={item.id ?? item.name} label={item.name} value={item.amount} prev={pBS(item)} indent={1}
                          onOpen={item.id ? () => balanceLedger(item.id) : undefined}/>
                      ))}
                      <LineRow label="Total Equity" value={bs.equity.total} prev={pv(prev?.bs.equity.total)} bold total/>
                    </Section>
                    <div className="rpt-bs-grand-total" style={{borderColor:'#ef4444'}}>
                      <span>TOTAL LIABILITIES & EQUITY</span>
                      <span>{showPrev && <span className="rpt-prev-val">{fmtFull(prev.bs.liabilities.total + prev.bs.equity.total)}</span>}{fmtFull(bs.liabilities.total + bs.equity.total)}</span>
                    </div>
                    {/* The API decides this with a rounding tolerance. */}
                    <div className={`rpt-bs-balanced ${bs.balanced ? 'balanced' : 'unbalanced'}`}>
                      {bs.balanced
                        ? '✓ Balance sheet is balanced'
                        : `⚠ Balance sheet does not balance — difference ${fmtFull(Math.abs(bs.assets.total - (bs.liabilities.total + bs.equity.total)))}`}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rpt-side">
                <div className="rpt-chart-card">
                  <h4>Asset Composition</h4>
                  {/* Shares of GROSS assets: a negative (contra) fixed-asset
                      total must not produce a negative bar width. */}
                  {(() => {
                    const c = Math.max(bs.assets.current.total, 0);
                    const f = Math.max(bs.assets.fixed.total, 0);
                    const base = c + f;
                    const cur = base > 0 ? (c / base) * 100 : 0;
                    const fix = base > 0 ? (f / base) * 100 : 0;
                    return (
                      <>
                        <div className="rpt-bs-bar">
                          <div className="rpt-bs-bar-fill" style={{width:`${cur}%`,background:'#3b82f6'}}/>
                          <div className="rpt-bs-bar-fill" style={{width:`${fix}%`,background:'#6366f1'}}/>
                        </div>
                        <div className="rpt-bs-bar-legend">
                          <span><span style={{background:'#3b82f6'}} className="rpt-dot"/>Current {cur.toFixed(0)}%</span>
                          <span><span style={{background:'#6366f1'}} className="rpt-dot"/>Fixed {fix.toFixed(0)}%</span>
                        </div>
                      </>
                    );
                  })()}
                </div>
                <div className="rpt-ratios-card">
                  <h4>Balance Sheet Ratios</h4>
                  {/* Quick Ratio is omitted, not faked: it needs inventory
                      separated from other current assets. */}
                  {[
                    {label:'Current Ratio',  value: currentRatio, suffix:'x', good: parseFloat(currentRatio) >= 2},
                    {label:'Debt-to-Equity', value: debtToEquity, good: parseFloat(debtToEquity) < 1},
                    {label:'Debt-to-Assets', value: ratio(bs.liabilities.total, bs.assets.total), good: parseFloat(ratio(bs.liabilities.total, bs.assets.total)) < 0.6},
                    {label:'Equity Ratio',   value: pctOf(bs.equity.total, bs.assets.total, 0), suffix:'%', good: parseFloat(pctOf(bs.equity.total, bs.assets.total, 0)) >= 40},
                  ].map((m,i)=>(
                    <div key={i} className="rpt-metric-row">
                      <span>{m.label}</span>
                      <span className={m.value === null ? 'rpt-metric-na' : (m.good ? 'rpt-metric-good' : 'rpt-metric-warn')}>
                        {m.value === null ? 'N/A' : `${m.value}${m.suffix ?? ''}`}
                      </span>
                    </div>
                  ))}
                  <div className="rpt-metric-row">
                    <span>Working Capital</span>
                    <span className={bs.assets.current.total - bs.liabilities.current.total >= 0 ? 'rpt-metric-good' : 'rpt-metric-warn'}>
                      {fmt(bs.assets.current.total - bs.liabilities.current.total)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Cash Flow ───────────────────────────────────────── */}
          {activeTab === 'cf' && (
            <div className="rpt-two-col">
              {/* /finance/reports/cash-flow returns posted GL movement per cash
                  and bank account, so that is what is shown, under its real
                  name. A classified statement needs the accounts tagged first. */}
              <div className="rpt-report-wrap">
                <div className="rpt-report-hd">
                  <h3>Cash Movement by Account</h3>
                  <span className="rpt-report-period">Posted general ledger{dimsActive && ' · filtered'}</span>
                </div>

                <Section title="Cash &amp; Bank Accounts" total={cf.netChange} prevTotal={pv(prev?.cf.netChange)} accent="#10b981">
                  {cf.accounts.map((a)=>(
                    <LineRow key={a.id ?? a.code} label={`${a.code} · ${a.name}`} value={a.net} indent={1}
                      prev={showPrev ? prev.cfMap.get(a.id) ?? 0 : undefined}
                      negative={a.net < 0} onOpen={a.id ? () => openLedger(a.id) : undefined}/>
                  ))}
                  <LineRow label="Net Movement" value={cf.netChange} prev={pv(prev?.cf.netChange)} bold total/>
                </Section>

                <div className="rpt-cf-opening">
                  <span>Total Cash In</span>
                  <strong>{fmtFull(cf.totalIn)}</strong>
                </div>

                <div className="rpt-cf-closing">
                  <span>Total Cash Out</span>
                  <strong>{fmtFull(cf.totalOut)}</strong>
                </div>

                <div className="rpt-cf-net">
                  <span>Net Change in Cash</span>
                  <span className={cf.netChange >= 0 ? 'rpt-np-pos' : 'rpt-np-neg'}>
                    {cf.netChange >= 0 ? '+' : ''}{fmtFull(cf.netChange)}
                  </span>
                </div>
                {!cf.hasData && (
                  <p className="rpt-hint no-print">
                    Cash accounts are those with sub-type cash/bank, code 1001…, or linked to a bank account.{' '}
                    <button className="rpt-link-btn" onClick={() => navigate('/BankCash?tab=bank')}>Bank accounts <ExternalLink size={11}/></button>
                  </p>
                )}
              </div>

              <div className="rpt-side">
                <div className="rpt-chart-card">
                  <h4>Net Movement by Account</h4>
                  <ResponsiveContainer width="100%" height={200}>
                    <BarChart data={cfChartData} margin={{top:5,right:5,left:0,bottom:5}}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0"/>
                      <XAxis dataKey="name" tick={{fontSize:11}}/>
                      <YAxis tickFormatter={v=>fmt(v)} tick={{fontSize:11}}/>
                      <Tooltip formatter={v=>[fmtFull(v),'']}/>
                      <Bar dataKey="value" radius={[4,4,0,0]}>
                        {cfChartData.map((d,i)=><Cell key={i} fill={d.fill}/>)}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <div className="rpt-ratios-card">
                  <h4>Cash Summary</h4>
                  {[
                    {label:'Total Cash In',  value: fmt(cf.totalIn),   good: true },
                    {label:'Total Cash Out', value: fmt(cf.totalOut),  good: true },
                    {label:'Net Movement',   value: fmt(cf.netChange), good: cf.netChange >= 0 },
                    {label:'Accounts',       value: String(cf.accounts.length), good: true },
                  ].map((m,i)=>(
                    <div key={i} className="rpt-metric-row">
                      <span>{m.label}</span>
                      <span className={m.good ? 'rpt-metric-good' : 'rpt-metric-warn'}>{m.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ── Trial Balance ───────────────────────────────────── */}
          {activeTab === 'tb' && (
            <div className="rpt-report-wrap rpt-report-wide">
              <div className="rpt-report-hd">
                <h3>Trial Balance</h3>
                <span className="rpt-report-period">
                  Closing balances as of {fmtD(dateRange.end)}
                </span>
              </div>
              <table className="rpt-tb-table">
                <thead>
                  <tr>
                    <th>Account Code</th>
                    <th>Account Name</th>
                    <th className="rpt-th-r">Debit (₹)</th>
                    <th className="rpt-th-r">Credit (₹)</th>
                  </tr>
                </thead>
                <tbody>
                  {trialBalance.map((row)=>(
                    <tr key={row.id ?? row.code} className="rpt-tb-row rpt-row-link" tabIndex={0}
                      title="Open this account in the General Ledger"
                      onClick={() => openLedger(row.id)}
                      onKeyDown={e => { if (e.key === 'Enter') openLedger(row.id); }}>
                      <td className="rpt-tb-code">{row.code}</td>
                      <td>{row.account}</td>
                      <td className="rpt-tb-debit">{row.debit ? fmtFull(row.debit) : '—'}</td>
                      <td className="rpt-tb-credit">{row.credit ? fmtFull(row.credit) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="rpt-tb-totals">
                    <td colSpan={2}>TOTALS</td>
                    <td className="rpt-tb-debit">{fmtFull(tb.debitTotal)}</td>
                    <td className="rpt-tb-credit">{fmtFull(tb.creditTotal)}</td>
                  </tr>
                  <tr className={`rpt-tb-balance ${tb.balanced ? 'balanced' : 'unbalanced'}`}>
                    <td colSpan={4}>
                      {tb.balanced
                        ? `✓ Trial balance is balanced — Total: ${fmtFull(tb.debitTotal)}`
                        : `⚠ Imbalance detected — Difference: ${fmtFull(Math.abs(tb.debitTotal - tb.creditTotal))}`}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}

          {/* ── Funds Flow ──────────────────────────────────────── */}
          {activeTab === 'ff' && ff && (
            <div>
              <div className="rpt-two-col">
                {[['Sources of Funds', ff.sources, ff.totalSources, 'Total sources'],
                  ['Applications of Funds', ff.applications, ff.totalApplications, 'Total applications']].map(([title, items, total, totalLabel]) => (
                  <div key={title} className="rpt-report-wrap">
                    <div className="rpt-report-hd">
                      <h3>{title}</h3>
                      <span className="rpt-report-period">{fmtD(dateRange.start)} – {fmtD(dateRange.end)}</span>
                    </div>
                    <table className="rpt-tb-table">
                      <tbody>
                        {(items || []).length === 0 ? (
                          <tr><td colSpan={2} style={{ color: '#9ca3af' }}>None in this period.</td></tr>
                        ) : items.map((x, i) => (
                          <tr key={i}>
                            <td>{x.name}{x.detail ? <div style={{ fontSize: 11, color: '#9ca3af' }}>{x.detail}</div> : null}</td>
                            <td style={{ textAlign: 'right' }}>{fmtFull(x.value)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr><td><strong>{totalLabel}</strong></td><td style={{ textAlign: 'right' }}><strong>{fmtFull(total)}</strong></td></tr>
                      </tfoot>
                    </table>
                  </div>
                ))}
              </div>
              <div className="rpt-report-wrap" style={{ marginTop: 16 }}>
                <div className="rpt-report-hd">
                  <h3>Change in Working Capital</h3>
                  <span className="rpt-report-period">
                    Funds from operations {fmtFull(ff.fundsFromOperations)} · {ff.reconciliation?.reconciled ? 'Reconciled' : `Difference ${fmtFull(ff.reconciliation?.difference)}`}
                  </span>
                </div>
                <table className="rpt-tb-table">
                  <thead><tr><th>Item</th><th style={{ textAlign: 'right' }}>Change</th></tr></thead>
                  <tbody>
                    {[...(ff.workingCapital?.assets || []).map(x => ({ ...x, side: 'Current asset' })),
                      ...(ff.workingCapital?.liabilities || []).map(x => ({ ...x, side: 'Current liability' }))].map((x, i) => (
                      <tr key={i}><td>{x.name} <span style={{ fontSize: 11, color: '#9ca3af' }}>{x.side}</span></td><td style={{ textAlign: 'right' }}>{fmtFull(x.change)}</td></tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr><td><strong>Net increase in working capital</strong></td><td style={{ textAlign: 'right' }}><strong>{fmtFull(ff.workingCapital?.netIncrease)}</strong></td></tr>
                  </tfoot>
                </table>
                {ff.note && <div style={{ fontSize: 11.5, color: '#9ca3af', padding: '8px 14px' }}>{ff.note}</div>}
              </div>
            </div>
          )}

          {activeTab === 'ar' && agingTable(arAging, 'ar')}
          {activeTab === 'ap' && agingTable(apAging, 'ap')}

        </div>
      )}
    </PageShell>
  );
}
