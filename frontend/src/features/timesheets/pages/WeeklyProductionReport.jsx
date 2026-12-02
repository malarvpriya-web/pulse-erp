/**
 * Weekly Report — one week, everyone who should book time (audit 2026-11-25;
 * server: teamReports.service.js).
 *
 * Fixed: the "not submitted" list was always empty (a case-sensitive status
 * filter), Saturday/Sunday hours were dropped from the day columns, drafts and
 * submitted weeks both read "Pending", the department chart only knew six
 * hard-coded names, "Send Reminder" sent nothing (a timer and a toast), and the
 * week began on the UTC date (a day early in IST before 05:30).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Printer, Bell, Clock, Users, CheckSquare, Wallet, RefreshCw } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend, PieChart, Pie, Cell } from 'recharts';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell, StatBand, Stat } from '@/components/pulse-ui';
import { fmtDate, formatDateTime } from '@/utils/dateFormatter';
import { StatusBadge, fmtHrs, addDays, mondayOf, weekLabel, downloadCsv, HowItWorks } from '../tsShared';

const PALETTE = ['#6B3FDB', '#10b981', '#f59e0b', '#3b82f6', '#ef4444', '#8b5cf6', '#14b8a6', '#ec4899'];
const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];

export default function WeeklyProductionReport() {
  const toast = useToast();
  const thisMonday = mondayOf();
  const [week, setWeek] = useState(thisMonday);
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [sending, setSending] = useState({});

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await api.get('/timesheets/weekly-report', { params: { week_start: week } });
      setData(r.data || null);
    } catch (e) {
      setData(null); setError(e.response?.data?.error || 'Could not load the weekly report');
    } finally { setLoading(false); }
  }, [week]);
  useEffect(() => { load(); }, [load]);

  const employees = useMemo(() => (data?.employees || [])
    .filter(e => (!dept || e.dept === dept) && (!status || e.status_code === status)), [data, dept, status]);
  const missing = (data?.missing || []).filter(m => !dept || m.dept === dept);
  const counted = employees.filter(e => e.status_code !== 'rejected');
  const total = counted.reduce((s, e) => s + e.total, 0);
  const billable = counted.reduce((s, e) => s + e.billable, 0);
  const done = (data?.employees || []).filter(e => ['submitted', 'approved', 'part_approved'].includes(e.status_code)).length;
  const showWeekend = employees.some(e => e.sat || e.sun);
  const days = showWeekend ? DAYS : DAYS.slice(0, 6);

  const remind = async (list) => {
    const ids = list.map(m => m.id);
    setSending(s => ({ ...s, ...Object.fromEntries(ids.map(i => [i, true])) }));
    try {
      const r = await api.post('/timesheets/timesheets/remind', { employee_ids: ids, week_start: week });
      const { sent, no_login } = r.data || {};
      toast.success(`Reminder sent to ${sent} ${sent === 1 ? 'person' : 'people'}${no_login ? ` · ${no_login} without a login` : ''}`);
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not send the reminder');
    } finally {
      setSending(s => ({ ...s, ...Object.fromEntries(ids.map(i => [i, false])) }));
    }
  };

  const exportCsv = () => downloadCsv(`weekly-report-${week}.csv`,
    ['Employee', 'Emp ID', 'Department', ...days.map(d => d[1]), 'Total', 'Billable', 'Status', 'Submitted'],
    employees.map(e => [e.name, e.office_id, e.dept, ...days.map(([k]) => e[k]), e.total, e.billable, e.status, e.submitted || '']));

  return (
    <PageShell dock={
      <PageHero icon={Clock} eyebrow="Timesheets" title="Weekly Report" subtitle={`Week of ${weekLabel(week)}`}
        actions={<>
          <span className="plh-group">
            <button className="plh-cta plh-cta--icon" title="Previous week" onClick={() => setWeek(w => addDays(w, -7))}><ChevronLeft size={14} /></button>
            <button className="plh-cta" onClick={() => setWeek(thisMonday)} disabled={week === thisMonday}>This week</button>
            <button className="plh-cta plh-cta--icon" title="Next week" disabled={week >= thisMonday} onClick={() => setWeek(w => addDays(w, 7))}><ChevronRight size={14} /></button>
          </span>
          <button className="plh-cta plh-cta--ghost plh-cta--icon" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          <button className="plh-cta plh-cta--ghost" onClick={exportCsv} disabled={!employees.length}><Download size={13} /> CSV</button>
          <button className="plh-cta plh-cta--ghost" onClick={() => window.print()}><Printer size={13} /> Print</button>
        </>} />
    }>
      <HowItWorks>
        Everyone on a project this week and what they booked, day by day. A week nobody submits is
        submitted automatically on {data?.due_on ? fmtDate(data.due_on) : 'the next Monday'} (unless switched off in Settings).
        Use <strong>Remind</strong> to nudge people whose week is not in yet.
        Managers see their own team; admin and HR see everyone.
      </HowItWorks>

      <div className="ts-filters">
        <label>Department
          <select value={dept} onChange={e => setDept(e.target.value)}>
            <option value="">All departments</option>
            {(data?.departments || []).map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>Status
          <select value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="not_started">Not started</option>
            <option value="draft">Draft</option>
            <option value="submitted">Submitted</option>
            <option value="approved">Approved</option>
            <option value="rejected">Sent back</option>
          </select>
        </label>
      </div>

      <StatBand cols={4}>
        <Stat icon={Clock} label="Hours booked" value={fmtHrs(total)} loading={loading} />
        <Stat icon={Wallet} label="Billable" value={fmtHrs(billable)} sub={total ? `${Math.round(billable / total * 100)}%` : undefined} loading={loading} />
        <Stat icon={Users} label="Avg per person" value={fmtHrs(counted.length ? total / counted.length : 0)} loading={loading} />
        <Stat icon={CheckSquare} label="Weeks in" tone={missing.length ? 'warning' : 'success'}
          value={`${done} / ${(data?.employees || []).length}`} loading={loading} />
      </StatBand>

      {error && <div className="ts-card"><div className="ts-empty" role="alert">{error}</div></div>}

      {!loading && missing.length > 0 && (
        <div className="ts-card">
          <div className="ts-card-head">
            <span><Bell size={14} style={{ verticalAlign: -2 }} /> {missing.length} not submitted yet</span>
            <button className="ts-btn ts-btn--primary" onClick={() => remind(missing)} disabled={missing.some(m => sending[m.id])}>Remind all</button>
          </div>
          <table className="ts-table"><tbody>
            {missing.map(m => (
              <tr key={m.id}>
                <td><strong>{m.name}</strong></td><td>{m.dept}</td>
                <td><StatusBadge status={(data.employees.find(e => e.id === m.id) || {}).status_code} /></td>
                <td className="num"><button className="ts-btn ts-btn--ghost" disabled={!!sending[m.id]} onClick={() => remind([m])}>
                  {sending[m.id] ? 'Sending…' : 'Remind'}</button></td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}

      <div className="ts-card">
        <div className="ts-card-head">People</div>
        {loading ? <div className="ts-empty">Loading…</div> : !employees.length ? (
          <div className="ts-empty">Nobody was on a project this week. People appear once they are added to a project team (Projects → Resource Management).</div>
        ) : (
          <div className="ts-table-wrap">
            <table className="ts-table">
              <thead><tr>
                <th>Employee</th><th>Department</th>
                {days.map(([k, n], i) => <th key={k} className="num">{n}<div className="ts-muted">{fmtDate(addDays(week, i))}</div></th>)}
                <th className="num">Total</th><th className="num">Billable</th><th>Status</th><th>Submitted</th>
              </tr></thead>
              <tbody>
                {employees.map(e => (
                  <tr key={e.id}>
                    <td><strong>{e.name}</strong> <span className="ts-muted">{e.office_id}</span></td>
                    <td>{e.dept}</td>
                    {days.map(([k]) => <td key={k} className="num">{fmtHrs(e[k])}</td>)}
                    <td className="num"><strong>{fmtHrs(e.total)}</strong></td>
                    <td className="num">{fmtHrs(e.billable)}</td>
                    <td><StatusBadge status={e.status_code} />
                      {e.rejection_reason && <div className="ts-muted" style={{ maxWidth: 220 }}>{e.rejection_reason}</div>}</td>
                    <td className="ts-muted">{e.submitted ? formatDateTime(e.submitted) : '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr>
                <td colSpan={2}>Total (sent-back weeks not counted)</td>
                {days.map(([k]) => <td key={k} className="num">{fmtHrs(counted.reduce((s, e) => s + e[k], 0))}</td>)}
                <td className="num">{fmtHrs(total)}</td><td className="num">{fmtHrs(billable)}</td><td colSpan={2} />
              </tr></tfoot>
            </table>
          </div>
        )}
      </div>

      {!loading && (data?.project_distribution || []).length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16 }}>
          <div className="ts-card" style={{ padding: 16 }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>Hours by project</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
              <ResponsiveContainer width={160} height={160}>
                <PieChart>
                  <Pie data={data.project_distribution} dataKey="value" nameKey="name" outerRadius={70} innerRadius={38}>
                    {data.project_distribution.map((p, i) => <Cell key={p.name} fill={PALETTE[i % PALETTE.length]} />)}
                  </Pie>
                  <Tooltip formatter={(v, n) => [`${v}h`, n]} />
                </PieChart>
              </ResponsiveContainer>
              <div style={{ flex: 1, minWidth: 140, fontSize: 13 }}>
                {data.project_distribution.map((p, i) => (
                  <div key={p.name} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ width: 10, height: 10, borderRadius: 2, background: PALETTE[i % PALETTE.length] }} />
                    <span style={{ flex: 1 }}>{p.name}</span><strong>{p.value}h</strong><span className="ts-muted">{p.pct}%</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="ts-card" style={{ padding: 16 }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>Daily hours by department</div>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart data={(data.daily_by_dept || []).filter(d => showWeekend || d.day !== 'Sun')}>
                <XAxis dataKey="day" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 10 }} axisLine={false} tickLine={false} width={30} />
                <Tooltip />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {(data.departments || []).map((d, i) => <Bar key={d} dataKey={d} stackId="a" fill={PALETTE[i % PALETTE.length]} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </PageShell>
  );
}
