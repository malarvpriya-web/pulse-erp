// Finance Dashboard → Growth & Performance (27 Nov 26).
// Owner: "how much percentage growth I achieved, how much I was expecting, at
// which rate I'm growing, how is my operations cost increasing, last year ROI."
// Everything here is calculated by GET /finance/growth from the ledger; the only
// inputs are the yearly targets and last year's figures (Your inputs).
import { useCallback, useEffect, useState } from 'react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  BarChart, Bar,
} from 'recharts';
import api from '@/services/api/client';
import { parseCsv, parseAmount } from '../bankStatementCsv';

const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** "Apr-2025", "April 2025", "2025-04", "04/2025" → '2025-04-01'. */
export function monthOf(s) {
  const v = String(s || '').trim();
  let m = v.match(/^([0-9]{4})[-/]([0-9]{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-01`;
  m = v.match(/^([0-9]{1,2})[-/]([0-9]{4})$/); if (m) return `${m[2]}-${m[1].padStart(2, '0')}-01`;
  m = v.match(/^([A-Za-z]{3})[A-Za-z]*[ '-]*([0-9]{2,4})$/);
  if (m && MONTH_NAMES[m[1].toLowerCase()]) { const y = m[2].length === 2 ? 2000 + +m[2] : +m[2]; return `${y}-${String(MONTH_NAMES[m[1].toLowerCase()]).padStart(2, '0')}-01`; }
  return null;
}
/** Monthly totals sheet → { 'YYYY-MM-01': { revenue, … } }. Columns found by name. */
export function monthlyTotalsFromCsv(text) {
  const rows = parseCsv(text);
  const hIdx = rows.findIndex(r => r.some(c => /month|period/i.test(c)) && r.some(c => /revenue|sales|income/i.test(c)));
  if (hIdx < 0) throw new Error('Could not find Month and Revenue columns.');
  const h = rows[hIdx].map(c => c.toLowerCase());
  const at = (re, not) => h.findIndex(c => re.test(c) && !(not && not.test(c)));
  const ci = { month: at(/month|period/), revenue: at(/revenue|sales/, /other/), cost_of_goods: at(/cogs|cost of goods|purchases|cost of sales/),
    operating_expense: at(/operating|opex|expenses/, /other/), other_income: at(/other income/), depreciation: at(/depreciation/),
    finance_cost: at(/interest|finance cost|bank charges/), tax: at(/tax/) };
  const out = {};
  for (const r of rows.slice(hIdx + 1)) {
    const m = monthOf(r[ci.month]); if (!m) continue;
    out[m] = Object.fromEntries(Object.entries(ci).filter(([k, i]) => k !== 'month' && i >= 0).map(([k, i]) => [k, Math.abs(parseAmount(r[i]))]));
  }
  return out;
}

const THIS_YEAR = '#6B3FDB';   // validated pair (dataviz validator, light surface)
const LAST_YEAR = '#0E9384';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (iso) => MON[Number(iso.slice(5, 7)) - 1];

const inr = (n) => {
  if (n == null) return '—';
  const v = Number(n), a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e7) return `${s}₹${(a / 1e7).toFixed(2)} Cr`;
  if (a >= 1e5) return `${s}₹${(a / 1e5).toFixed(2)} L`;
  return `${s}₹${Math.round(a).toLocaleString('en-IN')}`;
};
const pctTxt = (p) => (p == null ? '—' : `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(1)}%`);
const tone = (p, goodIsUp = true) => (p == null ? '#6b7280' : (p >= 0) === goodIsUp ? '#16a34a' : '#dc2626');

const card = { background: '#fff', border: '1px solid #ece8fb', borderRadius: 12, padding: 16 };
const h3 = { margin: '0 0 4px', fontSize: 15.5, fontWeight: 600, color: '#1e1b4b' };
const sub = { margin: '0 0 12px', fontSize: 12.5, color: '#6b7280' };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 12, color: '#6b7280', fontWeight: 600, borderBottom: '1px solid #ece8fb' };
const td = { padding: '8px 10px', fontSize: 13.5, color: '#374151', borderBottom: '1px solid #f5f3ff' };
const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

function Stat({ label, value, delta, deltaLabel, goodIsUp = true }) {
  return (
    <div style={card}>
      <div style={{ fontSize: 12.5, color: '#6b7280' }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: '#111827', margin: '4px 0' }}>{value}</div>
      {deltaLabel !== undefined && (
        <div style={{ fontSize: 12.5, color: tone(delta, goodIsUp), fontWeight: 600 }}>
          {pctTxt(delta)} <span style={{ color: '#6b7280', fontWeight: 400 }}>{deltaLabel}</span>
        </div>
      )}
    </div>
  );
}

export default function GrowthPanel({ fy }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [showInputs, setShowInputs] = useState(false);

  const load = useCallback(() => {
    setLoading(true); setErr('');
    api.get('/finance/growth', { params: { fy } })
      .then(r => setD(r.data))
      .catch(e => setErr(e.response?.data?.error || 'Could not load growth figures.'))
      .finally(() => setLoading(false));
  }, [fy]);
  useEffect(() => { load(); }, [load]);

  if (loading && !d) return <div style={{ padding: 40, color: '#9ca3af', textAlign: 'center' }}>Working out growth…</div>;
  if (err) return <div style={{ ...card, color: '#dc2626' }}>{err}</div>;
  if (!d) return null;

  const ytd = d.this_year_to_date, ly = d.last_year_same_period;
  const chart = d.monthly.map(m => ({
    month: monthLabel(m.month),
    'This year': m.source === 'none' ? null : m.revenue,
    'Last year': m.last_year && m.last_year.source !== 'none' ? m.last_year.revenue : null,
  }));
  const opexChart = d.monthly.map(m => ({
    month: monthLabel(m.month),
    'This year': m.source === 'none' ? null : m.operating_expense,
    'Last year': m.last_year && m.last_year.source !== 'none' ? m.last_year.operating_expense : null,
  }));
  const x = d.expected;
  const oc = d.operating_cost;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h3 style={{ ...h3, fontSize: 17 }}>Growth &amp; performance — FY {d.financial_year}</h3>
          <p style={{ ...sub, margin: 0 }}>
            {d.months_elapsed} of 12 months so far, compared with the same months of FY {d.previous_year}. Figures come from the posted books.
          </p>
        </div>
        <button className="pulse-btn-secondary" onClick={() => setShowInputs(v => !v)}>
          {showInputs ? 'Close inputs' : 'Your inputs (targets, last year)'}
        </button>
      </div>

      {d.data_coverage?.note && (
        <div style={{ ...card, background: '#fffbeb', borderColor: '#fde68a', color: '#92400e', fontSize: 13 }}>
          {d.data_coverage.none} month(s) have no figures yet. {d.data_coverage.note}
        </div>
      )}

      {showInputs && <InputsForm fy={d.financial_year} onSaved={() => { setShowInputs(false); load(); }} />}

      {/* 1. How much did I grow */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
        <Stat label="Revenue so far" value={inr(ytd.revenue)} delta={d.growth.revenue} deltaLabel={`vs ${inr(ly.revenue)} last year`} />
        <Stat label="Gross profit so far" value={inr(ytd.gross_profit)} delta={d.growth.gross_profit} deltaLabel="vs last year" />
        <Stat label="Net profit so far" value={inr(ytd.net_profit)} delta={d.growth.net_profit} deltaLabel="vs last year" />
        <Stat label="Operating cost so far" value={inr(ytd.operating_expense)} delta={d.growth.operating_expense} deltaLabel="vs last year" goodIsUp={false} />
      </div>

      {/* 2. Expected vs achieved, and the growth rate */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: 12 }}>
        <div style={card}>
          <h3 style={h3}>Expected vs achieved</h3>
          {!x ? (
            <p style={sub}>No revenue target set for FY {d.financial_year}. Add one under “Your inputs” to compare.</p>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <tbody>
                <tr><td style={td}>Revenue target</td><td style={tdR}>{inr(x.revenue_target)}</td></tr>
                <tr><td style={td}>Growth you expected</td><td style={tdR}>{pctTxt(x.expected_growth_pct)}</td></tr>
                <tr><td style={td}>Growth achieved so far</td><td style={{ ...tdR, color: tone(d.growth.revenue), fontWeight: 600 }}>{pctTxt(d.growth.revenue)}</td></tr>
                <tr><td style={td}>Target reached</td><td style={tdR}>{x.achieved_so_far_pct == null ? '—' : `${x.achieved_so_far_pct.toFixed(1)}%`} <span style={{ color: '#6b7280' }}>(should be ~{x.should_be_at_pct?.toFixed(0)}% by now)</span></td></tr>
                <tr><td style={td}>At this pace, the year ends at</td><td style={tdR}>{inr(x.projected_revenue)} <span style={{ color: '#6b7280' }}>({pctTxt(x.projected_growth_pct)})</span></td></tr>
              </tbody>
            </table>
          )}
          {/* Spending budget: the approved budgets on Budget Management (1 Dec 26) — no separate typed figure. */}
          <p style={{ ...sub, marginTop: 10 }}>
            {d.budget
              ? <>Department budgets used: <strong>{d.budget.used_pct == null ? '—' : `${d.budget.used_pct.toFixed(1)}%`}</strong> of {inr(d.budget.total)} ({inr(d.budget.actual)} spent + {inr(d.budget.committed)} on open POs) — from Budget Management.</>
              : <>No approved department budgets for FY {d.financial_year} — set them in Budget Management.</>}
          </p>
        </div>
        <div style={card}>
          <h3 style={h3}>How fast am I growing</h3>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              <tr><td style={td}>Revenue, last 12 months</td><td style={tdR}>{inr(d.growth_rate.rolling_12m_revenue)}</td></tr>
              <tr><td style={td}>Revenue, the 12 months before</td><td style={tdR}>{inr(d.growth_rate.prior_12m_revenue)}</td></tr>
              <tr><td style={td}>12-month growth rate</td><td style={{ ...tdR, color: tone(d.growth_rate.rolling_12m_growth_pct), fontWeight: 600 }}>{pctTxt(d.growth_rate.rolling_12m_growth_pct)}</td></tr>
              <tr><td style={td}>Average yearly growth (CAGR)</td><td style={tdR}>{d.growth_rate.cagr_pct == null ? 'Needs 2+ full years' : `${pctTxt(d.growth_rate.cagr_pct)} over ${d.growth_rate.cagr_years.join(', ')}`}</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* 3. Revenue by month */}
      <div style={card}>
        <h3 style={h3}>Revenue by month — this year vs last year</h3>
        <p style={sub}>Ledger revenue, excluding GST. A gap means no figures for that month.</p>
        <ResponsiveContainer width="100%" height={240}>
          <LineChart data={chart} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
            <CartesianGrid stroke="#f0eefa" vertical={false} />
            <XAxis dataKey="month" tick={{ fontSize: 12, fill: '#6b7280' }} axisLine={false} tickLine={false} />
            <YAxis tickFormatter={inr} tick={{ fontSize: 11.5, fill: '#6b7280' }} axisLine={false} tickLine={false} width={72} />
            <Tooltip formatter={(v) => inr(v)} />
            <Legend wrapperStyle={{ fontSize: 12.5 }} />
            <Line type="monotone" dataKey="This year" stroke={THIS_YEAR} strokeWidth={2} dot={{ r: 4 }} connectNulls={false} />
            <Line type="monotone" dataKey="Last year" stroke={LAST_YEAR} strokeWidth={2} strokeDasharray="5 4" dot={{ r: 4 }} connectNulls={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* 4. Operating cost */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 12 }}>
        <div style={card}>
          <h3 style={h3}>Is operating cost rising faster than revenue?</h3>
          <p style={sub}>
            {oc.opex_growth_pct == null || oc.revenue_growth_pct == null
              ? 'Needs last year’s figures for the same months to compare.'
              : oc.opex_growth_pct > oc.revenue_growth_pct
                ? `Yes — cost is up ${pctTxt(oc.opex_growth_pct)} while revenue is ${pctTxt(oc.revenue_growth_pct)}.`
                : `No — cost is ${pctTxt(oc.opex_growth_pct)} against revenue ${pctTxt(oc.revenue_growth_pct)}.`}
            {' '}Operating cost is {oc.opex_pct_of_revenue == null ? '—' : `${oc.opex_pct_of_revenue.toFixed(1)}%`} of revenue
            {oc.opex_pct_of_revenue_last_year != null ? ` (last year ${oc.opex_pct_of_revenue_last_year.toFixed(1)}%)` : ''}.
          </p>
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={opexChart} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
              <CartesianGrid stroke="#f0eefa" vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 12, fill: '#6b7280' }} axisLine={false} tickLine={false} />
              <YAxis tickFormatter={inr} tick={{ fontSize: 11.5, fill: '#6b7280' }} axisLine={false} tickLine={false} width={72} />
              <Tooltip formatter={(v) => inr(v)} />
              <Legend wrapperStyle={{ fontSize: 12.5 }} />
              <Line type="monotone" dataKey="This year" stroke={THIS_YEAR} strokeWidth={2} dot={{ r: 4 }} />
              <Line type="monotone" dataKey="Last year" stroke={LAST_YEAR} strokeWidth={2} strokeDasharray="5 4" dot={{ r: 4 }} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div style={card}>
          <h3 style={h3}>Cost by department</h3>
          <p style={sub}>From the cost centre on each entry. “Not tagged” means the entry had no cost centre.</p>
          {oc.departments.length === 0 ? <p style={{ color: '#9ca3af', fontSize: 13 }}>No costs posted yet this year.</p> : (
            <>
              <ResponsiveContainer width="100%" height={Math.max(120, oc.departments.length * 34)}>
                <BarChart data={oc.departments} layout="vertical" margin={{ top: 0, right: 16, left: 8, bottom: 0 }} barCategoryGap={6}>
                  <XAxis type="number" tickFormatter={inr} tick={{ fontSize: 11.5, fill: '#6b7280' }} axisLine={false} tickLine={false} />
                  <YAxis type="category" dataKey="department" width={110} tick={{ fontSize: 12.5, fill: '#374151' }} axisLine={false} tickLine={false} />
                  <Tooltip formatter={(v) => inr(v)} />
                  <Bar dataKey="amount" name="This year" fill={THIS_YEAR} radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
              <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
                <thead><tr><th style={th}>Department</th><th style={{ ...th, textAlign: 'right' }}>This year</th><th style={{ ...th, textAlign: 'right' }}>Same months last year</th><th style={{ ...th, textAlign: 'right' }}>Change</th></tr></thead>
                <tbody>{oc.departments.map(r => (
                  <tr key={r.department}><td style={td}>{r.department}</td><td style={tdR}>{inr(r.amount)}</td><td style={tdR}>{inr(r.last_year)}</td>
                    <td style={{ ...tdR, color: tone(r.growth_pct, false) }}>{pctTxt(r.growth_pct)}</td></tr>
                ))}</tbody>
              </table>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 5. Returns */}
      <div style={card}>
        <h3 style={h3}>Return on investment</h3>
        <p style={sub}>ROCE = operating profit ÷ capital employed (total assets − current liabilities). ROE = net profit ÷ equity. ROA = net profit ÷ total assets. “This year so far” is not annualised.</p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}></th><th style={{ ...th, textAlign: 'right' }}>Operating profit</th><th style={{ ...th, textAlign: 'right' }}>Net profit</th>
              <th style={{ ...th, textAlign: 'right' }}>Capital employed</th><th style={{ ...th, textAlign: 'right' }}>ROCE</th>
              <th style={{ ...th, textAlign: 'right' }}>ROE</th><th style={{ ...th, textAlign: 'right' }}>ROA</th>
            </tr></thead>
            <tbody>{d.returns.map(r => (
              <tr key={r.label}>
                <td style={td}>{r.label} <span style={{ color: '#9ca3af' }}>(FY {r.financial_year})</span>
                  {r.note && <div style={{ fontSize: 12, color: '#92400e', marginTop: 2 }}>{r.note}</div>}</td>
                <td style={tdR}>{inr(r.ebit)}</td><td style={tdR}>{inr(r.net_profit)}</td><td style={tdR}>{inr(r.capital_employed)}</td>
                <td style={tdR}>{pctTxt(r.roce_pct).replace('+', '')}</td><td style={tdR}>{pctTxt(r.roe_pct).replace('+', '')}</td><td style={tdR}>{pctTxt(r.roa_pct).replace('+', '')}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        {d.projects.length > 0 && (
          <>
            <h3 style={{ ...h3, marginTop: 16 }}>Projects this year</h3>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr><th style={th}>Project</th><th style={{ ...th, textAlign: 'right' }}>Revenue</th><th style={{ ...th, textAlign: 'right' }}>Cost</th><th style={{ ...th, textAlign: 'right' }}>Profit</th><th style={{ ...th, textAlign: 'right' }}>Return on cost</th></tr></thead>
              <tbody>{d.projects.map(p => (
                <tr key={p.project_id}><td style={td}>{p.project}</td><td style={tdR}>{inr(p.revenue)}</td><td style={tdR}>{inr(p.cost)}</td><td style={tdR}>{inr(p.profit)}</td><td style={tdR}>{pctTxt(p.roi_pct)}</td></tr>
              ))}</tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

const HEADS = [
  ['revenue', 'Revenue (excl. GST)'], ['cost_of_goods', 'Cost of goods sold'], ['operating_expense', 'Operating expenses'],
  ['other_income', 'Other income'], ['depreciation', 'Depreciation'], ['finance_cost', 'Interest & bank charges'], ['tax', 'Income tax'],
];

/** The only inputs: yearly targets, and monthly totals for years before Pulse's books. */
function InputsForm({ fy, onSaved }) {
  const [year, setYear] = useState(fy);
  const [data, setData] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    setData(null); setMsg('');
    api.get('/finance/growth/inputs', { params: { fy: year } }).then(r => {
      const byMonth = new Map((r.data.history || []).map(h => [h.month, h]));
      setData({
        target: r.data.target || {},
        yearly: r.data.yearly || {},
        rows: r.data.months.map(m => ({ month: m, ...Object.fromEntries(HEADS.map(([k]) => [k, byMonth.get(m)?.[k] ?? ''])) })),
      });
    }).catch(e => setMsg(e.response?.data?.error || 'Could not load inputs.'));
  }, [year]);

  const save = async () => {
    setSaving(true); setMsg('');
    try {
      await api.put('/finance/growth/inputs', { financial_year: year, target: data.target, yearly: data.yearly, history: data.rows });
      onSaved();
    } catch (e) { setMsg(e.response?.data?.error || 'Could not save.'); }
    finally { setSaving(false); }
  };

  const inp = { width: '100%', padding: '6px 8px', border: '1px solid #e5e7eb', borderRadius: 6, fontSize: 13, textAlign: 'right' };
  const setT = (k, v) => setData(d => ({ ...d, target: { ...d.target, [k]: v } }));
  const setY = (k, v) => setData(d => ({ ...d, yearly: { ...d.yearly, [k]: v } }));
  const setCell = (i, k, v) => setData(d => ({ ...d, rows: d.rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)) }));

  return (
    <div style={{ ...card, borderColor: '#d8cdfb' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
        <h3 style={{ ...h3, margin: 0 }}>Your inputs for FY</h3>
        <select value={year} onChange={e => setYear(e.target.value)} style={{ padding: '6px 8px', borderRadius: 6, border: '1px solid #e5e7eb' }}>
          {[0, 1, 2, 3].map(back => {
            const s = Number(fy.slice(0, 4)) - back;
            const y = `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
            return <option key={y} value={y}>{y}</option>;
          })}
        </select>
      </div>
      {!data ? <p style={{ color: '#9ca3af' }}>{msg || 'Loading…'}</p> : (
        <>
          <p style={sub}>Targets: what you expect this year. Monthly totals: only for months before Pulse’s books started — any month the books cover always uses the books.</p>
          <label className="pulse-btn-secondary" style={{ cursor: 'pointer', display: 'inline-block', marginBottom: 12 }}>
            Fill months from CSV (Tally or a spreadsheet)
            <input type="file" accept=".csv" style={{ display: 'none' }} onChange={e => {
              const file = e.target.files?.[0]; if (!file) return;
              const reader = new FileReader();
              reader.onload = ev => {
                try {
                  const byMonth = monthlyTotalsFromCsv(String(ev.target.result || ''));
                  let n = 0;
                  setData(d => ({ ...d, rows: d.rows.map(r => { const v = byMonth[r.month]; if (!v) return r; n++; return { ...r, ...v }; }) }));
                  setMsg(n ? '' : `No rows in the file are months of FY ${year}.`);
                } catch (x) { setMsg(x.message); }
              };
              reader.readAsText(file); e.target.value = '';
            }} />
          </label>
          <span style={{ fontSize: 12.5, color: '#6b7280', marginLeft: 8 }}>Columns: Month, Revenue, Cost of goods, Operating expenses, Other income, Depreciation, Interest, Tax. Check the grid, then Save.</span>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginBottom: 14 }}>
            {[['revenue_target', 'Revenue target'], ['gross_profit_target', 'Gross profit target'], ['net_profit_target', 'Net profit target']].map(([k, l]) => (
              <label key={k} style={{ fontSize: 12.5, color: '#374151' }}>{l} (₹)
                <input type="number" style={inp} value={data.target[k] ?? ''} onChange={e => setT(k, e.target.value)} /></label>
            ))}
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 760 }}>
              <thead><tr><th style={th}>Month</th>{HEADS.map(([k, l]) => <th key={k} style={{ ...th, textAlign: 'right' }}>{l}</th>)}</tr></thead>
              <tbody>{data.rows.map((r, i) => (
                <tr key={r.month}><td style={td}>{monthLabel(r.month)} {r.month.slice(0, 4)}</td>
                  {HEADS.map(([k]) => <td key={k} style={{ padding: 4 }}><input type="number" style={inp} value={r[k]} onChange={e => setCell(i, k, e.target.value)} /></td>)}</tr>
              ))}</tbody>
            </table>
          </div>
          <p style={{ ...sub, marginTop: 14 }}>Year-end balance sheet (for return on investment), as at 31 March {Number(year.slice(0, 4)) + 1}:</p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
            {[['total_assets', 'Total assets'], ['current_liabilities', 'Current liabilities'], ['total_equity', 'Total equity (capital + reserves)']].map(([k, l]) => (
              <label key={k} style={{ fontSize: 12.5, color: '#374151' }}>{l} (₹)
                <input type="number" style={inp} value={data.yearly[k] ?? ''} onChange={e => setY(k, e.target.value)} /></label>
            ))}
          </div>
          {msg && <p style={{ color: '#dc2626', fontSize: 13 }}>{msg}</p>}
          <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
            <button className="pulse-btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save inputs'}</button>
          </div>
        </>
      )}
    </div>
  );
}
