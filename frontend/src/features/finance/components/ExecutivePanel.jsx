/* Executive view — the Finance Dashboard's "Executive" tab (30 Nov 26).
 *
 * This was the separate CFO Dashboard page (Analytics & AI menu). Most of that
 * page repeated the Finance Dashboard's Overview tab — revenue, net profit,
 * cash, AR, a revenue chart, a cash-flow chart and an alert feed — on different
 * charts, so the two pages could show the same company two ways. It is merged
 * here: the Overview tab owns those figures, and this panel keeps only what the
 * Overview does not have — EBITDA, burn rate and runway, working capital, the
 * P&L bridge, the revenue forecast, the working-capital gauges and the ratio
 * strip. /CFODashboard now redirects to /FinanceDashboardNew?tab=executive.
 *
 * Dropped on purpose: "Cost Structure" (built from expense CLAIMS, so it never
 * matched the ledger-based Expenses figure — the Overview's Expense Breakdown
 * now reads ledger accounts) and "Executive Alerts" (finance alerts live on the
 * Overview; the rest were leave/task/stock items that belong to those modules).
 *
 * `.cfo-root` stays load-bearing: CFODashboard.css scopes every rule under it.
 * `.cfo-embedded` switches its viewport-fit grid to normal flowing rows,
 * because this panel sits inside the Finance Dashboard's own page shell.
 */
import { useState, useEffect, useCallback } from 'react';
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from 'recharts';
import {
  TrendingUp, AlertTriangle, CheckCircle, BarChart2, Info, Scale, Flame, Wallet, Clock,
} from 'lucide-react';
import api from '@/services/api/client';
import { fmt } from '../financeUtils';
import DashCard from '@/components/dashboard/DashCard';
import { DashboardFilterBar, StatBand, Stat } from '@/components/pulse-ui';
import useDashboardFilters from '@/hooks/useDashboardFilters';
import './ExecutivePanel.css';

// ── helpers ──────────────────────────────────────────────────────────────────
const P = '#6B3FDB';
const COLORS = ['#6B3FDB', '#10b981', '#7c5cf0', '#6366f1', '#8b5cf6', '#a78bfa', '#4338ca', '#c084fc'];

/** Headline money — Cr / L, signed. Scale off the MAGNITUDE: comparing a signed
 *  value against 1e7/1e5 leaves every negative unabbreviated, which is how
 *  `₹-3,73,100` ended up in a chip next to `₹2.42 L` (see `money` below). */
const fmtCr = (n) => {
  const v = parseFloat(n || 0);
  const a = Math.abs(v), sign = v < 0 ? '-' : '';
  return a >= 10000000 ? `${sign}₹${(a / 10000000).toFixed(2)} Cr`
       : a >= 100000   ? `${sign}₹${(a / 100000).toFixed(2)} L`
       : `${sign}₹${a.toLocaleString('en-IN')}`;
};

const pct = (a, b) => b ? ((a / b) * 100).toFixed(1) : '0.0';

/**
 * Signed money, abbreviated.
 *
 * `financeUtils.fmt` compares against 1e7/1e5/1e3 and so never abbreviates a
 * NEGATIVE amount — it returned the raw `₹-373100`. That is invisible on a page
 * of positive figures and painfully visible on this one, where outflow, net cash
 * flow and three waterfall columns are all negative: the chips rendered
 * `₹-373100` beside `₹4.7L` and the Y axis printed `₹-500000` beside `₹5.0L`.
 * Abbreviate the MAGNITUDE and carry the sign separately.
 */
const money = (n) => {
  const v = parseFloat(n || 0);
  return `${v < 0 ? '-' : ''}${fmt(Math.abs(v))}`;
};

/** Signed change chip — the house `.exd-delta` shape, scoped to this page. */
const Delta = ({ value, invert = false }) => {
  if (value == null || !isFinite(value)) return null;
  const good = invert ? value <= 0 : value >= 0;
  const flat = Math.abs(value) < 0.05;
  return (
    <span className={`cfo-delta ${flat ? 'is-flat' : good ? 'is-good' : 'is-bad'}`}>
      {flat ? '—' : good ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
      {Math.abs(value).toFixed(1)}%
    </span>
  );
};

/** Empty state that fills its card body rather than padding out a fixed box. */
const Empty = ({ icon: Icon = Info, text }) => (
  <div className="cfo-empty">
    <Icon size={18} />
    <p>{text}</p>
  </div>
);

// ── Gauge component ───────────────────────────────────────────────────────────
const Gauge = ({ value, label, color }) => {
  const pctVal = Math.min(Math.max(value, 0), 100);
  const r = 34, cx = 44, cy = 44;
  const circumference = Math.PI * r;
  const dash = (pctVal / 100) * circumference;
  return (
    <div className="cfo-gauge">
      <svg viewBox="0 0 88 54" role="img" aria-label={`${label} ${pctVal.toFixed(0)} percent`}>
        <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
          fill="none" stroke="#f1f1f5" strokeWidth="8" strokeLinecap="round" />
        {/* Only drawn above zero: a round line-cap on a zero-length dash still
            paints a dot, so a 0% gauge rendered a floating blob that read as a
            small non-zero reading. */}
        {pctVal > 0 && (
          <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`}
            fill="none" stroke={color} strokeWidth="8" strokeLinecap="round"
            strokeDasharray={`${dash} ${circumference}`} />
        )}
        <text x={cx} y={cy - 6} textAnchor="middle" fontSize="14" fontWeight="700" fill="#0f172a">
          {pctVal.toFixed(0)}%
        </text>
        <text x={cx} y={cy + 7} textAnchor="middle" fontSize="8" fill="#94a3b8">{label}</text>
      </svg>
    </div>
  );
};

// ── Waterfall chart ───────────────────────────────────────────────────────────
const buildWaterfallBars = (data) => {
  let running = 0;
  return data.map(d => {
    const base = d.type === 'total' ? 0 : running;
    if (d.type !== 'total') running += d.value;
    return { ...d, base, display: Math.abs(d.value) };
  });
};

const WaterfallChart = ({ data }) => {
  const bars = buildWaterfallBars(data);
  const maxVal = Math.max(...bars.map(b => b.base + b.display), 1);
  return (
    <div className="cfo-waterfall">
      {bars.map((b, i) => {
        const heightPct = (b.display / maxVal) * 100;
        const bottomPct = (b.base / maxVal) * 100;
        const color = b.type === 'total' ? P
                    : b.value >= 0       ? '#10b981' : '#ef4444';
        return (
          <div key={i} className="cfo-wf-col">
            <div className="cfo-wf-bar-wrap">
              <div className="cfo-wf-spacer" style={{ height: `${100 - bottomPct - heightPct}%` }} />
              <div className="cfo-wf-bar" style={{ height: `${heightPct}%`, background: color }} />
              <div className="cfo-wf-base" style={{ height: `${bottomPct}%` }} />
            </div>
            <div className="cfo-wf-val" style={{ color }}>
              {b.value >= 0 ? '+' : ''}{money(b.value)}
            </div>
            <div className="cfo-wf-label">{b.label}</div>
          </div>
        );
      })}
    </div>
  );
};

export default function ExecutivePanel({ setPage }) {
  const [loading,  setLoading]  = useState(false);
  const [data,     setData]     = useState({});
  const [loadError, setLoadError] = useState(null);

  // Same filter contract the CFO page used (manual §107); its own storage key
  // so the old CFO preference carries over.
  const filters = useDashboardFilters({ defaultPeriod: 'fytd', storageKey: 'cfo-dashboard' });
  const { params } = filters;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/dashboard/cfo', { params });
      setData({ cfo: res.data });
      setLoadError(null);
    } catch (e) {
      setLoadError(
        e?.response?.status === 403
          ? 'You do not have finance:view permission — this view needs it.'
          : `Could not load financial data (${e?.response?.status || 'network error'}). Figures below are not current.`
      );
    } finally { setLoading(false); }
  }, [params]);

  useEffect(() => { load(); }, [load]);

  const cfo  = data.cfo  || {};
  const kpis = cfo.kpis  || {};
  const ratiosApi = cfo.ratios  || {};
  const gaugesApi = cfo.gauges  || {};
  const acct        = cfo.accounting  || {};
  const glPosted    = acct.glPosted === true;
  const glUnavailableReason = acct.basis || 'No journal entries for this period';
  const revenue     = kpis.revenue ?? 0;
  const grossProfit = kpis.grossProfit || 0;
  const netProfit   = kpis.netProfit   ?? null;
  const ebitda      = kpis.ebitda      ?? null;
  const ar          = kpis.ar          || 0;
  const ap          = kpis.ap          || 0;
  const dso         = kpis.dso         || 0;
  const dpo         = kpis.dpo         || 0;
  const monthlyBurn = kpis.monthlyBurn || 0;
  const runway      = kpis.runway;
  const forecastData    = cfo.forecastData    || [];
  const forecastMeta    = cfo.forecastMeta    || {};
  const periodLabel = cfo.period_label || filters.period;

  // P&L waterfall. EBITDA and Net Profit are only shown once the general ledger
  // has entries posted for the period — see `accounting.glPosted`. They used to
  // be JS approximations (grossProfit * 0.78, then + opex * 0.05).
  const plWaterfall = [
    { label: 'Revenue',    value: revenue,                    type: 'positive' },
    { label: 'OpEx',       value: -(revenue - grossProfit),   type: 'negative' },
    { label: 'Gross P',    value: grossProfit,                type: 'total'    },
    ...(glPosted ? [
      { label: 'EBITDA',     value: ebitda,     type: 'total' },
      { label: 'Net Profit', value: netProfit,  type: 'total' },
    ] : []),
  ];

  /* A GL margin is null for two different reasons, and they must not share a
   * label. Surfaced by the filter: pick a window holding a posted entry but no
   * revenue (e.g. 2026-04-01 → 2026-06-30) and the Net Profit KPI reads
   * "₹0 · 0.0% margin · posted ledger" while the ratio tile beside it read
   * "Not posted" — the same books described two contradictory ways on one
   * screen. `glPosted` distinguishes them: no entries at all vs. entries with
   * nothing to divide by. Neither ever gets a status colour (manual §111). */
  const marginUnavailable = glPosted ? 'No revenue' : 'Not posted';
  const marginDesc = glPosted
    ? 'From posted ledger — no revenue in this window to divide by'
    : 'No journal entries posted';

  // Financial ratios: use real API values where possible
  const ratiosData = [
    {
      label: 'Current Ratio',
      value: ratiosApi.currentRatio != null ? `${ratiosApi.currentRatio}x` : 'N/A',
      bench: '2.0x',
      status: ratiosApi.currentRatio != null ? (ratiosApi.currentRatio >= 2 ? 'good' : ratiosApi.currentRatio >= 1 ? 'warn' : 'bad') : 'na',
      desc: 'AR / AP',
    },
    {
      label: 'Quick Ratio',
      value: ratiosApi.quickRatio != null ? `${ratiosApi.quickRatio}x` : 'N/A',
      bench: '1.0x',
      status: ratiosApi.quickRatio != null ? (ratiosApi.quickRatio >= 1 ? 'good' : 'warn') : 'na',
      desc: '(Cash + AR) / AP',
    },
    {
      label: 'Gross Margin',
      value: ratiosApi.grossMargin != null ? `${ratiosApi.grossMargin}%` : 'N/A',
      bench: '30%',
      status: ratiosApi.grossMargin == null ? 'na' : ratiosApi.grossMargin >= 30 ? 'good' : 'warn',
      desc: 'Gross profit margin',
    },
    {
      label: 'Net Margin',
      value: ratiosApi.netMargin != null ? `${ratiosApi.netMargin}%` : marginUnavailable,
      bench: '15%',
      status: ratiosApi.netMargin == null ? 'na' : ratiosApi.netMargin >= 15 ? 'good' : 'warn',
      desc: ratiosApi.netMargin != null ? 'From posted ledger' : marginDesc,
    },
    {
      label: 'EBITDA Margin',
      value: ratiosApi.ebitdaMargin != null ? `${ratiosApi.ebitdaMargin}%` : marginUnavailable,
      bench: '20%',
      status: ratiosApi.ebitdaMargin == null ? 'na' : ratiosApi.ebitdaMargin >= 20 ? 'good' : 'warn',
      desc: ratiosApi.ebitdaMargin != null ? 'From posted ledger' : marginDesc,
    },
    {
      label: 'A/R Days',
      value: dso > 0 ? `${dso}d` : 'N/A',
      bench: '<45d',
      status: dso <= 0 ? 'na' : dso <= 45 ? 'good' : 'warn',
      desc: 'Collection cycle',
    },
    {
      label: 'A/P Days',
      value: dpo > 0 && dpo <= 365 ? `${dpo}d` : 'N/A',
      bench: '<60d',
      status: dpo <= 0 || dpo > 365 ? 'na' : dpo <= 60 ? 'good' : 'warn',
      desc: 'Payment cycle',
    },
  ];

  // These five used to sit in the grid above carrying `status: 'good'` with a
  // value of '—', so they rendered as green check-marks — the UI asserted a
  // healthy ratio for a number that was never computed. They stay named and
  // visible, but as a footnote rather than as five tiles: they hold no figure,
  // and spending five of twelve tiles on them is what pushed this card past the
  // height it has. Hovering a chip says what each one needs. They are never
  // given a status colour or an icon, so an unmeasured ratio can still never
  // read as a passing one.
  const untrackedRatios = [
    { label: 'Debt/Equity',       desc: 'Requires a balance sheet · bench <1.0' },
    { label: 'ROE',               desc: 'Requires equity accounts · bench 15%' },
    { label: 'ROA',               desc: 'Requires a fixed-asset register · bench 8%' },
    { label: 'Inventory Turns',   desc: 'Requires COGS postings · bench 4.0x' },
    { label: 'Interest Coverage', desc: 'Requires a debt register · bench >3x' },
  ];

  // Gauge values from API (computed as meaningful %)
  const collectionsPct = gaugesApi.collectionsPct ?? 0;
  const cashRatioPct   = gaugesApi.cashRatioPct   ?? 0;
  const liquidityPct   = gaugesApi.liquidityPct   ?? 0;

  const workingCapital = ar - ap;


  const ForecastChart = ({ height = '100%', compact = false }) => (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={forecastData} margin={{ top: 6, right: 10, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="cfoOptGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="5%"  stopColor={P} stopOpacity={0.14} />
            <stop offset="95%" stopColor={P} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: compact ? 10 : 12, fill: '#9ca3af' }} tickLine={false} axisLine={{ stroke: '#eceaf4' }} />
        <YAxis tickFormatter={money} tick={{ fontSize: compact ? 10 : 11, fill: '#9ca3af' }}
          tickLine={false} axisLine={false} width={compact ? 50 : 62} />
        <Tooltip formatter={(v, n) => [money(v), n]} />
        {!compact && <Legend wrapperStyle={{ fontSize: 12 }} />}
        <Area type="monotone" dataKey="optimistic"   stroke={P}         fill="url(#cfoOptGrad)" strokeWidth={1.5} name="Optimistic" />
        <Area type="monotone" dataKey="base"         stroke="#10b981"   fill="none"             strokeWidth={2.5} name="Base Case" />
        <Area type="monotone" dataKey="conservative" stroke="#7c5cf0"   fill="none"             strokeWidth={1.5} strokeDasharray="5 3" name="Conservative" />
      </AreaChart>
    </ResponsiveContainer>
  );

  const stats = [
    {
      key: 'ebitda', icon: BarChart2, tone: ebitda == null ? 'neutral' : 'plum', label: 'EBITDA',
      value: ebitda == null ? 'Not posted' : fmtCr(ebitda),
      sub: ebitda == null ? glUnavailableReason
        : (acct.glRevenue > 0 ? `${pct(ebitda, acct.glRevenue)}% margin · ${periodLabel}` : 'no revenue to margin against'),
      page: 'FinanceReports',
    },
    {
      key: 'burn', icon: Flame, tone: monthlyBurn > 0 ? 'danger' : 'neutral', label: 'Monthly Burn Rate',
      value: monthlyBurn > 0 ? fmtCr(monthlyBurn) : '—',
      sub: runway != null ? `Runway ${runway} months` : 'Runway: N/A',
      page: 'PayablesPage',
    },
    {
      key: 'wc', icon: Wallet, tone: workingCapital >= 0 ? 'success' : 'danger', label: 'Working Capital',
      value: fmtCr(workingCapital), sub: `AR ${fmtCr(ar)} − AP ${fmtCr(ap)} · live`,
      page: 'ReceivablesPage',
    },
    {
      key: 'cycle', icon: Clock, tone: 'lavender', label: 'Collection / Payment Days',
      value: `${dso > 0 ? `${dso}d` : '—'} / ${dpo > 0 && dpo <= 365 ? `${dpo}d` : '—'}`,
      sub: 'DSO / DPO over the period',
      page: 'CustomerOutstanding',
    },
  ];

  return (
    <div className="cfo-root cfo-embedded">
      <DashboardFilterBar
        filters={filters}
        actions={
          <span className="cfo-filter-note"
            title="This filter drives the Executive tab only. Working capital, AR and AP are live balances.">
            Executive tab period · working capital stays live
          </span>
        }
      />
      {loadError && (
        <div className="cfo-banner">
          <AlertTriangle size={14} className="cfo-banner-ico" />
          <span>{loadError}</span>
          <button className="cfo-banner-btn" onClick={load}>Retry</button>
        </div>
      )}

      <div className="cfo-fit">
        <StatBand cols={4}>
          {stats.map((s, i) => (
            <Stat key={s.key} index={i} icon={s.icon} tone={s.tone} label={s.label}
              value={s.value} sub={s.sub} loading={loading}
              onClick={s.page && setPage ? () => setPage(s.page) : undefined} />
          ))}
        </StatBand>

        <DashCard
          index={3} className="cfo-c4"
          title="P&L Bridge" icon={<BarChart2 size={14} />} iconColor="#7c5cf0"
          subtitle={glPosted ? `${periodLabel} · posted ledger` : `${periodLabel} · ${glUnavailableReason}`}
        >
          {/* The three margins sit side by side rather than stacked: as three
              rows they took 78px of a 180px card at 1366×768 and left the
              waterfall below them a sliver. */}
          <div className="cfo-pl-summary">
            <div className="cfo-pl-stat">
              <span>Gross</span>
              <strong className={grossProfit >= 0 ? 'green' : 'red'}>{pct(grossProfit, revenue)}%</strong>
            </div>
            {/* Accrual margins divide by the LEDGER's revenue, never by the
                cash-basis figure. `acct.glRevenue || revenue` silently swapped
                in the cash number whenever the ledger booked no revenue for the
                window, pairing an accrual numerator with a cash denominator and
                printing a confident 0.0%. An em dash when there is nothing to
                divide by. */}
            <div className="cfo-pl-stat">
              <span>EBITDA</span>
              <strong className={ebitda == null || !(acct.glRevenue > 0) ? '' : ebitda >= 0 ? 'green' : 'red'}>
                {ebitda == null || !(acct.glRevenue > 0) ? '—' : `${pct(ebitda, acct.glRevenue)}%`}
              </strong>
            </div>
            <div className="cfo-pl-stat">
              <span>Net</span>
              <strong className={netProfit == null || !(acct.glRevenue > 0) ? '' : netProfit >= 0 ? 'green' : 'red'}>
                {netProfit == null || !(acct.glRevenue > 0) ? '—' : `${pct(netProfit, acct.glRevenue)}%`}
              </strong>
            </div>
          </div>
          {revenue > 0
            ? <WaterfallChart data={plWaterfall} />
            : <Empty icon={BarChart2} text="No data for this period" />}
        </DashCard>

        <DashCard
          index={4} className="cfo-c4"
          title="Revenue Forecast" icon={<TrendingUp size={14} />} iconColor="#6366f1"
          subtitle={forecastData.length
            ? `Next ${forecastData.length} months · ${forecastMeta.growth_rate != null ? `${forecastMeta.growth_rate}% growth` : 'trend-based'}`
            : 'not enough history'}
          expandable={forecastData.length > 0}
          headerRight={
            forecastMeta.method
              ? <span className="cfo-hdr-note" title={`${forecastMeta.method}${forecastMeta.band ? ` — ${forecastMeta.band}` : ''}`}>
                  <Info size={12} /> basis
                </span>
              : null
          }
          expandedChildren={
            <>
              <ForecastChart height={420} />
              {forecastMeta.method && (
                <p className="cfo-modal-note">
                  <strong>Method:</strong> {forecastMeta.method}
                  {forecastMeta.basis_months ? ` · built from ${forecastMeta.basis_months} months of history` : ''}
                  {forecastMeta.band ? ` · ${forecastMeta.band}` : ''}
                </p>
              )}
            </>
          }
        >
          {forecastData.length > 0 ? (
            <>
              <div className="cfo-chips">
                <span className="cfo-chip"><i style={{ background: P }} />Optimistic</span>
                <span className="cfo-chip"><i style={{ background: '#10b981' }} />Base</span>
                <span className="cfo-chip"><i style={{ background: '#7c5cf0' }} />Conservative</span>
              </div>
              <div className="cfo-chart"><ForecastChart compact /></div>
            </>
          ) : <Empty icon={TrendingUp} text="Insufficient historical data for a forecast" />}
        </DashCard>
        <DashCard
          index={6} className="cfo-c4"
          title="Working Capital Health" icon={<Scale size={14} />} iconColor="#10b981"
          subtitle="Live AR · AP · cash · point-in-time"
        >
          <div className="cfo-gauges">
            <Gauge value={collectionsPct} label="Collections" color="#10b981" />
            <Gauge value={cashRatioPct}   label="Cash/AP"     color={P} />
            <Gauge value={liquidityPct}   label="Liquidity"   color="#7c5cf0" />
          </div>
          <div className="cfo-wc-stat">
            <span>Working Capital (AR − AP)</span>
            <strong className={workingCapital >= 0 ? 'green' : 'red'}>{fmtCr(workingCapital)}</strong>
          </div>
        </DashCard>

        {/* ── Band 4 · the ratio strip ───────────────────────────────────────
            A strip, not a card: the heading sits inline and the seven measured
            ratios flow beside it, so the band costs ~2 text lines rather than a
            whole card row. The five ratios this schema cannot compute are named
            in the footnote — never as tiles, and never with a status colour. */}
        <div className="cfo-ratios">
          <div className="cfo-ratios-hd">
            <span className="cfo-ratios-title">Key Financial Ratios</span>
            <span className="cfo-ratios-sub">
              {glPosted ? 'Posted ledger + live balances' : 'Live balances — ledger not posted'}
            </span>
            <span className="cfo-ratio-untracked">
              <span className="cfo-ru-label">Not tracked</span>
              {untrackedRatios.map((r, i) => (
                <span key={i} className="cfo-ru-chip" title={r.desc}>{r.label}</span>
              ))}
            </span>
          </div>
          <div className="cfo-ratios-grid">
            {ratiosData.map((r, i) => (
              <div key={i} className={`cfo-ratio-item cfo-ratio-${r.status}`} title={r.desc}>
                <div className="cfo-ratio-label">{r.label}</div>
                <div className="cfo-ratio-row">
                  <span className="cfo-ratio-val">{r.value}</span>
                  <span className="cfo-ratio-bench">{r.bench}</span>
                </div>
                {r.status === 'na' ? null
                  : r.status === 'good'
                    ? <CheckCircle size={11} className="cfo-ratio-icon green" />
                    : <AlertTriangle size={11} className="cfo-ratio-icon violet" />}
              </div>
            ))}
          </div>
        </div>

      </div>
    </div>
  );
}
