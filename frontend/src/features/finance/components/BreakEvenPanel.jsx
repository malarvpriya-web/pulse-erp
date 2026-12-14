import { useEffect, useMemo, useState } from 'react';
import {
  ComposedChart, LineChart, Line, Bar, Cell, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid, ReferenceLine,
} from 'recharts';
import api from '@/services/api/client';

/**
 * Break-even — Finance Dashboard tab (10 Dec 26, owner: "how much we have to
 * sell each month, in money and in quantity, to cover the operating expenses —
 * the no-profit, no-loss point — and how far above it we are").
 *
 * GET /finance/analysis/break-even?fy= (breakEven.service.js, the posted ledger;
 * Fixed / Variable from each expense account in Chart of Accounts):
 *   break-even sales and units per month and year, cash break-even, margin of
 *   safety, this month's progress, each month against the line and the Sales
 *   targets, units per product, the sales each department's fixed cost needs.
 * The profit target and what-if sliders are worked out here, on those figures.
 */
const inr = (v) => {
  if (v == null || Number.isNaN(Number(v))) return '—';
  const n = Number(v); const a = Math.abs(n);
  const s = a >= 1e7 ? `${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${(a / 1e5).toFixed(2)} L` : a.toLocaleString('en-IN', { maximumFractionDigits: 0 });
  return `${n < 0 ? '−' : ''}₹${s}`;
};
const num = (v) => (v == null ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 }));
const mon = (k) => new Date(`${k}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' });
const fyNow = () => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${y + 1}`; };
const card = { background: '#fff', border: '1px solid #ece9f8', borderRadius: 12, padding: 16, minWidth: 0 };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 12, color: '#6b7280', borderBottom: '1px solid #eef0f3', whiteSpace: 'nowrap', fontWeight: 600 };
const td = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid #f3f4f6' };
const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const thR = { ...th, textAlign: 'right' };
const hint = { fontSize: 12, color: '#6b7280' };
const STATUS = {
  above: { text: 'Above break-even', color: '#15803d', bg: '#dcfce7' },
  below: { text: 'Below break-even', color: '#b91c1c', bg: '#fee2e2' },
  running: { text: 'This month', color: '#6B3FDB', bg: '#ede9fe' },
  future: { text: '—', color: '#9ca3af', bg: 'transparent' },
  empty: { text: 'Nothing posted', color: '#9ca3af', bg: 'transparent' },
  loss: { text: 'Cannot break even', color: '#b91c1c', bg: '#fee2e2' },
};

function Tile({ label, value, sub, tone }) {
  return (
    <div style={card}>
      <div style={hint}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: tone }}>{value}</div>
      {sub && <div style={hint}>{sub}</div>}
    </div>
  );
}

function Slider({ label, value, onChange, min, max, step, show }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
      <span style={{ display: 'flex', justifyContent: 'space-between' }}><span>{label}</span><b style={{ fontVariantNumeric: 'tabular-nums' }}>{show(value)}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(Number(e.target.value))} aria-label={label} style={{ accentColor: 'var(--color-primary, #6B3FDB)' }} />
    </label>
  );
}

export default function BreakEvenPanel() {
  const [fy, setFy] = useState(fyNow());
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [profitTarget, setProfitTarget] = useState('');
  const [priceChg, setPriceChg] = useState(0);      // % change in selling price
  const [fixedChg, setFixedChg] = useState(0);      // ₹ per month added to fixed cost
  const [varChg, setVarChg] = useState(0);          // points added to the variable-cost %

  useEffect(() => {
    let live = true; setD(null); setErr('');
    api.get('/finance/analysis/break-even', { params: { fy } })
      .then(r => { if (live) setD(r.data); })
      .catch(e => { if (live) setErr(e.response?.data?.error || 'Break-even could not be loaded.'); });
    return () => { live = false; };
  }, [fy]);
  const fyOptions = useMemo(() => { const y = Number(fyNow().slice(0, 4)); return [y - 2, y - 1, y].map(s => `${s}-${s + 1}`); }, []);

  // What-if: a price change keeps cost per unit, so the variable % moves with it.
  const sim = useMemo(() => {
    if (!d) return null;
    const c = d.company;
    const vr0 = (c.variable_ratio ?? 0) / 100;
    const vr = Math.max(0, (vr0 + varChg / 100) / (1 + priceChg / 100));
    const cm = 1 - vr;
    const fixed = Math.max(0, c.fixed_pm + fixedChg);
    const be = cm > 0 ? fixed / cm : null;
    const price = d.units.avg_price ? d.units.avg_price * (1 + priceChg / 100) : null;
    const p = Number(profitTarget) || 0;
    const need = cm > 0 ? (fixed + p) / cm : null;
    const changed = priceChg || fixedChg || varChg;
    return {
      vr, cm, fixed, be, price, changed,
      beUnits: be != null && price ? Math.ceil(be / price) : null,
      need, needUnits: need != null && price ? Math.ceil(need / price) : null,
      needYear: need != null ? need * 12 : null,
      gap: need != null ? need - c.revenue_pm : null,
    };
  }, [d, priceChg, fixedChg, varChg, profitTarget]);

  if (err) return <div style={{ ...card, color: '#b91c1c' }}>{err}</div>;
  if (!d) return <div style={{ ...card, color: '#6b7280' }}>Loading break-even…</div>;
  const c = d.company;
  if (!d.basis.count) return <div style={{ ...card, color: '#6b7280' }}>Nothing is posted in FY {d.financial_year} yet — break-even needs at least one month of sales and costs in the books.</div>;

  const cur = d.months.find(m => m.status === 'running');
  const be = sim.be;
  const mos = be != null && c.revenue_pm > 0 ? (c.revenue_pm - be) / c.revenue_pm * 100 : null;
  const top = Math.max(c.revenue_pm, be || 0) * 1.6 || 100000;
  const curve = Array.from({ length: 11 }, (_, i) => {
    const s = top * i / 10;
    return { sales: Math.round(s), Sales: Math.round(s), 'Total cost': Math.round(sim.fixed + s * sim.vr), 'Fixed cost': Math.round(sim.fixed) };
  });
  const monthChart = d.months.filter(m => m.status !== 'future').map(m => ({ ...m, name: mon(m.month) }));
  const basisText = `${mon(d.basis.from)} – ${mon(d.basis.to)} (${d.basis.count} month${d.basis.count === 1 ? '' : 's'}${d.basis.partial ? ', running month included' : ''})`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ fontSize: 13, color: '#4b5563' }}>
          Averages of {basisText}, from the posted books, before GST. Fixed or variable comes from each expense account in Chart of Accounts.
        </div>
        <select value={fy} onChange={e => setFy(e.target.value)} aria-label="Financial year" style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '7px 10px' }}>
          {fyOptions.map(o => <option key={o} value={o}>FY {o}</option>)}
        </select>
      </div>

      {!c.reachable && (
        <div style={{ ...card, background: '#fee2e2', borderColor: '#fecaca', color: '#991b1b' }}>
          Variable cost is equal to or more than sales, so no level of sales covers the fixed cost. Prices or variable cost have to change first.
        </div>
      )}
      {d.targets.below_break_even && (
        <div style={{ ...card, background: '#fef3c7', borderColor: '#fde68a', color: '#92400e', fontSize: 13 }}>
          This year's Sales targets add up to {inr(d.targets.year)} ({d.targets.source === 'company' ? 'company target' : 'salespeople added up'}) — below the {inr(c.break_even_year)} needed to break even. Meeting every target would still leave a loss.
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
        <Tile label="Break-even sales — per month" value={inr(c.break_even_pm)} sub="No profit, no loss" />
        <Tile label="Break-even sales — per year" value={inr(c.break_even_year)} sub={`Fixed cost ${inr(c.fixed_pm)} a month`} />
        <Tile label="Break-even quantity — per month" value={d.units.break_even_units_pm == null ? '—' : `${num(d.units.break_even_units_pm)} units`} sub={d.units.avg_price ? `At an average ${inr(d.units.avg_price)} a unit` : 'No order lines yet'} />
        <Tile label="Average sales — per month" value={inr(c.revenue_pm)} sub={`Profit ${inr(c.profit_pm)} a month`} tone={c.profit_pm < 0 ? '#b91c1c' : undefined} />
        <Tile label="Margin of safety" value={c.margin_of_safety_pct == null ? '—' : `${num(c.margin_of_safety_pct)}%`}
          sub={c.break_even_pm != null ? `Sales can fall ${inr(c.revenue_pm - c.break_even_pm)} a month before a loss` : ''}
          tone={c.margin_of_safety_pct == null ? undefined : c.margin_of_safety_pct < 0 ? '#b91c1c' : c.margin_of_safety_pct < 15 ? '#b45309' : '#15803d'} />
        <Tile label="Contribution per ₹100 of sales" value={c.cm_ratio == null ? '—' : `₹${num(c.cm_ratio)}`} sub={`Variable cost takes ₹${num(c.variable_ratio)}`} />
        <Tile label="Cash break-even — per month" value={inr(c.cash_break_even_pm)} sub={`Leaves out depreciation (${inr(c.depreciation_pm)} a month)`} />
        <Tile label="Operating leverage" value={c.operating_leverage == null ? '—' : `${num(c.operating_leverage)}×`} sub={c.operating_leverage == null ? 'Not in profit' : `1% more sales → ${num(c.operating_leverage)}% more profit`} />
      </div>

      {cur && c.break_even_pm != null && (
        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
            <div style={{ fontWeight: 700 }}>{mon(cur.month)} so far — day {cur.days_gone} of {cur.days_in_month}</div>
            <div style={{ fontSize: 13, color: cur.revenue >= cur.pace_needed ? '#15803d' : '#b91c1c', fontWeight: 600 }}>
              {cur.revenue >= c.break_even_pm ? 'Break-even reached — everything from here is profit'
                : cur.revenue >= cur.pace_needed ? 'On pace for break-even' : `Behind pace — ${inr(cur.pace_needed - cur.revenue)} short of where it should be today`}
            </div>
          </div>
          <div style={{ position: 'relative', height: 14, background: '#f3f4f6', borderRadius: 7, overflow: 'hidden' }} aria-label={`${num(cur.reached_pct)}% of break-even reached`}>
            <div style={{ width: `${Math.min(100, cur.reached_pct || 0)}%`, height: '100%', background: cur.revenue >= cur.pace_needed ? '#16a34a' : '#ef4444' }} />
            <div title="Where sales should be today" style={{ position: 'absolute', top: 0, bottom: 0, left: `${Math.min(100, cur.days_gone / cur.days_in_month * 100)}%`, width: 2, background: '#111827' }} />
          </div>
          <div style={{ ...hint, marginTop: 6 }}>
            {inr(cur.revenue)} sold of {inr(c.break_even_pm)} ({num(cur.reached_pct)}%) · {inr(cur.still_to_sell)} still to sell
            {d.units.avg_price ? ` (about ${Math.ceil(cur.still_to_sell / d.units.avg_price)} units)` : ''} · the black mark is where sales should be today
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>Profit target — what we have to sell</div>
          <div style={{ ...hint, marginBottom: 10 }}>Type the profit you want each month. It uses the what-if settings on the right.</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 12 }}>
            Profit wanted per month ₹
            <input type="number" min="0" step="10000" value={profitTarget} onChange={e => setProfitTarget(e.target.value)} placeholder="e.g. 500000" aria-label="Profit wanted per month"
              style={{ width: 160, textAlign: 'right', border: '1px solid #e5e7eb', borderRadius: 6, padding: '6px 8px' }} />
          </label>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              <tr><td style={td}>Sales needed per month</td><td style={{ ...tdR, fontWeight: 700 }}>{inr(sim.need)}</td></tr>
              <tr><td style={td}>Units needed per month</td><td style={{ ...tdR, fontWeight: 700 }}>{sim.needUnits == null ? '—' : `${num(sim.needUnits)} units`}</td></tr>
              <tr><td style={td}>Sales needed per year</td><td style={tdR}>{inr(sim.needYear)}</td></tr>
              <tr><td style={td}>Against average sales now ({inr(c.revenue_pm)})</td>
                <td style={{ ...tdR, color: sim.gap > 0 ? '#b91c1c' : '#15803d', fontWeight: 600 }}>{sim.gap == null ? '—' : sim.gap > 0 ? `${inr(sim.gap)} more a month` : `Already ${inr(-sim.gap)} ahead`}</td></tr>
            </tbody>
          </table>
        </div>
        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>What if…</div>
            {sim.changed ? <button type="button" className="pulse-btn-secondary" onClick={() => { setPriceChg(0); setFixedChg(0); setVarChg(0); }}>Reset</button> : null}
          </div>
          <div style={{ ...hint, marginBottom: 10 }}>Try a price change, a new hire or rent (fixed cost) or a cost change, and see the new break-even. Nothing is saved.</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Slider label="Selling price change" value={priceChg} onChange={setPriceChg} min={-30} max={30} step={1} show={v => `${v > 0 ? '+' : ''}${v}%`} />
            <Slider label="Fixed cost change per month" value={fixedChg} onChange={setFixedChg} min={-Math.round(c.fixed_pm / 2 / 10000) * 10000} max={Math.max(500000, Math.round(c.fixed_pm / 10000) * 10000)} step={10000} show={v => `${v > 0 ? '+' : ''}${inr(v)}`} />
            <Slider label="Variable cost change (points of sales)" value={varChg} onChange={setVarChg} min={-20} max={20} step={1} show={v => `${v > 0 ? '+' : ''}${v} pts`} />
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 12 }}>
            <thead><tr><th style={th} /><th style={thR}>Now</th><th style={thR}>What if</th></tr></thead>
            <tbody>
              <tr><td style={td}>Break-even per month</td><td style={tdR}>{inr(c.break_even_pm)}</td><td style={{ ...tdR, fontWeight: 700 }}>{inr(sim.be)}</td></tr>
              <tr><td style={td}>Break-even units per month</td><td style={tdR}>{num(d.units.break_even_units_pm)}</td><td style={{ ...tdR, fontWeight: 700 }}>{num(sim.beUnits)}</td></tr>
              <tr><td style={td}>Contribution per ₹100</td><td style={tdR}>₹{num(c.cm_ratio)}</td><td style={tdR}>₹{num(sim.cm * 100)}</td></tr>
              <tr><td style={td}>Margin of safety</td><td style={tdR}>{num(c.margin_of_safety_pct)}%</td><td style={{ ...tdR, color: mos != null && mos < 0 ? '#b91c1c' : undefined }}>{mos == null ? '—' : `${num(mos)}%`}</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>Break-even chart — one month</div>
          <div style={{ ...hint, marginBottom: 8 }}>Where the sales line crosses total cost is break-even: left of it is loss, right of it is profit.{sim.changed ? ' Showing the what-if settings.' : ''}</div>
          <div style={{ width: '100%', height: 280 }}>
            <ResponsiveContainer>
              <LineChart data={curve} margin={{ top: 8, right: 16, left: 8, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
                <XAxis dataKey="sales" type="number" domain={[0, top]} tickFormatter={inr} tick={{ fontSize: 11 }} />
                <YAxis tickFormatter={inr} tick={{ fontSize: 11 }} width={70} />
                <Tooltip formatter={(v) => inr(v)} labelFormatter={(v) => `Sales ${inr(v)}`} />
                <Legend />
                <Line dataKey="Sales" stroke="#6B3FDB" strokeWidth={2} dot={false} />
                <Line dataKey="Total cost" stroke="#ef4444" strokeWidth={2} dot={false} />
                <Line dataKey="Fixed cost" stroke="#94a3b8" strokeDasharray="5 4" dot={false} />
                {be != null && <ReferenceLine x={be} stroke="#111827" strokeDasharray="3 3" label={{ value: `Break-even ${inr(be)}`, position: 'insideTopLeft', fontSize: 11 }} />}
                <ReferenceLine x={c.revenue_pm} stroke="#16a34a" strokeDasharray="3 3" label={{ value: `Now ${inr(c.revenue_pm)}`, position: 'insideBottomRight', fontSize: 11, fill: '#15803d' }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>Each month against break-even</div>
          <div style={{ ...hint, marginBottom: 8 }}>Green: above break-even. Red: below. Dashed line: break-even. Orange: Sales targets.</div>
          <div style={{ width: '100%', height: 280 }}>
            <ResponsiveContainer>
              <ComposedChart data={monthChart} margin={{ top: 8, right: 8, left: 8, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis tickFormatter={inr} tick={{ fontSize: 11 }} width={70} />
                <Tooltip formatter={(v, k) => [inr(v), k]} />
                <Legend />
                <Bar dataKey="revenue" name="Sales">
                  {monthChart.map(m => <Cell key={m.month} fill={m.status === 'running' ? '#a78bfa' : m.status === 'below' || m.status === 'loss' ? '#ef4444' : '#16a34a'} />)}
                </Bar>
                {d.targets.source && <Line dataKey="target" name="Target" stroke="#f59e0b" strokeWidth={2} dot={{ r: 2 }} />}
                {c.break_even_pm != null && <ReferenceLine y={c.break_even_pm} stroke="#111827" strokeDasharray="5 4" label={{ value: 'Break-even', position: 'insideTopLeft', fontSize: 11 }} />}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>Month by month</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Month</th><th style={thR}>Sales</th><th style={thR}>Variable cost</th><th style={thR}>Fixed cost</th><th style={thR}>Profit</th>
              <th style={thR}>Above / below break-even</th>{d.targets.source && <th style={thR}>Sales target</th>}<th style={th}>Status</th>
            </tr></thead>
            <tbody>{d.months.filter(m => m.status !== 'future').map(m => {
              const st = STATUS[m.status] || STATUS.future;
              const diff = c.break_even_pm == null ? null : m.revenue - c.break_even_pm;
              return (
                <tr key={m.month}>
                  <td style={{ ...td, fontWeight: 600 }}>{mon(m.month)}</td>
                  <td style={tdR}>{inr(m.revenue)}</td><td style={tdR}>{inr(m.variable)}</td><td style={tdR}>{inr(m.fixed)}</td>
                  <td style={{ ...tdR, color: m.profit < 0 ? '#b91c1c' : undefined }}>{inr(m.profit)}</td>
                  <td style={{ ...tdR, color: m.status === 'running' ? '#6b7280' : diff < 0 ? '#b91c1c' : '#15803d' }}>{diff == null || m.status === 'empty' ? '—' : m.status === 'running' ? `${inr(-diff)} to go` : `${diff >= 0 ? '+' : ''}${inr(diff)}`}</td>
                  {d.targets.source && <td style={tdR}>{inr(m.target)}</td>}
                  <td style={td}><span style={{ padding: '2px 8px', borderRadius: 10, fontSize: 12, fontWeight: 600, color: st.color, background: st.bg }}>{st.text}</span></td>
                </tr>);
            })}</tbody>
          </table>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Quantity — units to sell, by product</div>
        <div style={{ ...hint, marginBottom: 8 }}>From sales orders this year: average price after discount, before GST. Each product's units are its share of break-even sales. Cost per unit uses the company variable-cost ratio; the item's standard cost is shown for reference.</div>
        {d.products.length === 0 ? <div style={{ fontSize: 13, color: '#6b7280' }}>No sales order lines this year.</div> : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr>
                <th style={th}>Product</th><th style={thR}>Share of sales</th><th style={thR}>Average price</th><th style={thR}>Variable cost / unit</th>
                <th style={thR}>Contribution / unit</th><th style={thR}>Standard cost</th><th style={thR}>Selling now / month</th>
                <th style={thR}>Break-even units / month</th><th style={thR}>Break-even units / year</th>
              </tr></thead>
              <tbody>{d.products.map(p => (
                <tr key={p.item_id ?? p.item}>
                  <td style={td}><b>{p.item}</b>{p.item_code ? <span style={{ color: '#9ca3af' }}> · {p.item_code}</span> : null}</td>
                  <td style={tdR}>{num(p.share_pct)}%</td><td style={tdR}>{inr(p.avg_price)}</td><td style={tdR}>{inr(p.variable_cost_unit)}</td>
                  <td style={tdR}>{inr(p.contribution_unit)}</td><td style={{ ...tdR, color: '#6b7280' }}>{inr(p.standard_cost)}</td>
                  <td style={tdR}>{num(p.units_sold_pm)} {p.unit}</td>
                  <td style={{ ...tdR, fontWeight: 700, color: p.break_even_units_pm != null && p.units_sold_pm < p.break_even_units_pm ? '#b91c1c' : undefined }}>{num(p.break_even_units_pm)} {p.unit}</td>
                  <td style={tdR}>{num(p.break_even_units_year)} {p.unit}</td>
                </tr>))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {d.targets.breakdown?.length > 0 && (() => {
        const months = d.months.map(m => m.month);
        const nowKey = (d.months.find(m => m.status === 'running') || {}).month;
        const lvl = { whole: 'Company / business unit', region: 'Regional manager', team: "Manager's team", individual: 'Salesperson' };
        return (
          <div style={card}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>Sales targets against break-even — month by month</div>
            <div style={{ ...hint, marginBottom: 8 }}>
              Targets from Sales → Sales Targets. A quarterly target counts a third each month, a yearly one a twelfth. Break-even is {inr(c.break_even_pm)} a month.
              The total compared with break-even is the company target when one is set, otherwise the salespeople added up. Region and team targets are not added: they are made of their members' targets.
              Months where that total is below break-even are red.
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr>
                  <th style={th}>Target holder</th>
                  {months.map(m => <th key={m} style={{ ...thR, color: m === nowKey ? 'var(--color-primary, #6B3FDB)' : th.color }}>{new Date(`${m}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short' })}</th>)}
                  <th style={thR}>Year</th>
                </tr></thead>
                <tbody>
                  {d.targets.breakdown.map((b, i) => (
                    <tr key={i}>
                      <td style={td}><b>{b.name}</b><div style={{ fontSize: 11, color: '#9ca3af' }}>{lvl[b.level]} · set {b.periods}</div></td>
                      {months.map(m => <td key={m} style={{ ...tdR, fontSize: 12 }}>{b.months[m] ? `${(b.months[m] / 1e5).toFixed(1)}L` : '—'}</td>)}
                      <td style={{ ...tdR, fontWeight: 600 }}>{inr(b.year)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td style={{ ...td, fontWeight: 700 }}>Total set against break-even<div style={{ fontSize: 11, color: '#9ca3af', fontWeight: 400 }}>{d.targets.source === 'company' ? 'company target' : 'salespeople added up'}</div></td>
                    {d.months.map(m => {
                      const below = m.target != null && c.break_even_pm != null && m.target < c.break_even_pm;
                      return <td key={m.month} style={{ ...tdR, fontSize: 12, fontWeight: 700, color: below ? '#b91c1c' : '#15803d' }}>{m.target == null ? '—' : `${(m.target / 1e5).toFixed(1)}L`}</td>;
                    })}
                    <td style={{ ...tdR, fontWeight: 700 }}>{inr(d.targets.year)}</td>
                  </tr>
                  <tr>
                    <td style={{ ...td, color: '#6b7280' }}>Break-even</td>
                    {months.map(m => <td key={m} style={{ ...tdR, fontSize: 12, color: '#6b7280' }}>{c.break_even_pm == null ? '—' : `${(c.break_even_pm / 1e5).toFixed(1)}L`}</td>)}
                    <td style={{ ...tdR, color: '#6b7280' }}>{inr(c.break_even_year)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        );
      })()}

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Which department's costs need how much sales</div>
        <div style={{ ...hint, marginBottom: 8 }}>
          Every department's fixed cost (salaries, rent …) has to be paid out of sales. Of each ₹100 sold, ₹{num(c.cm_ratio)} is left after variable cost to pay for it.
          {d.departments[0]?.sales_to_cover_pm != null && <> So {d.departments[0].department}'s fixed cost of {inr(d.departments[0].fixed_pm)} a month needs {inr(d.departments[0].sales_to_cover_pm)} of sales just to pay for itself.</>}
          {' '}The rows add up to the break-even.
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Department</th><th style={thR}>Its fixed cost a month</th><th style={thR}>Sales needed to pay for it</th><th style={thR}>Share of break-even</th></tr></thead>
            <tbody>{d.departments.filter(x => x.fixed_pm > 0).map(x => (
              <tr key={x.department}>
                <td style={{ ...td, fontWeight: 600 }}>{x.department}</td>
                <td style={tdR}>{inr(x.fixed_pm)}</td>
                <td style={{ ...tdR, fontWeight: 600 }}>{inr(x.sales_to_cover_pm)}</td>
                <td style={tdR}>{x.share_of_break_even_pct == null ? '—' : `${num(x.share_of_break_even_pct)}%`}</td>
              </tr>))}
              <tr><td style={{ ...td, fontWeight: 700 }}>Total = break-even</td><td style={{ ...tdR, fontWeight: 700 }}>{inr(c.fixed_pm)}</td><td style={{ ...tdR, fontWeight: 700 }}>{inr(c.break_even_pm)}</td><td style={{ ...tdR, fontWeight: 700 }}>100%</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div style={hint}>An alert goes to Finance approvers when this month's sales fall behind break-even pace (from the 15th) and when a month closes below break-even. To change what counts as fixed or variable, edit the expense account in Chart of Accounts.</div>
    </div>
  );
}
