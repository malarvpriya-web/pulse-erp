/**
 * Sales → Targets & Commission → Commission.
 *
 * ONE system (owner, 9 Dec 26: "commission will be paid by the target
 * achieved"). Commission is the yearly incentive on target achievement:
 *   target    Sales → Targets (each person's yearly target)
 *   achieved  their sales orders, confirmed onwards, before GST, by order date
 *   rule      Sales → Settings → Commission rules: variable pay (a % of fixed salary
 *             by CTC band, paid × achievement % from 60% up) or achievement slabs
 *   paid      Payroll adds it to salary after 31 March, through that month's approval.
 * The same figures as Payroll → Yearly sales incentive and My Dashboard.
 *
 * The separate per-order plans / payouts screen is retired (it would pay a
 * second time). Its old rows are kept in the database as history.
 * Old screen: _backups/CommissionManagement_before_merge_2026-12-09.jsx.
 */
import { useCallback, useEffect, useState } from 'react';
import { Coins } from 'lucide-react';
import api from '@/services/api/client';

const fmt = (n) => `₹${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
const fyStartOf = (d = new Date()) => (d.getMonth() + 1 >= 4 ? d.getFullYear() : d.getFullYear() - 1);
const fyLabel = (y) => `FY ${y}-${String(y + 1).slice(2)}`;
const slabText = (s) => {
  if (!s) return '—';
  const range = `${s.from_pct}%${s.to_pct != null ? ` to ${s.to_pct}%` : ' and above'}`;
  const pays = s.type === 'fixed' ? fmt(s.amount) : s.type === 'pct_sales' ? `${s.amount}% of sales` : `${s.amount}% of salary`;
  return `${range} → ${pays}`;
};
const lakhs = (n) => `₹${(Number(n || 0) / 100000).toLocaleString('en-IN', { maximumFractionDigits: 2 })} L`;
const howText = (r) => (r.variable
  ? `${r.variable.variable_pct}% variable of fixed ${lakhs(r.variable.fixed)} = ${fmt(r.variable.variable)}`
  : slabText(r.slab));
const pctColor = (p) => (p == null ? '#9ca3af' : p >= 100 ? '#059669' : p >= 70 ? '#6d28d9' : '#dc2626');
const th = { padding: '10px 14px', textAlign: 'left', fontSize: 11, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '.04em' };
const td = { padding: '10px 14px', fontSize: 13, color: '#374151', borderTop: '1px solid #f3f4f6' };

export default function CommissionManagement() {
  const thisFy = fyStartOf();
  const [fy, setFy] = useState(thisFy);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { setData((await api.get('/sales/commission', { params: { fy } })).data || null); }
    catch (e) { setData(null); setError(e?.response?.data?.error || 'Could not load commission'); }
    finally { setLoading(false); }
  }, [fy]);
  useEffect(() => { load(); }, [load]);

  const rows = data?.rows || [];
  const slabs = data?.rule?.slabs || [];
  const rule = data?.rule || {};
  const variable = data?.method === 'variable_pay';
  const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const paid = rows.filter(r => r.added_to_payroll).reduce((s, r) => s + Number(r.added_to_payroll.amount || 0), 0);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: '#1a1a2e', display: 'flex', alignItems: 'center', gap: 8 }}>
          <Coins size={18} color="#6B3FDB" /> Commission on target achieved
        </h2>
        <select value={fy} onChange={e => setFy(Number(e.target.value))} aria-label="Financial year"
          style={{ padding: '6px 10px', border: '1px solid #e5e7eb', borderRadius: 8, fontSize: 12, background: '#fff', marginLeft: 'auto' }}>
          {[thisFy - 2, thisFy - 1, thisFy].map(y => <option key={y} value={y}>{fyLabel(y)}</option>)}
        </select>
      </div>

      <p style={{ fontSize: 12, color: '#6b7280', margin: '0 0 16px', lineHeight: 1.6 }}>
        Each salesperson's commission comes from their <strong>yearly target</strong> (Sales Targets tab) and what they <strong>achieved</strong> —
        their orders, confirmed onwards, before GST. The rule below turns the achievement % into commission. After 31 March, Payroll adds the amount to salary
        (Payroll → Yearly sales incentive), so it is paid once, through payroll approval.
      </p>

      <div style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: '12px 16px', marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: '#374151', marginBottom: 6 }}>Commission rules</div>
        {variable ? (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#374151', lineHeight: 1.7 }}>
            <li>Variable pay = a % of each person&apos;s fixed salary, by total CTC: {[...(rule.variable_bands || [])].sort((a, b) => a.from_ctc - b.from_ctc)
              .map(b => `${lakhs(b.from_ctc)}${b.to_ctc != null ? `–${lakhs(b.to_ctc)}` : ' and above'}: ${b.pct}%`).join(' · ')}</li>
            <li>Paid = variable pay × achievement %, from {rule.min_pct}% achieved{rule.cap_pct != null ? `, up to ${rule.cap_pct}%` : ', no upper limit'}. Below {rule.min_pct}%: nothing.</li>
            {rule.target_times_ctc != null && <li>Suggested target = {rule.target_times_ctc} × total CTC ÷ {rule.min_pct}%.</li>}
          </ul>
        ) : slabs.length ? (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#374151' }}>
            {[...slabs].sort((a, b) => Number(a.from_pct) - Number(b.from_pct)).map((s, i) => <li key={i}>{slabText(s)}</li>)}
          </ul>
        ) : (
          <div style={{ fontSize: 13, color: '#b45309' }}>No slabs are set yet, so nobody earns commission. Set them in Sales → Settings → Commission rules.</div>
        )}
        <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 6 }}>Edit them in Sales → Settings → Commission rules. Payroll pays from the same rules, so salary and commission follow one rule.</div>
      </div>

      {error && <div style={{ padding: '10px 14px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, color: '#991b1b', fontSize: 13, marginBottom: 14 }}>{error}</div>}

      {data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>
          {[
            ['Salespeople with a target', rows.length],
            [data.year_closed ? 'Commission for the year' : 'Commission so far', fmt(total)],
            ['Added to payroll', fmt(paid)],
            ['Year', data.year_closed ? `${data.fy_label} ended` : `${data.fy_label} running`],
          ].map(([l, v]) => (
            <div key={l} style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 14 }}>
              <div style={{ fontSize: 11, color: '#9ca3af', fontWeight: 600, textTransform: 'uppercase' }}>{l}</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#1f2937', marginTop: 4 }}>{v}</div>
            </div>
          ))}
        </div>
      )}

      <div style={{ background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, overflow: 'auto' }}>
        {loading ? (
          <div style={{ padding: 32, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>
        ) : rows.length === 0 ? (
          <div style={{ padding: 32, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
            {data && !data.sees_all ? 'You have no yearly target for this year.' : 'Nobody has a yearly target for this year. Set targets on the Sales Targets tab (Annual).'}
          </div>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ background: '#f9fafb' }}>
                {['Salesperson', 'Yearly target', ...(variable ? ['Suggested target'] : []), 'Achieved', 'Achievement', variable ? 'Variable pay' : 'Slab', 'Commission', 'Payroll'].map(h => <th key={h} style={th}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.employee_id}>
                  <td style={td}><strong>{r.name || '—'}</strong>{r.employee_code ? <span style={{ color: '#9ca3af', marginLeft: 6, fontSize: 11 }}>{r.employee_code}</span> : null}</td>
                  <td style={td}>{fmt(r.target)}</td>
                  {variable && <td style={{ ...td, color: '#6b7280' }}>{r.variable?.suggested_target != null ? fmt(r.variable.suggested_target) : '—'}</td>}
                  <td style={td}>{fmt(r.achieved)}</td>
                  <td style={{ ...td, fontWeight: 700, color: pctColor(r.pct) }}>{r.pct == null ? '—' : `${r.pct}%`}</td>
                  <td style={{ ...td, fontSize: 12 }}>{howText(r)}</td>
                  <td style={{ ...td, fontWeight: 700 }} title={r.basis}>{fmt(r.amount)}</td>
                  <td style={{ ...td, fontSize: 12 }}>
                    {r.added_to_payroll
                      ? <span style={{ color: '#059669' }}>Added {r.added_to_payroll.month}/{r.added_to_payroll.year}</span>
                      : <span style={{ color: '#9ca3af' }}>{data?.year_closed ? 'Not yet added' : 'After 31 March'}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
