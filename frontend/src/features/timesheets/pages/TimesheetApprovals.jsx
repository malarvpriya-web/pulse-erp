/**
 * Timesheet Approvals — one card per person per week (audit 2026-11-25).
 *
 * Before: one row per day per project (a single week was 5–12 rows, each
 * approved separately), "Reject" sent an EMPTY reason so the employee never
 * learnt what to fix, and a reporting manager without the timesheets:approve
 * grant saw an empty list though the server let them approve.
 *
 * Now: the week is the unit, as in My Timesheet and the Approval Center —
 * expand a card to see the day × project hours, Approve week, Send back
 * (reason required, shown to the employee in My Timesheet), or tick several
 * weeks and approve them together. Same server rules: never your own, only
 * your team unless admin / HR.
 */
import { useEffect, useMemo, useState, useCallback } from 'react';
import { CalendarClock, CheckCircle, XCircle, ChevronDown, ChevronRight, RefreshCw, Inbox } from 'lucide-react';
import api from '@/services/api/client';
import { useToast } from '@/context/ToastContext';
import { PageHero, PageShell } from '@/components/pulse-ui';
import Dialog from '@/features/recruitment/shared/components/Dialog';
import { fmtDate, formatDateTime } from '@/utils/dateFormatter';
import { fmtHrs, addDays, mondayOf, weekLabel, HowItWorks } from '../tsShared';
import { bookedKey, bookedGroupName } from '../bookedTo';

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function groupWeeks(entries) {
  const weeks = new Map();
  for (const e of entries) {
    const monday = mondayOf(String(e.work_date).slice(0, 10));
    const key = `${e.employee_id}-${monday}`;
    const w = weeks.get(key) || {
      key, monday, employee_id: e.employee_id, name: e.employee_name, office_id: e.office_id,
      dept: e.department, ids: [], total: 0, projects: new Map(), cells: {}, submitted_at: e.submitted_at,
    };
    const h = Number(e.hours_worked) || 0;
    w.ids.push(e.id);
    w.total += h;
    const bk = bookedKey(e);
    w.projects.set(bk, { name: bookedGroupName(e), hours: (w.projects.get(bk)?.hours || 0) + h });
    const ck = `${bk}|${String(e.work_date).slice(0, 10)}`;
    w.cells[ck] = (w.cells[ck] || 0) + h;
    if (e.submitted_at && (!w.submitted_at || e.submitted_at < w.submitted_at)) w.submitted_at = e.submitted_at;
    weeks.set(key, w);
  }
  return [...weeks.values()].sort((a, b) => a.monday.localeCompare(b.monday) || (a.name || '').localeCompare(b.name || ''));
}

export default function TimesheetApprovals() {
  const toast = useToast();
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState({});
  const [picked, setPicked] = useState({});
  const [busy, setBusy] = useState(false);
  const [sendBack, setSendBack] = useState(null);     // week being sent back
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await api.get('/timesheets/timesheets/approvals');
      setEntries(Array.isArray(r.data) ? r.data : []);
    } catch (e) {
      setEntries([]);
      setError(e.response?.status === 403 ? 'Only managers approve timesheets — you have no team to review.' : (e.response?.data?.error || 'Could not load approvals'));
    } finally { setLoading(false); setPicked({}); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const weeks = useMemo(() => groupWeeks(entries), [entries]);
  const q = search.trim().toLowerCase();
  const shown = weeks.filter(w => !q || [w.name, w.office_id, w.dept, ...[...w.projects.values()].map(p => p.name)]
    .some(v => (v || '').toLowerCase().includes(q)));
  const pickedWeeks = shown.filter(w => picked[w.key]);

  const approve = async (list) => {
    setBusy(true);
    try {
      await api.post('/timesheets/timesheets/approve', { ids: list.flatMap(w => w.ids) });
      toast.success(list.length === 1 ? `Approved ${list[0].name}'s week` : `Approved ${list.length} weeks`);
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not approve');
    } finally { setBusy(false); }
  };

  const confirmSendBack = async () => {
    if (!reason.trim()) return;
    setBusy(true);
    try {
      await api.post('/timesheets/timesheets/reject', { ids: sendBack.ids, reason: reason.trim() });
      toast.success(`Sent back to ${sendBack.name}`);
      setSendBack(null); setReason('');
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not send back');
    } finally { setBusy(false); }
  };

  return (
    <PageShell dock={
      <PageHero icon={CalendarClock} eyebrow="Timesheets" title="Timesheet Approvals"
        subtitle={loading ? undefined : `${weeks.length} week${weeks.length === 1 ? '' : 's'} waiting`}
        actions={<>
          <button className="plh-cta plh-cta--ghost plh-cta--icon" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          {pickedWeeks.length > 0 && (
            <button className="plh-cta" disabled={busy} onClick={() => approve(pickedWeeks)}>
              <CheckCircle size={13} /> Approve {pickedWeeks.length} selected
            </button>
          )}
        </>} />
    }>
      <HowItWorks>
        Your team&apos;s submitted weeks, and campaign hours on campaigns you own. Project hours were filled in from attendance and split by allocation;
        open a week to see each day. <strong>Approve</strong> books project hours to the project cost and campaign hours to the campaign.
        <strong> Send back</strong> returns the week to the employee with your reason so they can correct it.
        The same weeks also appear in the Approval Center.
      </HowItWorks>

      <div className="ts-filters">
        <label style={{ flex: 1 }}>Search
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Employee, ID, department, project or campaign" />
        </label>
        {shown.length > 1 && (
          <button className="ts-btn ts-btn--ghost" onClick={() => setPicked(p => (
            shown.every(w => p[w.key]) ? {} : Object.fromEntries(shown.map(w => [w.key, true]))))}>
            {shown.every(w => picked[w.key]) ? 'Clear selection' : 'Select all'}
          </button>
        )}
      </div>

      {loading ? <div className="ts-card"><div className="ts-empty">Loading…</div></div>
        : error ? <div className="ts-card"><div className="ts-empty" role="alert">{error}</div></div>
        : !shown.length ? (
          <div className="ts-card"><div className="ts-empty">
            <Inbox size={30} style={{ opacity: .4 }} /><p>{weeks.length ? 'No week matches the search.' : 'Nothing waiting for your approval.'}</p>
          </div></div>
        ) : shown.map(w => {
          const isOpen = !!open[w.key];
          const days = DAY_NAMES.map((n, i) => ({ n, date: addDays(w.monday, i) }));
          const projects = [...w.projects.entries()];
          return (
            <div key={w.key} className="ts-week">
              <div className="ts-week-head">
                <input type="checkbox" aria-label={`Select ${w.name}`} checked={!!picked[w.key]}
                  onChange={e => setPicked(p => ({ ...p, [w.key]: e.target.checked }))} />
                <button className="ts-btn ts-btn--ghost" aria-label={isOpen ? 'Hide days' : 'Show days'}
                  onClick={() => setOpen(o => ({ ...o, [w.key]: !isOpen }))}>
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                <div className="ts-week-who">
                  <strong>{w.name} <span className="ts-muted">{w.office_id}</span></strong>
                  <span className="ts-muted">{w.dept || '—'} · week of {weekLabel(w.monday)}
                    {w.submitted_at ? ` · submitted ${formatDateTime(w.submitted_at)}` : ''}</span>
                </div>
                <div className="ts-muted" style={{ minWidth: 180 }}>
                  {projects.map(([id, p]) => <div key={id}>{p.name}: <strong>{fmtHrs(p.hours)}</strong></div>)}
                </div>
                <div style={{ fontSize: 18, fontWeight: 700, minWidth: 60, textAlign: 'right' }}>{fmtHrs(w.total)}</div>
                <button className="ts-btn ts-btn--ok" disabled={busy} onClick={() => approve([w])}><CheckCircle size={13} /> Approve week</button>
                <button className="ts-btn ts-btn--bad" disabled={busy} onClick={() => { setSendBack(w); setReason(''); }}><XCircle size={13} /> Send back</button>
              </div>
              {isOpen && (
                <div className="ts-week-body ts-table-wrap">
                  <table className="ts-table">
                    <thead><tr>
                      <th>Project</th>
                      {days.map(d => <th key={d.date} className="num">{d.n}<div className="ts-muted">{fmtDate(d.date)}</div></th>)}
                      <th className="num">Total</th>
                    </tr></thead>
                    <tbody>
                      {projects.map(([id, p]) => (
                        <tr key={id}>
                          <td>{p.name}</td>
                          {days.map(d => <td key={d.date} className="num">{fmtHrs(w.cells[`${id}|${d.date}`])}</td>)}
                          <td className="num"><strong>{fmtHrs(p.hours)}</strong></td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot><tr>
                      <td>Day total</td>
                      {days.map(d => <td key={d.date} className="num">{fmtHrs(projects.reduce((s, [id]) => s + (w.cells[`${id}|${d.date}`] || 0), 0))}</td>)}
                      <td className="num">{fmtHrs(w.total)}</td>
                    </tr></tfoot>
                  </table>
                </div>
              )}
            </div>
          );
        })}

      {sendBack && (
        <Dialog width={460}>
          <div className="ts-card-head">Send back {sendBack.name}&apos;s week of {weekLabel(sendBack.monday)}</div>
          <div className="ts-dialog-body">
            <span className="ts-muted">The employee sees this reason in My Timesheet, corrects the hours and submits again.</span>
            <textarea rows={4} autoFocus value={reason} onChange={e => setReason(e.target.value)}
              placeholder="What needs to change? e.g. Thursday afternoon was the supplier audit, not Line 2." />
          </div>
          <div className="ts-dialog-actions">
            <button className="ts-btn ts-btn--ghost" onClick={() => setSendBack(null)} disabled={busy}>Cancel</button>
            <button className="ts-btn ts-btn--bad" onClick={confirmSendBack} disabled={busy || !reason.trim()}>
              <XCircle size={13} /> Send back
            </button>
          </div>
        </Dialog>
      )}
    </PageShell>
  );
}
