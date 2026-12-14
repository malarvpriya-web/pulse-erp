import { useEffect, useMemo, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, CartesianGrid } from 'recharts';
import api from '@/services/api/client';

/**
 * Cost Analysis — Finance Dashboard tab for the super admin and finance manager
 * (3 Dec 26, owner: "analyse everything, this year against last year").
 *
 * GET /finance/analysis/costs?fy= (costAnalysis.service.js, the posted ledger):
 *   where the money goes by cost group, fixed against variable, each
 *   department's spend with headcount and cost per head, a hiring planner,
 *   spend by month, projects, and travel against sales per department and per
 *   person — so a high-travel, low-sales pattern stands out.
 */
const GROUP_COLOR = {
  salaries: '#6B3FDB', production: '#0ea5e9', administration: '#f59e0b', selling: '#ef4444',
  finance: '#64748b', depreciation: '#10b981', tax: '#a855f7',
};
const SHORT = { salaries: 'Salaries', production: 'Production', administration: 'Administration', selling: 'Selling & travel', finance: 'Finance cost', depreciation: 'Depreciation', tax: 'Tax' };
const inr = (v) => {
  const n = Number(v) || 0; const a = Math.abs(n);
  const s = a >= 1e7 ? `${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${(a / 1e5).toFixed(2)} L` : a.toLocaleString('en-IN', { maximumFractionDigits: 0 });
  return `${n < 0 ? '−' : ''}₹${s}`;
};
const chg = (p, invert = false) => {
  if (p == null) return <span style={{ color: '#9ca3af' }}>new</span>;
  const up = p > 0; const bad = invert ? !up : up;
  return <span style={{ color: p === 0 ? '#6b7280' : bad ? '#b91c1c' : '#15803d', fontWeight: 600 }}>{up ? '▲' : p < 0 ? '▼' : ''} {Math.abs(p)}%</span>;
};
const fmtD = (v) => (v ? new Date(v + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '');
const fyNow = () => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${y + 1}`; };
const card = { background: '#fff', border: '1px solid #ece9f8', borderRadius: 12, padding: 16, minWidth: 0 };
const th = { textAlign: 'left', padding: '8px 10px', fontSize: 12, color: '#6b7280', borderBottom: '1px solid #eef0f3', whiteSpace: 'nowrap', fontWeight: 600 };
const td = { padding: '8px 10px', fontSize: 13, borderBottom: '1px solid #f3f4f6' };
const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const thR = { ...th, textAlign: 'right' };

export default function CostAnalysisPanel() {
  const [fy, setFy] = useState(fyNow());
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [hires, setHires] = useState({});   // department → planned new people next year
  useEffect(() => {
    let live = true; setD(null); setErr('');
    api.get('/finance/analysis/costs', { params: { fy } })
      .then(r => { if (live) setD(r.data); })
      .catch(e => { if (live) setErr(e.response?.data?.error || 'Cost analysis could not be loaded.'); });
    return () => { live = false; };
  }, [fy]);

  const fyOptions = useMemo(() => { const y = Number(fyNow().slice(0, 4)); return [y - 2, y - 1, y].map(s => `${s}-${s + 1}`); }, []);
  // Months of the year with any posted figure, to scale this year's salaries to a full year.
  const elapsed = useMemo(() => {
    if (!d) return 12;
    const n = d.months.filter(m => Object.entries(m).some(([k, v]) => k !== 'month' && v)).length;
    return Math.max(1, n || 12);
  }, [d]);

  if (err) return <div style={{ ...card, color: '#b91c1c' }}>{err}</div>;
  if (!d) return <div style={{ ...card, color: '#6b7280' }}>Loading cost analysis…</div>;
  const s = d.summary;
  const groupChart = d.groups.filter(g => g.amount || g.last).map(g => ({ name: SHORT[g.group], [`FY ${d.previous_year}`]: g.last, [`FY ${d.financial_year}`]: g.amount }));
  const monthChart = d.months.map(m => ({ ...m, month: new Date(`${m.month}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'short' }) }));
  const plan = d.departments.filter(x => x.department !== 'Not tagged').map(x => {
    const annualSal = x.salaries * 12 / elapsed;
    const perHead = x.headcount ? annualSal / x.headcount : 0;
    const n = Number(hires[x.department]) || 0;
    return { ...x, annualSal, perHead, n, extra: perHead * n };
  });
  const planTotal = plan.reduce((t, x) => t + x.annualSal + x.extra, 0);
  const tile = (label, a, b, p, invert) => (
    <div style={card}>
      <div style={{ fontSize: 12, color: '#6b7280' }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{inr(a)}</div>
      <div style={{ fontSize: 12, color: '#6b7280' }}>Last year {inr(b)} · {chg(p, invert)}</div>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ fontSize: 13, color: '#4b5563' }}>{d.compared?.like_for_like ? <>FY {d.financial_year} so far (to {fmtD(d.compared.this_to)}) compared with the same months of FY {d.previous_year} (to {fmtD(d.compared.last_to)})</> : <>FY {d.financial_year} compared with FY {d.previous_year}</>}, from the posted books. Amounts are before GST.</div>
        <select value={fy} onChange={e => setFy(e.target.value)} aria-label="Financial year" style={{ border: '1px solid #e5e7eb', borderRadius: 8, padding: '7px 10px' }}>
          {fyOptions.map(o => <option key={o} value={o}>FY {o}</option>)}
        </select>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
        {tile('Sales (revenue)', s.revenue, s.revenue_last, s.revenue_change_pct, true)}
        {tile('Total spending', s.expense, s.expense_last, s.expense_change_pct)}
        {tile('Profit', s.profit, s.profit_last, s.profit_change_pct, true)}
        {tile('Fixed costs', s.fixed, s.fixed_last, s.fixed_last ? Math.round((s.fixed - s.fixed_last) / Math.abs(s.fixed_last) * 1000) / 10 : null)}
        {tile('Variable costs', s.variable, s.variable_last, s.variable_last ? Math.round((s.variable - s.variable_last) / Math.abs(s.variable_last) * 1000) / 10 : null)}
        <div style={card}>
          <div style={{ fontSize: 12, color: '#6b7280' }}>Travel</div>
          <div style={{ fontSize: 20, fontWeight: 700 }}>{inr(s.travel)}</div>
          <div style={{ fontSize: 12, color: '#6b7280' }}>{s.travel_pct_of_sales == null ? 'No sales yet' : `${s.travel_pct_of_sales}% of sales`} · last year {inr(s.travel_last)}</div>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Where the money goes — this year against last</div>
          <div style={{ width: '100%', height: 260 }}>
            <ResponsiveContainer>
              <BarChart data={groupChart} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} interval={0} />
                <YAxis tickFormatter={inr} tick={{ fontSize: 11 }} width={70} />
                <Tooltip formatter={(v) => inr(v)} />
                <Legend />
                <Bar dataKey={`FY ${d.previous_year}`} fill="#cbd5e1" />
                <Bar dataKey={`FY ${d.financial_year}`} fill="#6B3FDB" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Spending by month, by group</div>
          <div style={{ width: '100%', height: 260 }}>
            <ResponsiveContainer>
              <BarChart data={monthChart} margin={{ top: 4, right: 8, left: 8, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef0f3" />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis tickFormatter={inr} tick={{ fontSize: 11 }} width={70} />
                <Tooltip formatter={(v, k) => [inr(v), SHORT[k] || k]} />
                <Legend formatter={(k) => SHORT[k] || k} />
                {Object.keys(GROUP_COLOR).map(g => <Bar key={g} dataKey={g} stackId="a" fill={GROUP_COLOR[g]} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 8 }}>Cost groups</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Group</th><th style={thR}>This year</th><th style={thR}>Last year</th><th style={thR}>Change</th><th style={thR}>% of sales</th></tr></thead>
            <tbody>{d.groups.map(g => (
              <tr key={g.group}>
                <td style={td}><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: GROUP_COLOR[g.group], marginRight: 8 }} />{g.label}</td>
                <td style={tdR}>{inr(g.amount)}</td><td style={tdR}>{inr(g.last)}</td><td style={tdR}>{chg(g.change_pct)}</td>
                <td style={tdR}>{g.pct_of_revenue == null ? '—' : `${g.pct_of_revenue}%`}</td>
              </tr>))}
            </tbody>
          </table>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Departments — spend, people and travel</div>
        <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>Travel % of sales is the department's travel against the sales booked to it. A department that travels a lot and sells little is worth asking about.</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Department</th><th style={thR}>Spent</th><th style={thR}>Last year</th><th style={thR}>Change</th>
              <th style={thR}>People</th><th style={thR}>Salaries</th><th style={thR}>Cost per head</th>
              <th style={thR}>Travel</th><th style={thR}>Sales</th><th style={thR}>Travel % of sales</th>
            </tr></thead>
            <tbody>{d.departments.map(x => (
              <tr key={x.department}>
                <td style={{ ...td, fontWeight: 600 }}>{x.department}</td>
                <td style={tdR}>{inr(x.expense)}</td><td style={tdR}>{inr(x.expense_last)}</td><td style={tdR}>{chg(x.expense_change_pct)}</td>
                <td style={tdR}>{x.headcount || '—'}</td><td style={tdR}>{inr(x.salaries)}</td><td style={tdR}>{x.cost_per_head == null ? '—' : inr(x.cost_per_head)}</td>
                <td style={tdR}>{inr(x.travel)}</td><td style={tdR}>{inr(x.revenue)}</td>
                <td style={{ ...tdR, color: x.travel > 0 && (x.travel_pct_of_sales == null || x.travel_pct_of_sales > 5) ? '#b91c1c' : undefined }}>
                  {x.travel_pct_of_sales == null ? (x.travel > 0 ? 'travel, no sales' : '—') : `${x.travel_pct_of_sales}%`}
                </td>
              </tr>))}
            </tbody>
          </table>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>Hiring planner — next year's staff cost</div>
        <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>This year's salaries scaled to a full year ({elapsed} month{elapsed === 1 ? '' : 's'} posted), plus the people you plan to add at the department's average cost per head. Type the number of new people per department.</div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th style={th}>Department</th><th style={thR}>People now</th><th style={thR}>Salaries (full year)</th><th style={thR}>Average per head</th><th style={thR}>New people</th><th style={thR}>Added cost</th><th style={thR}>Next year</th></tr></thead>
            <tbody>{plan.map(x => (
              <tr key={x.department}>
                <td style={{ ...td, fontWeight: 600 }}>{x.department}</td>
                <td style={tdR}>{x.headcount || '—'}</td><td style={tdR}>{inr(x.annualSal)}</td><td style={tdR}>{x.perHead ? inr(x.perHead) : '—'}</td>
                <td style={tdR}><input type="number" min="0" value={hires[x.department] ?? ''} aria-label={`New people in ${x.department}`}
                  onChange={e => setHires(h => ({ ...h, [x.department]: e.target.value }))} style={{ width: 70, textAlign: 'right', border: '1px solid #e5e7eb', borderRadius: 6, padding: '4px 6px' }} /></td>
                <td style={tdR}>{x.extra ? inr(x.extra) : '—'}</td><td style={{ ...tdR, fontWeight: 600 }}>{inr(x.annualSal + x.extra)}</td>
              </tr>))}
              <tr><td style={{ ...td, fontWeight: 700 }} colSpan={6}>Total staff cost next year</td><td style={{ ...tdR, fontWeight: 700 }}>{inr(planTotal)}</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 14 }}>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>People — travel claims against orders taken</div>
          {d.employees.length === 0 ? <div style={{ fontSize: 13, color: '#6b7280' }}>No travel claims or orders this year.</div> : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={th}>Person</th><th style={th}>Department</th><th style={thR}>Travel claimed</th><th style={thR}>Orders taken</th><th style={thR}>Travel % of orders</th></tr></thead>
                <tbody>{d.employees.map(e => (
                  <tr key={e.employee_id}>
                    <td style={td}>{e.name}</td><td style={td}>{e.department}</td>
                    <td style={tdR}>{inr(e.travel)} <span style={{ color: '#9ca3af' }}>({e.claims})</span></td>
                    <td style={tdR}>{inr(e.sales)} <span style={{ color: '#9ca3af' }}>({e.orders})</span></td>
                    <td style={{ ...tdR, color: e.travel > 0 && (e.travel_pct_of_sales == null || e.travel_pct_of_sales > 5) ? '#b91c1c' : undefined }}>
                      {e.travel_pct_of_sales == null ? (e.travel > 0 ? 'no orders' : '—') : `${e.travel_pct_of_sales}%`}</td>
                  </tr>))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <div style={card}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>Projects — cost, travel and income</div>
          {d.projects.length === 0 ? <div style={{ fontSize: 13, color: '#6b7280' }}>No spending is tagged to a project this year.</div> : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={th}>Project</th><th style={thR}>Cost</th><th style={thR}>of which travel</th><th style={thR}>Income</th></tr></thead>
                <tbody>{d.projects.map(p => (
                  <tr key={p.project_id}><td style={td}>{p.project}</td><td style={tdR}>{inr(p.expense)}</td><td style={tdR}>{inr(p.travel)}</td><td style={tdR}>{inr(p.revenue)}</td></tr>))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
