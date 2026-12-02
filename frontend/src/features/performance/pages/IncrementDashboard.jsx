/**
 * Increment Dashboard (owner, 2026-11-26): for every financial year (Apr–Mar),
 * what the salary bill was, how much increment was given (amount and %), and
 * what it became after — plus the hikes approved but not in payroll yet,
 * departments, the people who got a hike that year, and each employee's CTC
 * year by year.
 *
 * GET /performance/increments/dashboard (backend services/incrementDashboard.js).
 * Super admin, HR and Finance (company-wide increment read).
 */
import { useEffect, useMemo, useState } from 'react';
import { IndianRupee, TrendingUp, Users, Clock, BarChart3 } from 'lucide-react';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
} from 'recharts';
import api from '@/services/api/client';
import { PageHero, PageShell } from '@/components/pulse-ui';
import ListFilters, { matchesSearch } from '../components/ListFilters';

// One hue, two steps: before (light) → after (brand). Planned = same hue, hatched look via opacity.
const C_BEFORE = '#c4b5fd';
const C_AFTER = '#6B3FDB';
const C_PLANNED = '#a78bfa';
const INK = '#374151';
const MUTED = '#6b7280';

const inr = (v) => (v == null ? '—' : `₹${Math.round(Number(v)).toLocaleString('en-IN')}`);
const lakh = (v) => {
  if (v == null) return '—';
  const n = Number(v);
  if (Math.abs(n) >= 1e7) return `₹${(n / 1e7).toFixed(2)} Cr`;
  if (Math.abs(n) >= 1e5) return `₹${(n / 1e5).toFixed(2)} L`;
  return inr(n);
};
const pct = (v) => (v == null ? '—' : `${Number(v)}%`);
const fmtDate = (d) => {
  if (!d) return '—';
  const x = new Date(`${String(d).slice(0, 10)}T00:00:00`);
  return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' });
};
const STATUS = { in_payroll: 'In payroll', with_finance: 'With Finance', proposal: 'Proposal', approved: 'Approved — not in payroll' };

const card = { background: '#fff', border: '1px solid #f0f0f4', borderRadius: 12, padding: 16 };
const th = { padding: '8px 10px', fontWeight: 600, color: MUTED, textAlign: 'left', whiteSpace: 'nowrap', fontSize: 12, background: '#faf9ff' };
const thR = { ...th, textAlign: 'right' };
const td = { padding: '8px 10px', borderTop: '1px solid #f3f4f6', fontSize: 13, whiteSpace: 'nowrap', color: INK };
const tdR = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

function Tile({ icon: Icon, label, value, sub }) {
  return (
    <div style={{ ...card, display: 'flex', gap: 12, alignItems: 'center', minWidth: 0 }}>
      <div style={{ width: 40, height: 40, borderRadius: 10, background: '#f5f3ff', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
        <Icon size={20} color={C_AFTER} />
      </div>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, color: MUTED }}>{label}</div>
        <div style={{ fontSize: 22, fontWeight: 800, color: '#111827', lineHeight: 1.2 }}>{value}</div>
        {sub && <div style={{ fontSize: 12, color: MUTED }}>{sub}</div>}
      </div>
    </div>
  );
}

function MoneyTip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: 8, padding: '8px 10px', fontSize: 12, color: INK }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>{label}</div>
      {payload.map((p) => (
        <div key={p.dataKey} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ width: 8, height: 8, borderRadius: 2, background: p.color, display: 'inline-block' }} />
          {p.name}: <b>{p.dataKey.endsWith('pct') ? pct(p.value) : inr(p.value)}</b>
        </div>
      ))}
    </div>
  );
}

export default function IncrementDashboard() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [fy, setFy] = useState(null);
  const [dept, setDept] = useState('');
  const [q, setQ] = useState('');
  const [fStatus, setFStatus] = useState('');

  useEffect(() => {
    api.get('/performance/increments/dashboard')
      .then((r) => {
        const x = r?.data;
        if (!x || !Array.isArray(x.years)) { setErr('The dashboard could not be loaded'); return; }
        setD(x);
        // Default: the running year; the latest year with hikes if it has none.
        const cur = x.years.find((y) => y.fy === x.current_fy);
        const withInc = [...x.years].reverse().find((y) => !y.future && (y.increments > 0 || y.planned_count > 0));
        setFy(((cur && (cur.increments || cur.planned_count)) ? cur : withInc || cur || x.years[x.years.length - 1])?.fy ?? null);
      })
      .catch((e) => setErr(e?.response?.data?.error || 'The dashboard could not be loaded'));
  }, []);

  const year = d?.years.find((y) => y.fy === fy) || null;
  const departments = useMemo(() => [...new Set((d?.employees || []).map((e) => e.department))].sort(), [d]);
  // Department (top) + search / hike status (2026-11-26) apply to both people tables.
  const people = (d?.year_employees?.[fy] || []).filter((r) => (!dept || r.department === dept)
    && matchesSearch(q, r.name, r.office_id, r.department) && (!fStatus || r.status === fStatus));
  const employees = (d?.employees || []).filter((e) => (!dept || e.department === dept) && matchesSearch(q, e.name, e.office_id, e.department));
  const allEmployees = (d?.employees || []).filter((e) => !dept || e.department === dept);
  const pastYears = (d?.years || []).filter((y) => !y.future);

  const chartCost = (d?.years || []).map((y) => ({
    name: y.label, before_amt: y.increment_before || 0, after_amt: y.increment_after || 0,
  }));
  const chartAmount = (d?.years || []).map((y) => ({
    name: y.label, increment_amt: y.increment_amount || 0, planned_amt: y.planned_amount || 0,
  }));
  const chartPct = (d?.years || []).filter((y) => y.increment_pct != null).map((y) => ({ name: y.label, increment_pct: y.increment_pct }));

  return (
    <PageShell dock={
      <PageHero icon={BarChart3} eyebrow="Performance" title="Increment Dashboard"
        subtitle="Salary before and after increments, every year — amount and %"
        actions={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select aria-label="Financial year" value={fy ?? ''} onChange={(e) => setFy(Number(e.target.value))}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #e5e7eb', fontSize: 13 }}>
              {(d?.years || []).map((y) => <option key={y.fy} value={y.fy}>{y.label}{y.running ? ' (running)' : y.future ? ' (planned)' : ''}</option>)}
            </select>
            <select aria-label="Department" value={dept} onChange={(e) => setDept(e.target.value)}
              style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid #e5e7eb', fontSize: 13 }}>
              <option value="">All departments</option>
              {departments.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </div>
        } />
    }>
      {err && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: '10px 14px', borderRadius: 8, fontSize: 13, marginBottom: 12 }}>{err}</div>}
      {!d && !err && <div style={{ padding: 40, textAlign: 'center', color: '#9ca3af' }}>Loading…</div>}

      {d && <>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginBottom: 14 }}>
          <Tile icon={IndianRupee} label="Salary bill now (annual CTC)" value={lakh(d.summary?.current_cost)} sub={`${d.summary?.headcount ?? 0} people`} />
          <Tile icon={TrendingUp} label={`Increments in ${year?.label || '—'}`} value={lakh(year?.increment_amount)}
            sub={year?.increments ? `${year.increments} hikes · ${pct(year.increment_pct)} on their salary` : 'No hikes in payroll'} />
          <Tile icon={Users} label={`${year?.label || '—'} average hike`} value={pct(year?.avg_hike_pct)}
            sub={year?.payroll_impact_pct != null ? `${pct(year.payroll_impact_pct)} of the salary bill on 1 Apr` : ''} />
          <Tile icon={Clock} label="Approved, not in payroll yet" value={lakh(d.summary?.planned_amount)}
            sub={`${d.summary?.planned_count || 0} hikes waiting for Finance`} />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 12, marginBottom: 14 }}>
          <div style={card}>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>Salary before and after the hike</div>
            <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>Annual CTC of the people who got a hike that year</div>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={chartCost} barGap={2} margin={{ top: 4, right: 8, left: 8, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="#f0f0f4" />
                <XAxis dataKey="name" tick={{ fontSize: 12, fill: MUTED }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={lakh} tick={{ fontSize: 11, fill: MUTED }} axisLine={false} tickLine={false} width={70} />
                <Tooltip content={<MoneyTip />} cursor={{ fill: '#f5f3ff' }} />
                <Legend wrapperStyle={{ fontSize: 12, color: INK }} />
                <Bar dataKey="before_amt" name="Before" fill={C_BEFORE} radius={[4, 4, 0, 0]} maxBarSize={36} />
                <Bar dataKey="after_amt" name="After" fill={C_AFTER} radius={[4, 4, 0, 0]} maxBarSize={36} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div style={card}>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>Increment amount each year</div>
            <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>Added to the annual salary bill · planned = approved, not in payroll</div>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={chartAmount} margin={{ top: 4, right: 8, left: 8, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="#f0f0f4" />
                <XAxis dataKey="name" tick={{ fontSize: 12, fill: MUTED }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={lakh} tick={{ fontSize: 11, fill: MUTED }} axisLine={false} tickLine={false} width={70} />
                <Tooltip content={<MoneyTip />} cursor={{ fill: '#f5f3ff' }} />
                <Legend wrapperStyle={{ fontSize: 12, color: INK }} />
                <Bar dataKey="increment_amt" name="In payroll" stackId="a" fill={C_AFTER} maxBarSize={36} />
                <Bar dataKey="planned_amt" name="Planned" stackId="a" fill={C_PLANNED} radius={[4, 4, 0, 0]} maxBarSize={36} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div style={card}>
            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2 }}>Increment %</div>
            <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>Increase on the salaries that were raised</div>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={chartPct} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="#f0f0f4" />
                <XAxis dataKey="name" tick={{ fontSize: 12, fill: MUTED }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11, fill: MUTED }} axisLine={false} tickLine={false} width={44} />
                <Tooltip content={<MoneyTip />} cursor={{ fill: '#f5f3ff' }} />
                <Bar dataKey="increment_pct" name="Increment %" fill={C_AFTER} radius={[4, 4, 0, 0]} maxBarSize={36} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div style={{ ...card, padding: 0, marginBottom: 14, overflowX: 'auto' }}>
          <div style={{ padding: '12px 16px 4px', fontWeight: 700, fontSize: 14 }}>Year by year</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Year</th><th style={thR}>Salary bill on 1 Apr</th><th style={thR}>Hikes</th>
              <th style={thR}>Before hike</th><th style={thR}>Increment</th><th style={thR}>After hike</th><th style={thR}>Increment %</th>
              <th style={thR}>Avg hike</th><th style={thR}>Salary bill at year end</th><th style={thR}>Planned</th>
            </tr></thead>
            <tbody>
              {d.years.map((y) => (
                <tr key={y.fy} onClick={() => setFy(y.fy)} style={{ cursor: 'pointer', background: y.fy === fy ? '#f5f3ff' : undefined }}>
                  <td style={{ ...td, fontWeight: 600 }}>{y.label}{y.running ? ' · running' : y.future ? ' · planned' : ''}</td>
                  <td style={tdR}>{y.future ? '—' : `${inr(y.cost_at_start)} (${y.headcount_start})`}</td>
                  <td style={tdR}>{y.increments}</td>
                  <td style={tdR}>{y.increments ? inr(y.increment_before) : '—'}</td>
                  <td style={{ ...tdR, fontWeight: 700 }}>{y.increments ? `+${inr(y.increment_amount)}` : '—'}</td>
                  <td style={tdR}>{y.increments ? inr(y.increment_after) : '—'}</td>
                  <td style={{ ...tdR, fontWeight: 700 }}>{pct(y.increment_pct)}</td>
                  <td style={tdR}>{pct(y.avg_hike_pct)}</td>
                  <td style={tdR}>{y.future ? '—' : `${inr(y.cost_at_end)} (${y.headcount_end})`}</td>
                  <td style={tdR}>{y.planned_count ? `${inr(y.planned_amount)} (${y.planned_count})` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p style={{ fontSize: 11, color: '#9ca3af', margin: 0, padding: '6px 16px 12px' }}>
            Year = 1 Apr to 31 Mar. Salary bill = annual CTC of everyone employed on that day (it also moves with joiners and leavers).
            Increment % = increment ÷ the salary of the people who got it. Click a year to see its people.
            {d.estimated_revisions ? ` ${d.estimated_revisions} older salary revision(s) could not be priced by the CTC rules and are estimated from the same person's Basic.` : ''}
          </p>
        </div>

        <ListFilters search={q} onSearch={setQ} placeholder="Search employee or code…" noun="employee"
          selects={[{ key: 'status', label: 'Hike status', value: fStatus, onChange: setFStatus, allLabel: 'All hike statuses',
            options: Object.entries(STATUS).map(([value, label]) => ({ value, label })) }]}
          shown={employees.length} total={allEmployees.length} onClear={() => { setQ(''); setFStatus(''); }} />

        {year && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 12, marginBottom: 14 }}>
            <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
              <div style={{ padding: '12px 16px 4px', fontWeight: 700, fontSize: 14 }}>Departments — {year.label}</div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={th}>Department</th><th style={thR}>Hikes</th><th style={thR}>Increment</th><th style={thR}>%</th><th style={thR}>Planned</th></tr></thead>
                <tbody>
                  {year.departments.length === 0 ? <tr><td colSpan={5} style={{ ...td, color: '#9ca3af' }}>No hikes this year</td></tr>
                    : year.departments.filter((x) => !dept || x.department === dept).map((x) => (
                      <tr key={x.department}>
                        <td style={td}>{x.department}</td><td style={tdR}>{x.count}</td>
                        <td style={tdR}>{x.amount ? `+${inr(x.amount)}` : '—'}</td><td style={tdR}>{pct(x.pct)}</td>
                        <td style={tdR}>{x.planned_amount ? inr(x.planned_amount) : '—'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
              <div style={{ padding: '12px 16px 4px', fontWeight: 700, fontSize: 14 }}>Hikes — {year.label}</div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={th}>Employee</th><th style={th}>From</th><th style={thR}>Before</th><th style={thR}>After</th><th style={thR}>Increase</th><th style={thR}>%</th><th style={th}>Status</th></tr></thead>
                <tbody>
                  {people.length === 0 ? <tr><td colSpan={7} style={{ ...td, color: '#9ca3af' }}>{q || fStatus ? 'No hike matches these filters' : 'No hikes this year'}</td></tr>
                    : people.map((r, i) => (
                      <tr key={`${r.employee_id}-${r.effective_from}-${i}`}>
                        <td style={td}><div style={{ fontWeight: 600 }}>{r.name}</div><div style={{ fontSize: 11, color: MUTED }}>{[r.office_id, r.department].filter(Boolean).join(' · ')}</div></td>
                        <td style={td}>{fmtDate(r.effective_from)}</td>
                        <td style={tdR}>{inr(r.before)}</td><td style={tdR}>{inr(r.after)}</td>
                        <td style={{ ...tdR, fontWeight: 700 }}>{r.amount != null ? `+${inr(r.amount)}` : '—'}</td>
                        <td style={tdR}>{pct(r.pct)}{r.estimated ? '*' : ''}</td>
                        <td style={td}>{STATUS[r.status] || r.status}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
          <div style={{ padding: '12px 16px 4px', fontWeight: 700, fontSize: 14 }}>Every employee — annual CTC at each year end</div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr>
              <th style={th}>Employee</th><th style={th}>Joined</th>
              {pastYears.map((y) => <th key={y.fy} style={thR}>{y.label}{y.running ? ' (now)' : ''}</th>)}
              <th style={thR}>Growth since first salary</th>
            </tr></thead>
            <tbody>
              {employees.map((e) => {
                let prev = null;
                return (
                  <tr key={e.employee_id}>
                    <td style={td}><div style={{ fontWeight: 600 }}>{e.name}</div><div style={{ fontSize: 11, color: MUTED }}>{[e.office_id, e.department].filter(Boolean).join(' · ')}</div></td>
                    <td style={td}>{fmtDate(e.joining_date)}</td>
                    {pastYears.map((y) => {
                      const v = e.by_year[y.fy];
                      const ch = prev != null && v != null && prev ? Math.round(((v - prev) / prev) * 1000) / 10 : null;
                      if (v != null) prev = v;
                      return (
                        <td key={y.fy} style={tdR}>
                          {v == null ? <span style={{ color: '#d1d5db' }}>—</span> : <>
                            {inr(v)}
                            {ch ? <div style={{ fontSize: 11, color: ch > 0 ? '#16a34a' : '#dc2626' }}>{ch > 0 ? '▲' : '▼'} {Math.abs(ch)}%</div> : null}
                          </>}
                        </td>
                      );
                    })}
                    <td style={{ ...tdR, fontWeight: 700 }}>{e.revisions > 1 ? pct(e.total_growth_pct) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p style={{ fontSize: 11, color: '#9ca3af', margin: 0, padding: '6px 16px 12px' }}>
            ▲ = change from the year before. Planned hikes are not included until Finance approves them.
          </p>
        </div>
      </>}
    </PageShell>
  );
}
