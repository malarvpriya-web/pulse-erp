import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, Download, CheckCircle, AlertTriangle, Clock, PhoneCall, UserPlus } from 'lucide-react';
import api from '@/services/api/client';
import { RecordDialog, StatBand, Stat } from '@/components/pulse-ui';
import { useWorkMonths, downloadCsv, MkShell, Action, Filters, Spacer, MkTable, Badge } from '../marketingShared';

const METRICS = [
  { key: 'tasks_completed', label: 'Tasks done' },
  { key: 'tasks_assigned', label: 'Tasks due' },
  { key: 'tasks_overdue', label: 'Overdue' },
  { key: 'hours_logged', label: 'Campaign hours' },
  { key: 'activities_logged', label: 'Calls / meetings' },
  { key: 'enquiries_handed', label: 'Enquiries to CRM' },
];
const n = (v) => Number(v) || 0;
const pctOf = (r) => (n(r.tasks_assigned) > 0 ? Math.round((n(r.tasks_completed) / n(r.tasks_assigned)) * 100) : null);
const leaver = (s) => s && !/^(active|probation)$/i.test(s);

/**
 * Team Performance — the second tab of Marketing → Dashboard.
 * One row per person for the SELECTED MONTH: tasks due (and done / overdue),
 * campaign hours from My Timesheet, calls and meetings on target accounts,
 * enquiries handed to CRM. This is the one place for hours per person
 * (Campaign Hours no longer repeats it). Click a person for their numbers
 * and links to their tasks and hours.
 */
export default function UserPerformance() {
  const navigate = useNavigate();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sortKey, setSortKey] = useState('tasks_completed');
  const [search, setSearch] = useState('');
  const [openRow, setOpenRow] = useState(null);
  const { opts: monthOpts, idx: selectedMY, setIdx: setSelectedMY, latest, has } = useWorkMonths();
  const month = monthOpts[selectedMY];

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const res = await api.get('/marketing/user-performance', { params: { month: month.month, year: month.year } });
      setRows(Array.isArray(res.data) ? res.data : []);
    } catch (e) { setRows([]); setError(e?.response?.data?.error || 'Team performance could not be loaded.'); }
    finally { setLoading(false); }
  }, [selectedMY]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => rows
    .filter(r => !search || [r.name, r.designation].some(v => String(v || '').toLowerCase().includes(search.toLowerCase())))
    .sort((a, b) => (sortKey === 'name' ? String(a.name || '').localeCompare(String(b.name || '')) : n(b[sortKey]) - n(a[sortKey]))),
  [rows, search, sortKey]);
  const total = (k) => shown.reduce((s, r) => s + n(r[k]), 0);

  const exportCsv = () => downloadCsv(`marketing-team-performance-${month.label.replace(' ', '-')}.csv`,
    [{ key: 'name', label: 'Name' }, { key: 'designation', label: 'Designation' }, ...METRICS,
      { label: 'Completion %', get: r => pctOf(r) ?? '' }, { key: 'employee_status', label: 'Employee status' }], shown);

  return (
    // A tab of Marketing → Dashboard — the hub draws the page header.
    <MkShell embedded subtitle={`Every column is ${month.label} (tasks by due date)`}
      actions={<>
        <Action icon={RefreshCw} onClick={load} title="Refresh" iconOnly>Refresh</Action>
        <Action icon={Download} onClick={exportCsv} disabled={!shown.length} title="Download this table">Export</Action>
      </>}>

      <StatBand cols={5}>
        <Stat index={0} icon={CheckCircle} tone="success" label="Tasks done" value={`${total('tasks_completed')} / ${total('tasks_assigned')}`} loading={loading} />
        <Stat index={1} icon={AlertTriangle} tone="danger" label="Overdue" value={total('tasks_overdue')} loading={loading} />
        <Stat index={2} icon={Clock} label="Campaign hours" value={`${total('hours_logged').toFixed(1)}h`} loading={loading} />
        <Stat index={3} icon={PhoneCall} tone="info" label="Calls / meetings" value={total('activities_logged')} loading={loading} />
        <Stat index={4} icon={UserPlus} tone="teal" label="Enquiries to CRM" value={total('enquiries_handed')} loading={loading} />
      </StatBand>

      <Filters>
        <label>Search<input className="mk-search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Name or designation…" /></label>
        <label>Month
          <select value={selectedMY} onChange={e => setSelectedMY(Number(e.target.value))} title="• = a month with marketing work">
            {monthOpts.map((o, i) => <option key={i} value={i}>{o.label}{has(o) ? ' •' : ''}</option>)}
          </select>
        </label>
        <label>Sort by
          <select value={sortKey} onChange={e => setSortKey(e.target.value)}>
            {METRICS.map(m => <option key={m.key} value={m.key}>{m.label}</option>)}
            <option value="name">Name</option>
          </select>
        </label>
        <Spacer />
      </Filters>

      <MkTable loading={loading} error={error} rows={shown} onOpen={setOpenRow}
        empty={`Nothing due, logged or handed to CRM in ${month.label}.`}
        emptyActions={latest >= 0 && latest !== selectedMY
          ? <button type="button" className="pulse-btn-secondary" onClick={() => setSelectedMY(latest)}>Show {monthOpts[latest].label} — the latest month with work</button> : null}
        foot={shown.length > 1 ? ['Team', '', total('tasks_completed'), total('tasks_assigned'), total('tasks_overdue'),
          `${total('hours_logged').toFixed(1)}h`, total('activities_logged'), total('enquiries_handed'), ''] : null}
        cols={[
          { label: 'Name', strong: true, get: r => <>{r.name || '—'}{leaver(r.employee_status) ? <> <Badge value="left" tone="muted" text={r.employee_status} /></> : null}</> },
          { label: 'Designation', get: r => r.designation || '—' },
          { label: 'Tasks done', num: true, get: r => n(r.tasks_completed) },
          { label: 'Tasks due', num: true, get: r => n(r.tasks_assigned) },
          { label: 'Overdue', num: true, get: r => (n(r.tasks_overdue) > 0 ? <span className="mk-warn-text">{n(r.tasks_overdue)}</span> : 0) },
          { label: 'Campaign hours', num: true, get: r => `${n(r.hours_logged).toFixed(1)}h` },
          { label: 'Calls / meetings', num: true, get: r => n(r.activities_logged) },
          { label: 'Enquiries to CRM', num: true, get: r => n(r.enquiries_handed) },
          { label: 'Completion', get: r => {
            const p = pctOf(r);
            return p == null ? <span className="mk-muted">—</span>
              : <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><div className="mk-bar" style={{ flex: 1 }}><span style={{ width: `${p}%` }} /></div><span className="mk-muted">{p}%</span></div>;
          } },
        ]} />

      {openRow && (
        <RecordDialog title={openRow.name} subtitle={`${openRow.designation || ''}${openRow.designation ? ' · ' : ''}${month.label}`}
          badge={leaver(openRow.employee_status) ? <Badge value="left" tone="muted" text={openRow.employee_status} /> : null}
          onClose={() => setOpenRow(null)}
          fields={[...METRICS.map(m => [m.label, m.key === 'hours_logged' ? `${n(openRow[m.key]).toFixed(1)}h` : String(n(openRow[m.key]))]),
            ['Completion', pctOf(openRow) == null ? '—' : `${pctOf(openRow)}%`]]}
          actions={<>
            <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/MarketingTeamWork?tab=tasks')}>Open tasks</button>
            <button type="button" className="pulse-btn-secondary" onClick={() => navigate('/MarketingTeamWork?tab=timesheet')}>Open campaign hours</button>
            <button type="button" className="pulse-btn-primary" onClick={() => setOpenRow(null)}>Close</button>
          </>} />
      )}
    </MkShell>
  );
}
