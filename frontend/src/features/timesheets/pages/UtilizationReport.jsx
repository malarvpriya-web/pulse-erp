/**
 * Utilization Report — booked project hours against each person's real
 * capacity (audit 2026-11-25; server: teamReports.service.js).
 *
 * Capacity = working days in the period (weekend rule, holidays of the
 * person's zone and approved leave taken out) × the standard day from
 * Attendance settings. It used to be a fixed 160 h for every period, so a
 * full week read as 25 %, and it listed every employee in the company.
 */
import { useEffect, useMemo, useState, useCallback } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, ReferenceLine } from 'recharts';
import { BarChart3, TrendingUp, Users, AlertTriangle, Download, RefreshCw, Clock } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, StatBand, Stat } from '@/components/pulse-ui';
import { fmtDate, localDay } from '@/utils/dateFormatter';
import { fmtHrs, addDays, downloadCsv, HowItWorks } from '../tsShared';

const TONE = (pct) => (pct >= 80 ? 'var(--color-success, #059669)' : pct >= 60 ? 'var(--color-primary, #6B3FDB)' : 'var(--color-danger, #dc2626)');
const BAND = (pct) => (pct > 110 ? 'Over-booked' : pct >= 80 ? 'On track' : pct >= 60 ? 'Moderate' : 'Under-utilised');

export default function UtilizationReport() {
  const [period, setPeriod] = useState('month');
  const [custom, setCustom] = useState({ from: addDays(localDay(), -30), to: localDay() });
  const [dept, setDept] = useState('');
  const [data, setData] = useState({ rows: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const params = period === 'custom' ? { period, from: custom.from, to: custom.to } : { period };
      const r = await api.get('/timesheets/utilization', { params });
      setData(r.data && Array.isArray(r.data.rows) ? r.data : { rows: [] });
    } catch (e) {
      setData({ rows: [] }); setError(e.response?.data?.error || 'Could not load the report');
    } finally { setLoading(false); }
  }, [period, custom.from, custom.to]);
  useEffect(() => { load(); }, [load]);

  const depts = useMemo(() => [...new Set(data.rows.map(r => r.department).filter(Boolean))].sort(), [data.rows]);
  const rows = data.rows.filter(r => !dept || r.department === dept);
  const logged = rows.reduce((s, r) => s + r.logged_hours, 0);
  const capacity = rows.reduce((s, r) => s + r.total_hours, 0);
  const avg = capacity > 0 ? Math.round((logged / capacity) * 100) : 0;
  const under = rows.filter(r => r.utilization_pct < 60).length;

  const exportCsv = () => downloadCsv(`utilization-${data.from}-to-${data.to}.csv`,
    ['Employee', 'Emp ID', 'Department', 'Working days', 'Capacity h', 'Booked h', 'Approved h', 'Billable h', 'Utilization %', 'Billable %'],
    rows.map(r => [r.name, r.office_id, r.department, r.working_days, r.total_hours, r.logged_hours, r.approved_hours, r.billable_hours, r.utilization_pct, r.billable_pct]));

  return (
    <PageShell dock={
      <PageHero icon={BarChart3} eyebrow="Timesheets" title="Utilization Report"
        subtitle={data.from ? `${fmtDate(data.from)} – ${fmtDate(data.to)}` : 'Booked hours against working capacity'}
        actions={<>
          <button className="plh-cta plh-cta--ghost plh-cta--icon" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          <button className="plh-cta" onClick={exportCsv} disabled={!rows.length}><Download size={13} /> Export CSV</button>
        </>} />
    }>
      <HowItWorks>
        How much of each person&apos;s available time went to projects. <strong>Capacity</strong> = their working days in the
        period (weekends, holidays and approved leave removed) × {data.full_day_hours || 8} h.
        <strong> Booked</strong> = hours in their timesheet (sent-back weeks not counted). Only people on a project, or who booked hours, are listed.
        Managers see their own team (people reporting to them and on projects they manage); admin and HR see everyone.
      </HowItWorks>

      <div className="ts-filters">
        <label>Period
          <select value={period} onChange={e => setPeriod(e.target.value)}>
            <option value="week">This week</option>
            <option value="month">This month</option>
            <option value="last_month">Last month</option>
            <option value="quarter">This quarter</option>
            <option value="custom">Custom…</option>
          </select>
        </label>
        {period === 'custom' && <>
          <label>From<input type="date" value={custom.from} max={custom.to} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} /></label>
          <label>To<input type="date" value={custom.to} min={custom.from} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} /></label>
        </>}
        <label>Department
          <select value={dept} onChange={e => setDept(e.target.value)}>
            <option value="">All departments</option>
            {depts.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
      </div>

      <StatBand cols={4}>
        <Stat icon={TrendingUp} label="Average utilization" value={`${avg}%`} loading={loading} />
        <Stat icon={Clock} label="Booked / capacity" value={`${fmtHrs(logged)} / ${fmtHrs(capacity)}`} loading={loading} />
        <Stat icon={Users} label="People" value={rows.length} loading={loading} />
        <Stat icon={AlertTriangle} label="Under 60 %" tone={under ? 'danger' : 'success'} value={under} loading={loading} />
      </StatBand>

      {loading ? <div className="ts-card"><div className="ts-empty">Loading…</div></div>
        : error ? <div className="ts-card"><div className="ts-empty" role="alert">{error}</div></div>
        : !rows.length ? (
          <div className="ts-card"><div className="ts-empty"><Clock size={30} style={{ opacity: .4 }} />
            <p>Nobody was on a project in this period. People appear here once they are added to a project team (Projects → Resource Management).</p></div></div>
        ) : (<>
          <div className="ts-card" style={{ padding: 16 }}>
            <div style={{ fontWeight: 600, marginBottom: 12 }}>Utilization by person</div>
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={rows} margin={{ bottom: 40 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f4" />
                <XAxis dataKey="name" tick={{ fontSize: 10 }} angle={-25} textAnchor="end" interval={0} />
                <YAxis tickFormatter={v => `${v}%`} tick={{ fontSize: 11 }} domain={[0, (max) => Math.max(100, Math.ceil(max / 10) * 10)]} />
                <Tooltip formatter={v => [`${v}%`, 'Utilization']} />
                <ReferenceLine y={80} stroke="#9ca3af" strokeDasharray="4 4" />
                <Bar dataKey="utilization_pct" radius={[4, 4, 0, 0]}>
                  {rows.map(r => <Cell key={r.employee_id} fill={TONE(r.utilization_pct)} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="ts-card ts-table-wrap">
            <table className="ts-table">
              <thead><tr>
                <th>Employee</th><th>Department</th><th className="num">Working days</th><th className="num">Capacity</th>
                <th className="num">Booked</th><th className="num">Approved</th><th className="num">Billable</th>
                <th style={{ minWidth: 180 }}>Utilization</th><th>Status</th>
              </tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.employee_id}>
                    <td><strong>{r.name}</strong> <span className="ts-muted">{r.office_id}</span></td>
                    <td>{r.department}</td>
                    <td className="num">{r.working_days}</td>
                    <td className="num">{fmtHrs(r.total_hours)}</td>
                    <td className="num">{fmtHrs(r.logged_hours)}</td>
                    <td className="num">{fmtHrs(r.approved_hours)}</td>
                    <td className="num">{fmtHrs(r.billable_hours)} <span className="ts-muted">{r.logged_hours ? `${r.billable_pct}%` : ''}</span></td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div className="ts-bar" style={{ flex: 1 }}><span style={{ width: `${Math.min(100, r.utilization_pct)}%`, background: TONE(r.utilization_pct) }} /></div>
                        <strong style={{ color: TONE(r.utilization_pct), minWidth: 44, textAlign: 'right' }}>{r.utilization_pct}%</strong>
                      </div>
                    </td>
                    <td><span className="ts-muted">{BAND(r.utilization_pct)}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>)}
    </PageShell>
  );
}
