/**
 * All Timesheets — the register of booked project hours (audit 2026-11-25).
 * Since 8 Dec 26 it also holds Marketing campaign hours ("Campaign: …"),
 * filtered by the same Booked to picker.
 *
 * Read-only for managers / HR: who booked how many hours to which project,
 * in what state. Filters: period (week / month / custom), employee, project,
 * department, status. Two views: Summary (person × project hours) and Entries
 * (one row per day per project). CSV export of whatever is filtered.
 *
 * Removed: "+ Add Entry" and "Submit Week". They were a second, manual way to
 * book time that skipped everything My Timesheet does (attendance pre-fill,
 * project-membership dates, no future hours) — the one place to book time is
 * My Timesheet. The server already limits non-reviewers to their own rows.
 */
import { useEffect, useMemo, useState, useCallback } from 'react';
import { CalendarClock, Download, RefreshCw, Clock, CheckCircle, Hourglass, Wallet } from 'lucide-react';
import api from '@/services/api/client';
import { PageHero, PageShell, StatBand, Stat } from '@/components/pulse-ui';
import { fmtDate, localDay } from '@/utils/dateFormatter';
import { StatusBadge, fmtHrs, addDays, mondayOf, downloadCsv, HowItWorks } from '../tsShared';
import { bookedKey, bookedName, bookedGroupName } from '../bookedTo';

const PERIODS = [
  { key: 'this_week', label: 'This week' },
  { key: 'last_week', label: 'Last week' },
  { key: 'this_month', label: 'This month' },
  { key: 'last_month', label: 'Last month' },
  { key: 'custom', label: 'Custom…' },
];

function rangeOf(key, custom) {
  const today = localDay();
  const mon = mondayOf(today);
  const first = `${today.slice(0, 8)}01`;
  switch (key) {
    case 'this_week': return { from: mon, to: addDays(mon, 6) };
    case 'last_week': return { from: addDays(mon, -7), to: addDays(mon, -1) };
    case 'last_month': {
      const lastDay = addDays(first, -1);
      return { from: `${lastDay.slice(0, 8)}01`, to: lastDay };
    }
    case 'custom': return custom;
    default: return { from: first, to: today };
  }
}

const sum = (rows, f = r => r.hours_worked) => rows.reduce((s, r) => s + (Number(f(r)) || 0), 0);

export default function Timesheets() {
  const [period, setPeriod] = useState('this_month');
  const [custom, setCustom] = useState({ from: addDays(localDay(), -30), to: localDay() });
  const [emp, setEmp] = useState('');
  const [proj, setProj] = useState('');
  const [dept, setDept] = useState('');
  const [status, setStatus] = useState('');
  const [view, setView] = useState('summary');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const range = rangeOf(period, custom);

  const load = useCallback(async () => {
    if (!range.from || !range.to) return;
    setLoading(true); setError(null);
    try {
      const r = await api.get('/timesheets/timesheets/all', { params: { start_date: range.from, end_date: range.to } });
      setRows(Array.isArray(r.data) ? r.data : []);
    } catch (e) {
      setRows([]); setError(e.response?.data?.error || 'Could not load timesheets');
    } finally { setLoading(false); }
  }, [range.from, range.to]);
  useEffect(() => { load(); }, [load]);

  // Dropdown choices come from the period's data, so nothing offered is empty.
  const options = useMemo(() => {
    const m = (key, label) => [...new Map(rows.filter(r => r[key]).map(r => [String(r[key]), label(r)])).entries()]
      .sort((a, b) => a[1].localeCompare(b[1]));
    return {
      emps: m('employee_id', r => `${r.employee_name || 'Employee'}${r.office_id ? ` (${r.office_id})` : ''}`),
      projs: [...new Map(rows.filter(r => r.project_id || r.campaign_id).map(r => [bookedKey(r), bookedGroupName(r)])).entries()]
        .sort((a, b) => a[1].localeCompare(b[1])),
      depts: [...new Set(rows.map(r => r.department).filter(Boolean))].sort(),
    };
  }, [rows]);

  const shown = rows.filter(r =>
    (!emp || String(r.employee_id) === emp) && (!proj || bookedKey(r) === proj)
    && (!dept || r.department === dept) && (!status || r.status === status));
  const counted = shown.filter(r => r.status !== 'rejected');

  // Summary: one row per person, a column per project or campaign.
  const summary = useMemo(() => {
    const projects = [...new Map(counted.map(r => [bookedKey(r), bookedGroupName(r)])).entries()];
    const people = new Map();
    for (const r of counted) {
      const p = people.get(r.employee_id) || { id: r.employee_id, name: r.employee_name, office_id: r.office_id, dept: r.department, by: {}, total: 0, approved: 0, billable: 0 };
      const h = Number(r.hours_worked) || 0;
      p.by[bookedKey(r)] = (p.by[bookedKey(r)] || 0) + h;
      p.total += h;
      if (r.status === 'approved') p.approved += h;
      if (r.is_billable) p.billable += h;
      people.set(r.employee_id, p);
    }
    return { projects, people: [...people.values()].sort((a, b) => (a.name || '').localeCompare(b.name || '')) };
  }, [counted]);

  const exportCsv = () => {
    if (view === 'summary') {
      downloadCsv(`timesheet-summary-${range.from}-to-${range.to}.csv`,
        ['Employee', 'Emp ID', 'Department', ...summary.projects.map(([, n]) => n), 'Total', 'Approved', 'Billable'],
        summary.people.map(p => [p.name, p.office_id, p.dept, ...summary.projects.map(([id]) => p.by[id] || 0), p.total, p.approved, p.billable]));
    } else {
      downloadCsv(`timesheet-entries-${range.from}-to-${range.to}.csv`,
        ['Date', 'Employee', 'Emp ID', 'Department', 'Booked to', 'Hours', 'Billable', 'Status', 'Approved by', 'Note'],
        shown.map(r => [r.work_date, r.employee_name, r.office_id, r.department, bookedName(r), r.hours_worked,
          r.is_billable ? 'Yes' : 'No', r.status, r.approver_name || (r.status === 'approved' ? 'Automatic' : ''), r.rejection_reason || r.description || '']));
    }
  };

  const clear = () => { setEmp(''); setProj(''); setDept(''); setStatus(''); };

  return (
    <PageShell dock={
      <PageHero icon={CalendarClock} eyebrow="Timesheets" title="All Timesheets"
        subtitle={`${fmtDate(range.from)} – ${fmtDate(range.to)}`}
        actions={<>
          <button className="plh-cta plh-cta--ghost plh-cta--icon" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          <button className="plh-cta" onClick={exportCsv} disabled={!shown.length}><Download size={13} /> Export CSV</button>
        </>} />
    }>
      <HowItWorks>
        Every project and marketing-campaign hour booked in the company. Project hours are filled in automatically from attendance in
        each person&apos;s <strong>My Timesheet</strong>, split across their projects by allocation; campaign hours are typed there; managers approve
        them in <strong>Approvals</strong>. Weeks sent back are shown but not counted in the totals.
      </HowItWorks>

      <div className="ts-filters">
        <label>Period
          <select value={period} onChange={e => setPeriod(e.target.value)}>
            {PERIODS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
        </label>
        {period === 'custom' && <>
          <label>From<input type="date" value={custom.from} max={custom.to} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} /></label>
          <label>To<input type="date" value={custom.to} min={custom.from} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} /></label>
        </>}
        <label>Employee
          <select value={emp} onChange={e => setEmp(e.target.value)}>
            <option value="">All employees</option>
            {options.emps.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </select>
        </label>
        <label>Booked to
          <select value={proj} onChange={e => setProj(e.target.value)}>
            <option value="">All projects &amp; campaigns</option>
            {options.projs.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </select>
        </label>
        <label>Department
          <select value={dept} onChange={e => setDept(e.target.value)}>
            <option value="">All departments</option>
            {options.depts.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>
        <label>Status
          <select value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="submitted">Submitted</option>
            <option value="approved">Approved</option>
            <option value="rejected">Sent back</option>
          </select>
        </label>
        <span className="ts-filters-spacer" />
        {(emp || proj || dept || status) && <button className="ts-btn ts-btn--ghost" onClick={clear}>Clear filters</button>}
        <label>View
          <select value={view} onChange={e => setView(e.target.value)}>
            <option value="summary">Summary by person</option>
            <option value="entries">Every entry</option>
          </select>
        </label>
      </div>

      <StatBand cols={4}>
        <Stat icon={Clock} label="Hours booked" value={fmtHrs(sum(counted))} loading={loading} />
        <Stat icon={CheckCircle} label="Approved" tone="success" value={fmtHrs(sum(counted.filter(r => r.status === 'approved')))} loading={loading} />
        <Stat icon={Hourglass} label="Waiting approval" tone="warning" value={fmtHrs(sum(counted.filter(r => r.status === 'submitted')))} loading={loading} />
        <Stat icon={Wallet} label="Billable" value={fmtHrs(sum(counted.filter(r => r.is_billable)))}
          sub={sum(counted) > 0 ? `${Math.round(sum(counted.filter(r => r.is_billable)) / sum(counted) * 100)}% of hours` : undefined} loading={loading} />
      </StatBand>

      <div className="ts-card">
        {loading ? <div className="ts-empty">Loading…</div>
          : error ? <div className="ts-empty" role="alert">{error}</div>
          : !shown.length ? (
            <div className="ts-empty"><Clock size={30} style={{ opacity: .4 }} /><p>No hours booked for these filters.</p></div>
          ) : view === 'summary' ? (
            <div className="ts-table-wrap">
              <table className="ts-table">
                <thead><tr>
                  <th>Employee</th><th>Department</th>
                  {summary.projects.map(([id, n]) => <th key={id} className="num">{n}</th>)}
                  <th className="num">Total</th><th className="num">Approved</th><th className="num">Billable</th>
                </tr></thead>
                <tbody>
                  {summary.people.map(p => (
                    <tr key={p.id}>
                      <td><strong>{p.name}</strong> <span className="ts-muted">{p.office_id}</span></td>
                      <td>{p.dept || '—'}</td>
                      {summary.projects.map(([id]) => <td key={id} className="num">{fmtHrs(p.by[id])}</td>)}
                      <td className="num"><strong>{fmtHrs(p.total)}</strong></td>
                      <td className="num">{fmtHrs(p.approved)}</td>
                      <td className="num">{fmtHrs(p.billable)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr>
                  <td colSpan={2}>Total</td>
                  {summary.projects.map(([id]) => <td key={id} className="num">{fmtHrs(summary.people.reduce((s, p) => s + (p.by[id] || 0), 0))}</td>)}
                  <td className="num">{fmtHrs(sum(counted))}</td>
                  <td className="num">{fmtHrs(summary.people.reduce((s, p) => s + p.approved, 0))}</td>
                  <td className="num">{fmtHrs(summary.people.reduce((s, p) => s + p.billable, 0))}</td>
                </tr></tfoot>
              </table>
            </div>
          ) : (
            <div className="ts-table-wrap">
              <table className="ts-table">
                <thead><tr>
                  <th>Date</th><th>Employee</th><th>Booked to</th><th className="num">Hours</th>
                  <th>Billable</th><th>Status</th><th>Approved by</th><th>Note</th>
                </tr></thead>
                <tbody>
                  {shown.map(r => (
                    <tr key={r.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.work_date)}</td>
                      <td>{r.employee_name || '—'} <span className="ts-muted">{r.office_id}</span></td>
                      <td>{bookedName(r)}</td>
                      <td className="num">{fmtHrs(r.hours_worked)}</td>
                      <td>{r.is_billable ? 'Yes' : 'No'}</td>
                      <td><StatusBadge status={r.status} /></td>
                      <td>{r.approver_name || (r.status === 'approved' ? 'Automatic' : '—')}</td>
                      <td className="ts-muted">{r.status === 'rejected' && r.rejection_reason ? r.rejection_reason : (r.description || '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </PageShell>
  );
}
