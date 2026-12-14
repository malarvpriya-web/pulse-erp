/**
 * My Timesheet — pre-filled from attendance, submitted in one step (2026-11-11).
 *
 * Each day's hours come from attendance (punch, else a standard day; leave,
 * holidays and weekends are 0) and are split across the employee's projects
 * by allocation. The employee checks the figures, changes any they need to,
 * and submits the week. A week nobody submits is submitted automatically the
 * following Monday. See backend autoTimesheet.service.js.
 *
 * The old project × day grid with its own Clock In / Clock Out and "Add
 * Entry" drawer is gone: attendance is the clock.
 *
 * Marketing campaigns (8 Dec 26) are columns next to the projects: the ones
 * the employee owns or has a task on. Campaign hours are typed (no
 * allocation to pre-fill from), optionally against one of the campaign's
 * tasks; "+ task" adds a second column for the same campaign. They are
 * submitted and approved with the rest of the week — Marketing has no
 * separate timesheet any more.
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, Send, Save, CalendarClock, Clock, Info, RotateCcw } from 'lucide-react';
import api from '@/services/api/client';
import './MyTimesheet.css';
import { PageHero, PageShell } from '@/components/pulse-ui';

const SOURCE_LABEL = {
  punch: 'Punched',
  standard: 'Standard day',
  leave: 'On leave',
  half_leave: 'Half-day leave',
  holiday: 'Holiday',
  weekend: 'Weekend',
  absent: 'Absent',
  future: 'Not yet',
};

const STATUS_BANNER = {
  not_started: { tone: 'info',    text: 'Pre-filled from your attendance. Check the hours and submit the week.' },
  draft:       { tone: 'info',    text: 'Saved as a draft. Submit the week when it is right.' },
  submitted:   { tone: 'warn',    text: 'Submitted — waiting for your manager to approve.' },
  approved:    { tone: 'success', text: 'Approved.' },
  part_approved: { tone: 'success', text: 'Partly approved.' },
  rejected:    { tone: 'danger',  text: 'Sent back by your manager. Correct it and submit again.' },
};
const TONE = {
  info:    { bg: 'var(--color-info-bg, #eff6ff)',    fg: 'var(--color-info, #1d4ed8)' },
  warn:    { bg: 'var(--color-warning-bg, #fffbeb)', fg: 'var(--color-warning, #b45309)' },
  success: { bg: 'var(--color-success-bg, #ecfdf5)', fg: 'var(--color-success, #047857)' },
  danger:  { bg: 'var(--color-danger-bg, #fef2f2)',  fg: 'var(--color-danger, #b91c1c)' },
};

const addDays = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const fmtDay = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: 'UTC' });
};
const fmtHrs = (h) => (h > 0 ? `${Number.isInteger(h) ? h : h.toFixed(2).replace(/0$/, '')}h` : '—');
const EDITABLE = new Set(['not_started', 'draft', 'rejected']);

// Column keys: `p<projectId>` for a project, `c<campaignId>:<n>` for a
// campaign column (a campaign can have one column per task).
const pKey = (id) => `p${id}`;

/**
 * The grid's columns: projects, then campaign columns. A campaign gets one
 * column per task already booked this week (so a saved week never merges two
 * tasks into one on re-save), else a single column; `extra` adds the
 * columns opened with "+ task". Returns { cols, taskOf } where taskOf is the
 * initial task of each campaign column.
 */
function buildColumns(week, extra = {}) {
  const cols = (week.projects || []).map(p => ({
    key: pKey(p.id), kind: 'project', id: p.id, code: p.project_code || 'Project', name: p.project_name,
    allocation: p.allocation_pct,
  }));
  const taskOf = {};
  for (const c of week.campaigns || []) {
    const booked = [...new Set((week.entries || []).filter(e => Number(e.campaign_id) === Number(c.id))
      .map(e => e.marketing_task_id || ''))];
    const tasks = booked.length ? booked : [''];
    const n = tasks.length + (extra[c.id] || 0);
    for (let i = 0; i < n; i++) {
      const key = `c${c.id}:${i}`;
      cols.push({
        key, kind: 'campaign', id: c.id, code: c.campaign_code || 'Campaign', name: c.campaign_name,
        tasks: c.tasks || [], from: c.member_from || null, to: c.member_to || null, bookable: c.bookable !== false,
        first: i === 0,
      });
      taskOf[key] = tasks[i] ?? '';
    }
  }
  return { cols, taskOf };
}

/** hours[date][colKey] straight from the attendance split (the pre-fill) — projects only. */
function prefillHours(week, current = {}) {
  const out = {};
  for (const d of week.days) {
    out[d.date] = {};
    // Campaign hours are typed, never pre-filled: keep what is there.
    for (const [k, h] of Object.entries(current[d.date] || {})) if (k.startsWith('c')) out[d.date][k] = h;
    for (const [pid, h] of Object.entries(d.split || {})) out[d.date][pKey(pid)] = h;
  }
  return out;
}

/** hours[date][colKey] from saved entries, else from the attendance split. */
function initialHours(week, taskOf) {
  const out = {};
  for (const d of week.days) out[d.date] = {};
  // Hours saved on a day that has not happened yet are dropped: the box is
  // locked ("Not yet") and the server refuses future hours, so keeping them
  // would leave a week that can never be resubmitted.
  const future = new Set(week.days.filter(d => d.source === 'future').map(d => d.date));
  if (week.entries.length) {
    for (const e of week.entries) {
      if (!out[e.work_date] || future.has(e.work_date)) continue;
      let key = null;
      if (e.project_id) key = pKey(e.project_id);
      else if (e.campaign_id) {
        key = Object.keys(taskOf).find(k => k.startsWith(`c${e.campaign_id}:`) && taskOf[k] === (e.marketing_task_id || '')) || null;
      }
      if (!key) continue;
      out[e.work_date][key] = (out[e.work_date][key] || 0) + Number(e.hours_worked || 0);
    }
  } else {
    for (const d of week.days) for (const [pid, h] of Object.entries(d.split || {})) out[d.date][pKey(pid)] = h;
  }
  return out;
}

/** Can this campaign column take hours on `date` (inside the campaign's run)? */
const campaignOpen = (col, date) => col.kind !== 'campaign'
  || (col.bookable && (!col.from || col.from <= date) && (!col.to || col.to >= date));

export default function MyTimesheet() {
  const [anchor, setAnchor] = useState(null);           // a date inside the week shown; null = this week
  const [thisWeek, setThisWeek] = useState(null);
  const [week, setWeek] = useState(null);
  const [hours, setHours] = useState({});
  const [taskOf, setTaskOf] = useState({});          // campaign column → marketing task id ('' = no task)
  const [extra, setExtra] = useState({});            // campaign id → columns added with "+ task"
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState(null);
  const [error, setError] = useState(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => { if (alive.current) setToast(null); }, 3500);
  };

  const apply = useCallback((w) => {
    const { taskOf: t } = buildColumns(w);
    setWeek(w);
    setExtra({});
    setTaskOf(t);
    setHours(initialHours(w, t));
    setThisWeek(cur => cur || w.week_start);
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await api.get('/timesheets/timesheets/my-week', { params: anchor ? { week_start: anchor } : {} });
      if (alive.current) apply(r.data);
    } catch (e) {
      if (alive.current) { setWeek(null); setError(e.response?.data?.error || 'Could not load your timesheet'); }
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [anchor, apply]);
  useEffect(() => { load(); }, [load]);

  const cols = useMemo(() => (week ? buildColumns(week, extra).cols : []), [week, extra]);
  const editable = !!week && EDITABLE.has(week.status);
  const dayTotal = (date) => Object.values(hours[date] || {}).reduce((s, h) => s + (Number(h) || 0), 0);
  const projTotal = (key) => Object.values(hours).reduce((s, d) => s + (Number(d[key]) || 0), 0);
  // Summary: one tile per project, one per campaign (all its task columns).
  const tiles = useMemo(() => {
    const out = [];
    for (const c of cols) {
      if (c.kind === 'project') out.push({ key: c.key, name: c.name, keys: [c.key], allocation: c.allocation });
      else if (c.first) out.push({ key: `camp${c.id}`, name: `Campaign: ${c.name}`, keys: cols.filter(x => x.kind === 'campaign' && x.id === c.id).map(x => x.key) });
    }
    return out;
  }, [cols]);
  const weekTotal = week ? week.days.reduce((s, d) => s + dayTotal(d.date), 0) : 0;
  const attendanceTotal = week ? week.days.reduce((s, d) => s + (d.hours || 0), 0) : 0;

  const setCell = (date, pid, value) => {
    const n = value === '' ? 0 : Math.max(0, Math.min(24, Number(value)));
    setHours(h => ({ ...h, [date]: { ...(h[date] || {}), [pid]: Number.isFinite(n) ? n : 0 } }));
  };

  const save = async (submit) => {
    if (!week) return;
    const rows = [];
    for (const d of week.days) for (const [key, h] of Object.entries(hours[d.date] || {})) {
      if (!(Number(h) > 0)) continue;
      if (key.startsWith('p')) rows.push({ work_date: d.date, project_id: Number(key.slice(1)), hours: Number(h) });
      else if (key.startsWith('c')) {
        rows.push({ work_date: d.date, campaign_id: Number(key.slice(1).split(':')[0]), marketing_task_id: taskOf[key] || null, hours: Number(h) });
      }
    }
    setSaving(true);
    try {
      const r = await api.put('/timesheets/timesheets/my-week', { week_start: week.week_start, rows, submit });
      apply(r.data);
      showToast(submit ? 'Week submitted for approval' : 'Draft saved');
    } catch (e) {
      showToast(e.response?.data?.error || 'Could not save the week', 'error');
    } finally {
      setSaving(false);
    }
  };

  const banner = week ? STATUS_BANNER[week.status] || STATUS_BANNER.draft : null;
  const tone = banner ? TONE[banner.tone] : null;

  return (
    <PageShell dock={
      <PageHero
        icon={CalendarClock}
        eyebrow="Timesheets"
        title="My Timesheet"
        subtitle={week ? `Week of ${fmtDay(week.week_start)} – ${fmtDay(week.week_end)}` : undefined}
        actions={<>
          <span className="plh-group">
            <button className="plh-cta plh-cta--icon" title="Previous week" disabled={!week}
              onClick={() => setAnchor(addDays(week.week_start, -7))}><ChevronLeft size={14} /></button>
            <button className="plh-cta" onClick={() => setAnchor(null)}>
              {week && week.week_start === thisWeek ? 'This Week' : 'Go to This Week'}
            </button>
            <button className="plh-cta plh-cta--icon" title="Next week"
              disabled={!week || !thisWeek || week.week_start >= thisWeek}
              onClick={() => setAnchor(addDays(week.week_start, 7))}><ChevronRight size={14} /></button>
          </span>
          <button className="plh-cta plh-cta--ghost plh-cta--icon" onClick={load} title="Refresh"><RefreshCw size={14} /></button>
          {editable && cols.length > 0 && <>
            <button className="plh-cta plh-cta--ghost" onClick={() => save(false)} disabled={saving}><Save size={13} /> Save draft</button>
            <button className="plh-cta" onClick={() => save(true)} disabled={saving || weekTotal <= 0}>
              <Send size={13} /> {saving ? 'Submitting…' : 'Submit week'}
            </button>
          </>}
        </>}
      />
    }>
      {toast && <div className={`mts-toast mts-toast-${toast.type}`}>{toast.msg}</div>}

      {loading ? (
        <div className="mts-loading"><div className="mts-spinner" /><p>Loading…</p></div>
      ) : error ? (
        <div className="mts-empty" role="alert">{error}</div>
      ) : cols.length === 0 ? (
        <div className="mts-empty">
          <Clock size={32} style={{ opacity: 0.4 }} />
          <p style={{ margin: '8px 0 0', fontWeight: 600 }}>You are not on a project or a campaign this week.</p>
          <p style={{ margin: '4px 0 0' }}>Your timesheet starts filling itself once a project manager adds you to a project team.
            Marketing campaigns you own or have a task on appear here too.</p>
        </div>
      ) : (<>
        <div className="mts-banner" style={{ background: tone.bg, color: tone.fg }}>
          <Info size={14} />
          <span>
            {banner.text}
            {week.status === 'rejected' && week.rejection_reason ? ` Reason: ${week.rejection_reason}` : ''}
            {EDITABLE.has(week.status) && week.status !== 'rejected' && week.auto_submit_on ? ` If you don't, it is submitted automatically on ${fmtDay(week.auto_submit_on)}.` : ''}
          </span>
        </div>

        {/* Where the week's time went — worked out from the figures below (11-25). */}
        <div className="mts-summary">
          <div className="mts-summary-item">
            <span className="mts-summary-label">Attendance</span>
            <strong>{fmtHrs(attendanceTotal)}</strong>
          </div>
          <div className="mts-summary-item">
            <span className="mts-summary-label">Booked</span>
            <strong>{fmtHrs(weekTotal)}</strong>
          </div>
          {tiles.map(t => {
            const h = t.keys.reduce((s, k) => s + projTotal(k), 0);
            const isProject = t.allocation !== undefined;
            return (
              <div key={t.key} className="mts-summary-item" title={isProject ? `Your allocation: ${t.allocation || 0}%` : 'Campaign hours you typed'}>
                <span className="mts-summary-label">{t.name}</span>
                <strong>{fmtHrs(h)}</strong>
                <span className="mts-summary-pct">{weekTotal > 0 ? `${Math.round((h / weekTotal) * 100)}% of the week` : (isProject ? `allocation ${t.allocation || 0}%` : 'type the hours')}</span>
              </div>
            );
          })}
          {editable && (week.projects || []).length > 0 && (
            <button className="mts-refill" type="button" onClick={() => setHours(h => prefillHours(week, h))}
              title="Put back the project hours worked out from your attendance and allocation (campaign hours are kept)">
              <RotateCcw size={13} /> Refill from attendance
            </button>
          )}
        </div>

        <div className="mts-table-wrap">
          <table className="mts-table">
            <thead>
              <tr>
                <th className="mts-th-project">Day</th>
                <th className="mts-th-day">Attendance</th>
                {cols.map(c => (
                  <th key={c.key} className="mts-th-day" title={c.name}>
                    <div className="mts-day-name">{c.code}</div>
                    <div className="mts-day-date">{c.name}</div>
                    {c.kind === 'campaign' && (editable && c.bookable ? (
                      <div style={{ marginTop: 4, display: 'flex', gap: 4, alignItems: 'center', justifyContent: 'center' }}>
                        <select aria-label={`Task for ${c.name}`} value={taskOf[c.key] || ''} style={{ fontSize: 11, maxWidth: 130 }}
                          onChange={e => setTaskOf(t => ({ ...t, [c.key]: e.target.value }))}>
                          <option value="">No task</option>
                          {c.tasks.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
                        </select>
                        {c.first && c.tasks.length > 0 && (
                          <button type="button" className="mts-refill" style={{ padding: '1px 6px', fontSize: 11 }}
                            title="Add a column to book this campaign's hours to another task"
                            onClick={() => setExtra(x => ({ ...x, [c.id]: (x[c.id] || 0) + 1 }))}>+ task</button>
                        )}
                      </div>
                    ) : (
                      <div className="mts-day-date">{c.tasks.find(t => String(t.id) === String(taskOf[c.key]))?.title || (taskOf[c.key] ? 'Task' : 'No task')}</div>
                    ))}
                  </th>
                ))}
                <th className="mts-th-total">Total</th>
              </tr>
            </thead>
            <tbody>
              {week.days.map(d => {
                const off = ['weekend', 'holiday', 'leave', 'future'].includes(d.source);
                const total = dayTotal(d.date);
                const differs = Math.abs(total - (d.hours || 0)) >= 0.25;
                return (
                  <tr key={d.date} className={`mts-row${off ? ' mts-row-off' : ''}`}>
                    <td className="mts-td-project"><div className="mts-proj-name">{fmtDay(d.date)}</div></td>
                    <td className="mts-td-hour">
                      <div className="mts-hrs">{fmtHrs(d.hours)}</div>
                      <div className="mts-source">{d.source === 'holiday' && d.note ? d.note : SOURCE_LABEL[d.source] || d.source}</div>
                    </td>
                    {cols.map(c => {
                      const v = hours[d.date]?.[c.key] || 0;
                      return (
                        <td key={c.key} className="mts-td-hour">
                          {editable && d.source !== 'future' && campaignOpen(c, d.date) ? (
                            <input className="mts-cell" type="number" min="0" max="24" step="0.25"
                              aria-label={`${c.name} hours on ${d.date}`}
                              value={v === 0 ? '' : v} placeholder="0"
                              onChange={e => setCell(d.date, c.key, e.target.value)} />
                          ) : <span className={v > 0 ? 'mts-hrs' : 'mts-hrs-empty'}
                              title={campaignOpen(c, d.date) ? undefined : 'The campaign was not running on this day'}>{fmtHrs(v)}</span>}
                        </td>
                      );
                    })}
                    <td className="mts-td-total" title={differs ? 'Differs from attendance' : undefined}>
                      {fmtHrs(total)}{differs && total > 0 ? ' *' : ''}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="mts-foot-row">
                <td className="mts-td-project mts-foot-label">Week</td>
                <td className="mts-td-hour mts-foot-total">{fmtHrs(attendanceTotal)}</td>
                {cols.map(c => <td key={c.key} className="mts-td-hour mts-foot-total">{fmtHrs(projTotal(c.key))}</td>)}
                <td className="mts-td-total mts-foot-total">{fmtHrs(weekTotal)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p className="mts-note">
          You don&apos;t need to type anything if the figures are right — just press Submit week.
          * the day&apos;s total differs from attendance. Standard day = a working day with no punch, counted
          as {week.full_day_hours}h. Hours are split across your projects by your allocation; change any figure before submitting.
          {(week.campaigns || []).length > 0 && <> Marketing campaign hours are not filled in — type them in the campaign
          column (pick the task if there is one); they go to your manager or the campaign owner with the rest of the week.</>}
        </p>
      </>)}
    </PageShell>
  );
}
